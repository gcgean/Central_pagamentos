import { Injectable, Logger, BadGatewayException, BadRequestException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { Agent } from 'node:https'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'

// ─── Efí (API Pix) ────────────────────────────────────────────────────────────
// Referência: https://dev.efipay.com.br/docs/api-pix/credenciais
//
// - Só PIX de cobrança imediata (/v2/cob). O pagador não é informado: no padrão
//   do Banco Central, `devedor` é opcional.
// - Toda chamada, inclusive a do token, usa o certificado .p12 da conta.
// - No ambiente de teste, cobranças de até R$ 10,00 são pagas sozinhas.
// - O aviso não traz prova de que veio da Efí. Quem diz se foi pago é a
//   consulta da cobrança (getCharge), nunca o aviso.

export type EfiEnvironment = 'stage' | 'production'

export interface EfiCredentials {
  environment: EfiEnvironment
  clientId: string
  clientSecret: string
  pixKey: string
}

export interface EfiCharge {
  txid: string
  status: 'ATIVA' | 'CONCLUIDA' | 'REMOVIDA_PELO_USUARIO_RECEBEDOR' | 'REMOVIDA_PELO_PSP' | string
  valor: { original: string }
  loc?: { id?: number }
  pixCopiaECola?: string
  pix?: Array<{ endToEndId: string; txid: string; valor: string; horario: string }>
}

const BASE_URLS: Record<EfiEnvironment, string> = {
  stage: 'https://pix-h.api.efipay.com.br',
  production: 'https://pix.api.efipay.com.br',
}

export const EFI_TXID = /^[a-zA-Z0-9]{26,35}$/

/** A Efí fala em reais ("9.90"); o Hub, em centavos (990). */
const toReais = (cents: number) => (cents / 100).toFixed(2)
const toCents = (reais: string) => Math.round(Number(reais) * 100)

/** Certificado fica em arquivo no servidor: <EFI_CERT_DIR>/<stage|production>/certificado.p12 */
export function efiCertFile(dir: string, environment: EfiEnvironment): { path: string; present: boolean } {
  const path = join(dir, environment, 'certificado.p12')
  return { path, present: existsSync(path) }
}

@Injectable()
export class EfiGateway {

  private readonly logger = new Logger(EfiGateway.name)
  private readonly certDir: string

  private credentials?: EfiCredentials
  private client?: AxiosInstance
  private accessToken?: string
  private tokenExpiresAt = 0
  private tokenRequest?: Promise<string>

  constructor(config: ConfigService) {
    this.certDir = config.get<string>('EFI_CERT_DIR', '/run/secrets/efi')
  }

  setCredentials(next: EfiCredentials): void {
    if (!next.clientId || !next.clientSecret) throw new BadRequestException('Client ID e Client Secret da Efí não configurados.')
    const current = this.credentials
    this.credentials = { ...next }
    const same = current?.environment === next.environment
      && current.clientId === next.clientId
      && current.clientSecret === next.clientSecret
    if (!same) this.resetConnection()
  }

  /** Emite um token novo relendo o certificado: prova as três credenciais. */
  async verifyCredentials(credentials: EfiCredentials): Promise<void> {
    this.setCredentials(credentials)
    this.resetConnection()
    await this.ensureToken()
  }

  // ─── Cobranças PIX ─────────────────────────────────────────────────────────

  /** O txid é gerado aqui: repetir o PUT nunca cria uma segunda cobrança. */
  async createCharge(params: { amount: number; expiresInSeconds: number }): Promise<EfiCharge> {
    const txid = randomUUID().replace(/-/g, '')
    if (!this.credentials?.pixKey) throw new BadRequestException('Chave Pix da Efí não configurada.')
    try {
      return await this.request<EfiCharge>({
        method: 'PUT',
        url: `/v2/cob/${txid}`,
        data: {
          calendario: { expiracao: params.expiresInSeconds },
          valor: { original: toReais(params.amount) },
          chave: this.credentials.pixKey,
        },
      })
    } catch (err: any) {
      // A primeira tentativa chegou lá, mas a resposta se perdeu.
      if (err?.efiCode === 'txid_duplicado') return this.getCharge(txid)
      throw err
    }
  }

  async getCharge(txid: string): Promise<EfiCharge> {
    this.assertTxid(txid)
    return this.request<EfiCharge>({ method: 'GET', url: `/v2/cob/${txid}` })
  }

  async cancelCharge(txid: string): Promise<void> {
    this.assertTxid(txid)
    await this.request({
      method: 'PATCH', url: `/v2/cob/${txid}`, data: { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' },
    })
  }

  /** Quanto entrou nesta cobrança, em centavos. */
  paidAmount(charge: EfiCharge): number {
    return (charge.pix ?? [])
      .filter(p => p.txid === charge.txid)
      .reduce((total, p) => total + toCents(p.valor), 0)
  }

  /**
   * Imagem do QR Code (data URI). Falhar aqui não pode impedir a venda: o copia
   * e cola continua valendo.
   */
  async getQrCodeImage(charge: EfiCharge): Promise<string | null> {
    if (!charge.loc?.id) return null
    try {
      const data = await this.request<{ imagemQrcode?: string }>({ method: 'GET', url: `/v2/loc/${charge.loc.id}/qrcode` })
      return data.imagemQrcode?.startsWith('data:image/') ? data.imagemQrcode : null
    } catch {
      return null // request() já registrou o motivo
    }
  }

  // ─── Conta ─────────────────────────────────────────────────────────────────

  /** Primeira chave aleatória da conta; cria uma se ainda não houver. */
  async ensureRandomKey(): Promise<{ key: string; created: boolean }> {
    const { chaves } = await this.request<{ chaves?: string[] }>({ method: 'GET', url: '/v2/gn/evp' })
    if (chaves?.[0]) return { key: chaves[0], created: false }
    const { chave } = await this.request<{ chave: string }>({ method: 'POST', url: '/v2/gn/evp' })
    return { key: chave, created: true }
  }

  async registerWebhook(url: string): Promise<void> {
    if (!this.credentials?.pixKey) throw new BadRequestException('Chave Pix da Efí não configurada.')
    await this.request({
      method: 'PUT',
      url: `/v2/webhook/${encodeURIComponent(this.credentials.pixKey)}`,
      // O Hub não confere o certificado da Efí no aviso porque não confia nele:
      // todo aviso só dispara uma consulta à própria Efí.
      headers: { 'x-skip-mtls-checking': 'true' },
      // Sem "ignorar=", a Efí acrescenta /pix ao fim do endereço.
      data: { webhookUrl: `${url}?ignorar=` },
    })
  }

  // ─── Transporte ────────────────────────────────────────────────────────────

  private assertTxid(txid: string): void {
    if (!EFI_TXID.test(txid)) throw new BadRequestException('Identificador de cobrança da Efí inválido.')
  }

  private resetConnection(): void {
    this.client = undefined
    this.accessToken = undefined
    this.tokenExpiresAt = 0
    this.tokenRequest = undefined
  }

  private getClient(): AxiosInstance {
    if (this.client) return this.client
    const environment = this.credentials!.environment
    const file = efiCertFile(this.certDir, environment)
    if (!file.present) {
      throw new BadRequestException(
        `Certificado da Efí (${environment === 'stage' ? 'teste' : 'produção'}) não encontrado no servidor.`,
      )
    }
    let httpsAgent: Agent
    try {
      const pfx = readFileSync(file.path)
      httpsAgent = new Agent({ pfx, passphrase: '', keepAlive: true })
      createSecureContext({ pfx, passphrase: '' }) // o Agent só leria o arquivo na primeira conexão
    } catch {
      throw new BadRequestException('Não foi possível ler o certificado da Efí no servidor. Gere um novo e envie o arquivo .p12 original.')
    }
    this.client = axios.create({ baseURL: BASE_URLS[environment], httpsAgent, timeout: 15_000, maxRedirects: 0 })
    return this.client
  }

  private async ensureToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt) return this.accessToken
    // Pedidos simultâneos compartilham a mesma emissão.
    if (!this.tokenRequest) {
      const request: Promise<string> = this.requestToken().finally(() => {
        if (this.tokenRequest === request) this.tokenRequest = undefined
      })
      this.tokenRequest = request
    }
    return this.tokenRequest
  }

  private async requestToken(): Promise<string> {
    const client = this.getClient()
    const { clientId, clientSecret } = this.credentials!
    try {
      const { data } = await client.post(
        '/oauth/token', { grant_type: 'client_credentials' }, { auth: { username: clientId, password: clientSecret } },
      )
      if (!data?.access_token) throw new Error('resposta sem access_token')
      // Credencial trocada durante a chamada: este token é da conta antiga.
      if (this.client === client) {
        this.accessToken = data.access_token
        this.tokenExpiresAt = Date.now() + Math.max(Number(data.expires_in ?? 3600) - 300, 30) * 1000
      }
      return data.access_token
    } catch (err: any) {
      this.logger.error(`Efí OAuth: HTTP ${err.response?.status ?? 'sem resposta'} ${this.describe(err)}`)
      throw new BadGatewayException(`Falha ao autenticar na Efí: ${this.describe(err)}`)
    }
  }

  private async request<T = unknown>(req: AxiosRequestConfig, attempt = 1): Promise<T> {
    const token = await this.ensureToken()
    try {
      const { data } = await this.getClient().request<T>({
        ...req, headers: { ...req.headers, Authorization: `Bearer ${token}` },
      })
      return data
    } catch (err: any) {
      const status = err.response?.status
      // POST /v2/gn/evp é o único que criaria algo a mais se repetido.
      const repeatable = req.method !== 'POST'
      if (attempt === 1 && (status === 401 || (repeatable && (!status || status >= 500)))) {
        if (status === 401 && this.accessToken === token) this.accessToken = undefined
        return this.request<T>(req, 2)
      }
      this.logger.error(`Efí API: ${status ?? err.code ?? 'sem resposta'} ${req.method} ${req.url?.replace(/webhook\/.*/, 'webhook/…')} — ${this.describe(err)}`)
      throw Object.assign(new BadGatewayException(`Erro no gateway Efí: ${this.describe(err)}`), { efiCode: err.response?.data?.nome })
    }
  }

  private describe(err: any): string {
    const data = err.response?.data
    return data?.mensagem ?? data?.error_description ?? data?.message
      ?? (err.response?.status ? `HTTP ${err.response.status}` : err.code ?? err.message)
  }
}
