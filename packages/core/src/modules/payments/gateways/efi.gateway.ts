import { Injectable, BadRequestException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import axios, { AxiosInstance } from 'axios'
import { existsSync, readFileSync } from 'node:fs'
import { Agent } from 'node:https'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'
import { BacenPixGateway, PixBankCredentials, PixCharge } from './bacen-pix.gateway'

// ─── Efí (API Pix) ────────────────────────────────────────────────────────────
// Referência: https://dev.efipay.com.br/docs/api-pix/credenciais
//
// - Toda chamada, inclusive a do token, usa o certificado .p12 da conta.
// - No ambiente de teste, cobranças de até R$ 10,00 são pagas sozinhas.

export type EfiEnvironment = 'stage' | 'production'

export interface EfiCredentials extends PixBankCredentials {
  environment: EfiEnvironment
}

const BASE_URLS: Record<EfiEnvironment, string> = {
  stage: 'https://pix-h.api.efipay.com.br',
  production: 'https://pix.api.efipay.com.br',
}

/** Certificado fica em arquivo no servidor: <EFI_CERT_DIR>/<stage|production>/certificado.p12 */
export function efiCertFile(dir: string, environment: EfiEnvironment): { path: string; present: boolean } {
  const path = join(dir, environment, 'certificado.p12')
  return { path, present: existsSync(path) }
}

@Injectable()
export class EfiGateway extends BacenPixGateway<EfiCredentials> {

  private readonly certDir: string

  constructor(config: ConfigService) {
    super({ name: 'Efí', apiPath: '/v2' })
    this.certDir = config.get<string>('EFI_CERT_DIR', '/run/secrets/efi')
  }

  /** Falhar aqui não pode impedir a venda: o copia e cola continua valendo. */
  async getQrCodeImage(charge: PixCharge): Promise<string | null> {
    if (!charge.loc?.id) return null
    try {
      const data = await this.request<{ imagemQrcode?: string }>({ method: 'GET', url: `/loc/${charge.loc.id}/qrcode` })
      return data.imagemQrcode?.startsWith('data:image/') ? data.imagemQrcode : null
    } catch {
      return null // request() já registrou o motivo
    }
  }

  /** Primeira chave aleatória da conta; cria uma se ainda não houver. */
  async ensureRandomKey(): Promise<{ key: string; created: boolean }> {
    const { chaves } = await this.request<{ chaves?: string[] }>({ method: 'GET', url: '/gn/evp' })
    if (chaves?.[0]) return { key: chaves[0], created: false }
    const { chave } = await this.request<{ chave: string }>({ method: 'POST', url: '/gn/evp' })
    return { key: chave, created: true }
  }

  async registerWebhook(url: string): Promise<void> {
    await this.request({
      method: 'PUT',
      url: `/webhook/${encodeURIComponent(this.requirePixKey())}`,
      // O Hub não confere o certificado da Efí no aviso porque não confia nele:
      // todo aviso só dispara uma consulta à própria Efí.
      headers: { 'x-skip-mtls-checking': 'true' },
      // Sem "ignorar=", a Efí acrescenta /pix ao fim do endereço.
      data: { webhookUrl: `${url}?ignorar=` },
    })
  }

  describeConnection(): string {
    return `Ambiente: ${this.credentials?.environment === 'production' ? '🚀 Produção' : '🧪 Teste'}`
  }

  protected isSameConnection(a: EfiCredentials, b: EfiCredentials): boolean {
    return a.environment === b.environment && super.isSameConnection(a, b)
  }

  protected createClient({ environment }: EfiCredentials): AxiosInstance {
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
    return axios.create({ baseURL: BASE_URLS[environment], httpsAgent, timeout: 15_000, maxRedirects: 0 })
  }

  protected async requestToken(client: AxiosInstance, { clientId, clientSecret }: EfiCredentials) {
    const { data } = await client.post(
      '/oauth/token', { grant_type: 'client_credentials' }, { auth: { username: clientId, password: clientSecret } },
    )
    return data
  }
}
