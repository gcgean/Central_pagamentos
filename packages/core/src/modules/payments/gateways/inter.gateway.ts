import { Injectable, BadRequestException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import axios, { AxiosInstance } from 'axios'
import { X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { Agent } from 'node:https'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'
import QRCode from 'qrcode'
import { BacenPixGateway, PixBankCredentials, PixCharge } from './bacen-pix.gateway'

// ─── Banco Inter Empresas (API Pix) ───────────────────────────────────────────
// Referência: https://developers.inter.co/references/pix
//
// - Só produção: o ambiente de teste do Inter está fora do ar.
// - Toda chamada, inclusive a do token, usa o certificado e a chave da
//   integração, que valem por 1 ano e são renovados no Internet Banking.
// - Limites: 5 tokens e 120 consultas por minuto.
// - A API não devolve a imagem do QR Code; o Hub desenha a partir do copia e cola.

const BASE_URL = 'https://cdpj.partners.bancointer.com.br'
const SCOPES = 'cob.write cob.read webhook.write'

/** Arquivos baixados do Inter ficam no servidor: <INTER_CERT_DIR>/certificado.crt e chave.key */
export function interCertFiles(dir: string): { cert: string; key: string; present: boolean } {
  const cert = join(dir, 'certificado.crt')
  const key = join(dir, 'chave.key')
  return { cert, key, present: existsSync(cert) && existsSync(key) }
}

@Injectable()
export class InterGateway extends BacenPixGateway {

  private readonly certDir: string
  private certificateValidTo?: Date

  constructor(config: ConfigService) {
    super({ name: 'Inter', apiPath: '/pix/v2' })
    this.certDir = config.get<string>('INTER_CERT_DIR', '/run/secrets/inter')
  }

  async getQrCodeImage(charge: PixCharge): Promise<string | null> {
    if (!charge.pixCopiaECola) return null
    return QRCode.toDataURL(charge.pixCopiaECola, { width: 400, margin: 2 }).catch(() => null)
  }

  async registerWebhook(url: string): Promise<void> {
    await this.request({
      method: 'PUT',
      url: `/webhook/${encodeURIComponent(this.requirePixKey())}`,
      data: { webhookUrl: url },
    })
  }

  describeConnection(): string {
    return this.certificateValidTo
      ? `Certificado válido até ${this.certificateValidTo.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.`
      : ''
  }

  protected createClient(): AxiosInstance {
    const files = interCertFiles(this.certDir)
    if (!files.present) throw new BadRequestException('Certificado do Inter não encontrado no servidor.')
    let httpsAgent: Agent
    try {
      const cert = readFileSync(files.cert)
      const key = readFileSync(files.key)
      createSecureContext({ cert, key }) // falha já aqui se um não for par do outro
      this.certificateValidTo = new Date(new X509Certificate(cert).validTo)
      httpsAgent = new Agent({ cert, key, keepAlive: true })
    } catch {
      throw new BadRequestException('Não foi possível ler o certificado do Inter no servidor. Confira se os arquivos .crt e .key são da mesma integração.')
    }
    return axios.create({ baseURL: BASE_URL, httpsAgent, timeout: 15_000, maxRedirects: 0 })
  }

  protected async requestToken(client: AxiosInstance, { clientId, clientSecret }: PixBankCredentials) {
    const { data } = await client.post('/oauth/v2/token', new URLSearchParams({
      client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials', scope: SCOPES,
    }))
    return data
  }
}
