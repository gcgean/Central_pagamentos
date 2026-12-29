import { Logger, BadGatewayException, BadRequestException } from '@nestjs/common'
import { AxiosInstance, AxiosRequestConfig } from 'axios'
import { randomUUID } from 'node:crypto'

// ─── API Pix no padrão do Banco Central ───────────────────────────────────────
// O que Efí e Inter têm em comum. Cada banco só diz como conectar (endereço e
// certificado) e como pedir o token.
//
// - Só PIX de cobrança imediata (cob). O pagador não é informado: `devedor` é
//   opcional no padrão, então ninguém precisa de CPF para pagar.
// - O aviso não traz prova de que veio do banco. Quem diz se foi pago é a
//   consulta da cobrança (getCharge), nunca o aviso.

export interface PixBankCredentials {
  clientId: string
  clientSecret: string
  pixKey: string
}

export interface PixCharge {
  txid: string
  status: 'ATIVA' | 'CONCLUIDA' | 'REMOVIDA_PELO_USUARIO_RECEBEDOR' | 'REMOVIDA_PELO_PSP' | string
  valor: { original: string }
  loc?: { id?: number }
  pixCopiaECola?: string
  pix?: Array<{ endToEndId: string; txid: string; valor: string; horario: string }>
}

export const PIX_TXID = /^[a-zA-Z0-9]{26,35}$/

/** Depois de um login recusado, espera antes de tentar de novo: o Inter aceita só 5 por minuto. */
const LOGIN_COOLDOWN_MS = 15_000

/** Os bancos falam em reais ("9.90"); o Hub, em centavos (990). */
const toReais = (cents: number) => (cents / 100).toFixed(2)
const toCents = (reais: string) => Math.round(Number(reais) * 100)

export abstract class BacenPixGateway<C extends PixBankCredentials = PixBankCredentials> {

  protected readonly logger = new Logger(this.constructor.name)
  protected credentials?: C
  private client?: AxiosInstance
  private accessToken?: string
  private tokenExpiresAt = 0
  private tokenRequest?: Promise<string>
  private loginRefusal?: { until: number; error: Error }

  constructor(
    private readonly bank: { name: string; apiPath: string },
  ) {}

  /** Lê o certificado do servidor e monta o cliente HTTP. */
  protected abstract createClient(credentials: C): AxiosInstance
  protected abstract requestToken(client: AxiosInstance, credentials: C): Promise<{ access_token?: string; expires_in?: number }>
  /** Imagem do QR Code (data URI), ou null: o copia e cola sozinho já permite pagar. */
  abstract getQrCodeImage(charge: PixCharge): Promise<string | null>
  abstract registerWebhook(url: string): Promise<void>
  /** Complemento da mensagem de conexão testada com sucesso. */
  abstract describeConnection(): string

  setCredentials(next: C): void {
    if (!next.clientId || !next.clientSecret) {
      throw new BadRequestException(`${this.bank.name}: Client ID e Client Secret não configurados.`)
    }
    const current = this.credentials
    this.credentials = { ...next }
    if (!current || !this.isSameConnection(current, next)) this.resetConnection()
  }

  /** Emite um token novo relendo o certificado: prova as três credenciais. */
  async verifyCredentials(credentials: C): Promise<void> {
    this.setCredentials(credentials)
    this.resetConnection()
    await this.ensureToken()
  }

  // ─── Cobranças PIX ─────────────────────────────────────────────────────────

  /** O txid é gerado aqui: repetir o PUT nunca cria uma segunda cobrança. */
  async createCharge(params: { amount: number; expiresInSeconds: number }): Promise<PixCharge> {
    const txid = randomUUID().replace(/-/g, '')
    const chave = this.requirePixKey()
    try {
      return await this.request<PixCharge>({
        method: 'PUT',
        url: `/cob/${txid}`,
        data: {
          calendario: { expiracao: params.expiresInSeconds },
          valor: { original: toReais(params.amount) },
          chave,
        },
      })
    } catch (err: any) {
      // A repetição foi recusada: a primeira pode ter valido e a resposta se perdeu.
      if (!err.repeatRefused) throw err
      return this.getCharge(txid).catch(() => { throw err })
    }
  }

  async getCharge(txid: string): Promise<PixCharge> {
    this.assertTxid(txid)
    return this.request<PixCharge>({ method: 'GET', url: `/cob/${txid}` })
  }

  async cancelCharge(txid: string): Promise<void> {
    this.assertTxid(txid)
    await this.request({ method: 'PATCH', url: `/cob/${txid}`, data: { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' } })
  }

  /** Quanto entrou nesta cobrança, em centavos. */
  paidAmount(charge: PixCharge): number {
    return (charge.pix ?? [])
      .filter(p => p.txid === charge.txid)
      .reduce((total, p) => total + toCents(p.valor), 0)
  }

  // ─── Transporte ────────────────────────────────────────────────────────────

  protected isSameConnection(a: C, b: C): boolean {
    return a.clientId === b.clientId && a.clientSecret === b.clientSecret
  }

  protected requirePixKey(): string {
    if (!this.credentials?.pixKey) throw new BadRequestException(`${this.bank.name}: chave Pix não configurada.`)
    return this.credentials.pixKey
  }

  private assertTxid(txid: string): void {
    if (!PIX_TXID.test(txid)) throw new BadRequestException(`${this.bank.name}: identificador de cobrança inválido.`)
  }

  private resetConnection(): void {
    this.client = undefined
    this.accessToken = undefined
    this.tokenExpiresAt = 0
    this.tokenRequest = undefined
    this.loginRefusal = undefined
  }

  private getClient(): AxiosInstance {
    this.client ??= this.createClient(this.credentials!)
    return this.client
  }

  private async ensureToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt) return this.accessToken
    if (this.loginRefusal && Date.now() < this.loginRefusal.until) throw this.loginRefusal.error
    // Pedidos simultâneos compartilham a mesma emissão.
    if (!this.tokenRequest) {
      const request: Promise<string> = this.login().finally(() => {
        if (this.tokenRequest === request) this.tokenRequest = undefined
      })
      this.tokenRequest = request
    }
    return this.tokenRequest
  }

  private async login(): Promise<string> {
    const client = this.getClient()
    try {
      const data = await this.requestToken(client, this.credentials!)
      if (!data?.access_token) throw new Error('resposta sem access_token')
      // Credencial trocada durante a chamada: este token é da conta antiga.
      if (this.client === client) {
        this.accessToken = data.access_token
        this.tokenExpiresAt = Date.now() + Math.max(Number(data.expires_in ?? 3600) - 300, 30) * 1000
      }
      return data.access_token
    } catch (err: any) {
      const status = err.response?.status
      this.logger.error(`${this.bank.name} OAuth: HTTP ${status ?? 'sem resposta'} ${this.describe(err)}`)
      const error = new BadGatewayException(`${this.bank.name}: falha ao autenticar (${this.describe(err)})`)
      if (status >= 400 && status < 500 && this.client === client) {
        this.loginRefusal = { until: Date.now() + LOGIN_COOLDOWN_MS, error }
      }
      throw error
    }
  }

  protected async request<T = unknown>(req: AxiosRequestConfig, attempt = 1): Promise<T> {
    const token = await this.ensureToken()
    try {
      const { data } = await this.getClient().request<T>({
        ...req,
        url: `${this.bank.apiPath}${req.url}`,
        headers: { ...req.headers, Authorization: `Bearer ${token}` },
      })
      return data
    } catch (err: any) {
      const status = err.response?.status
      // Só o POST criaria algo a mais se repetido.
      const repeatable = req.method !== 'POST'
      if (attempt === 1 && (status === 401 || (repeatable && (!status || status >= 500)))) {
        if (status === 401 && this.accessToken === token) this.accessToken = undefined
        return this.request<T>(req, 2)
      }
      const path = req.url?.replace(/webhook\/.*/, 'webhook/…') // a chave Pix vai no endereço
      this.logger.error(`${this.bank.name} API: ${status ?? err.code ?? 'sem resposta'} ${req.method} ${path} — ${this.describe(err)}`)
      throw Object.assign(new BadGatewayException(`${this.bank.name}: ${this.describe(err)}`), {
        repeatRefused: attempt === 2 && status >= 400 && status < 500,
      })
    }
  }

  private describe(err: any): string {
    if (err.code === 'EPROTO') return 'o banco recusou o certificado'
    const data = err.response?.data
    return data?.violacoes?.[0]?.razao ?? data?.mensagem ?? data?.detail ?? data?.error_description ?? data?.message ?? data?.title
      ?? (err.response?.status ? `HTTP ${err.response.status}` : err.code ?? err.message)
  }
}
