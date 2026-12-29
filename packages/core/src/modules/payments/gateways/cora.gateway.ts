import { Injectable, Logger, BadGatewayException, BadRequestException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { Agent } from 'node:https'
import { join } from 'node:path'

// ─── Cora (Integração Direta) ─────────────────────────────────────────────────
// Referência: https://developers.cora.com.br
//
// - Só PIX (QR Code + copia e cola). Mínimo de R$ 5,00 e CPF/CNPJ obrigatório.
// - Toda chamada, inclusive a do token, usa certificado de cliente (mTLS).
// - Não há estorno por API; cancelar um QR Code gerado por API é tarifado.
// - O webhook não tem corpo nem assinatura: é só um aviso. Quem diz se foi pago
//   é a consulta da cobrança (getInvoice), nunca o aviso.

export type CoraEnvironment = 'stage' | 'production'

const BASE_URLS: Record<CoraEnvironment, string> = {
  stage: 'https://matls-clients.api.stage.cora.com.br',
  production: 'https://matls-clients.api.cora.com.br',
}

export const CORA_MIN_AMOUNT = 500
export const CORA_INVOICE_ID = /^inv_[A-Za-z0-9_-]{6,100}$/

export interface CoraInvoice {
  id: string
  status: 'DRAFT' | 'OPEN' | 'LATE' | 'IN_PAYMENT' | 'PAID' | 'CANCELLED' | string
  total_amount: number
  total_paid: number
  occurrence_date?: string | null
  code?: string | null
  payment_options?: { bank_slip?: { url?: string | null } | null } | null
  pix?: { emv?: string | null } | null
}

/**
 * Certificado e chave ficam em arquivos no servidor, fora do banco e do git:
 *   <CORA_CERT_DIR>/<stage|production>/certificate.pem
 *   <CORA_CERT_DIR>/<stage|production>/private-key.key
 */
export function coraCertFiles(dir: string, environment: CoraEnvironment): { cert: string; key: string; present: boolean } {
  const cert = join(dir, environment, 'certificate.pem')
  const key = join(dir, environment, 'private-key.key')
  return { cert, key, present: existsSync(cert) && existsSync(key) }
}

@Injectable()
export class CoraGateway {

  private readonly logger = new Logger(CoraGateway.name)
  private readonly certDir: string

  private environment: CoraEnvironment = 'stage'
  private clientId = ''
  private client?: AxiosInstance
  private accessToken?: string
  private tokenExpiresAt = 0
  private tokenRequest?: Promise<string>

  constructor(config: ConfigService) {
    this.certDir = config.get<string>('CORA_CERT_DIR', '/run/secrets/cora')
  }

  setCredentials(environment: CoraEnvironment, clientId: string): void {
    if (!clientId) throw new BadRequestException('Client ID da Cora não configurado.')
    if (this.client && this.environment === environment && this.clientId === clientId) return
    this.environment = environment
    this.clientId = clientId
    this.resetConnection()
  }

  /** Emite um token novo relendo os arquivos: prova Client ID, certificado e chave. */
  async verifyCredentials(environment: CoraEnvironment, clientId: string): Promise<void> {
    this.setCredentials(environment, clientId)
    this.resetConnection()
    await this.ensureToken()
  }

  // ─── Cobranças PIX ─────────────────────────────────────────────────────────

  async createPixInvoice(params: {
    amount: number            // em centavos
    description: string
    dueDate: string           // YYYY-MM-DD
    payerName: string
    payerDocument: string     // só dígitos
    payerEmail?: string | null
    externalReference: string
  }): Promise<CoraInvoice> {
    const email = String(params.payerEmail ?? '').trim()
    return this.request<CoraInvoice>({
      method: 'POST',
      url: '/v2/invoices/',
      headers: { 'Idempotency-Key': randomUUID() },
      data: {
        code: params.externalReference,
        customer: {
          name: params.payerName.slice(0, 60),
          ...(email && email.length <= 60 ? { email } : {}),
          document: {
            identity: params.payerDocument,
            type: params.payerDocument.length === 14 ? 'CNPJ' : 'CPF',
          },
        },
        services: [{
          name: params.description.slice(0, 100),
          description: params.description.slice(0, 100),
          amount: params.amount,
        }],
        payment_terms: { due_date: params.dueDate },
        // Sem isto a Cora emite boleto + PIX, que é outra tarifa.
        payment_forms: ['PIX'],
      },
    })
  }

  async getInvoice(invoiceId: string): Promise<CoraInvoice> {
    this.assertInvoiceId(invoiceId)
    return this.request<CoraInvoice>({ method: 'GET', url: `/v2/invoices/${invoiceId}` })
  }

  async cancelInvoice(invoiceId: string): Promise<void> {
    this.assertInvoiceId(invoiceId)
    await this.request({
      method: 'DELETE',
      url: `/v2/invoices/${invoiceId}`,
      headers: { 'Idempotency-Key': randomUUID() },
    })
  }

  /** Paga a cobrança de mentira. Só existe no ambiente de teste da Cora. */
  async simulatePayment(invoiceId: string): Promise<void> {
    this.assertInvoiceId(invoiceId)
    if (this.environment !== 'stage') {
      throw new BadRequestException('Simular pagamento só funciona no ambiente de teste da Cora.')
    }
    await this.request({
      method: 'POST',
      url: '/v2/invoices/pay',
      headers: { 'Idempotency-Key': randomUUID() },
      data: { id: invoiceId },
    })
  }

  /**
   * Imagem do QR Code em base64. A Cora entrega só a URL de um PNG público.
   * Falhar aqui não pode impedir a venda: o copia e cola continua valendo.
   */
  async getQrCodeBase64(invoice: CoraInvoice): Promise<string | null> {
    const url = invoice.payment_options?.bank_slip?.url ?? ''
    if (!url.startsWith('https://')) return null
    try {
      // axios puro de propósito: endereço de fora da API não recebe o token nem o certificado.
      const { data } = await axios.get<ArrayBuffer>(url, {
        responseType: 'arraybuffer', timeout: 5_000, maxContentLength: 1_000_000,
      })
      const image = Buffer.from(data)
      return image.subarray(1, 4).toString('latin1') === 'PNG' ? image.toString('base64') : null
    } catch (err: any) {
      this.logger.warn(`Imagem do QR Code indisponível para ${invoice.id}: ${err?.message}`)
      return null
    }
  }

  // ─── Webhook ───────────────────────────────────────────────────────────────

  async ensureWebhook(url: string): Promise<{ id: string; alreadyRegistered: boolean }> {
    const endpoints = await this.request<any[]>({ method: 'GET', url: '/endpoints/' })
    const existing = (Array.isArray(endpoints) ? endpoints : []).find(
      e => e.url === url && e.resource === 'invoice' && ['paid', '*'].includes(e.trigger) && e.active !== false,
    )
    if (existing) return { id: existing.id, alreadyRegistered: true }

    const created = await this.request<{ id: string }>({
      method: 'POST',
      url: '/endpoints/',
      headers: { 'Idempotency-Key': randomUUID() },
      data: { url, resource: 'invoice', trigger: 'paid' },
    })
    return { id: created.id, alreadyRegistered: false }
  }

  // ─── Transporte ────────────────────────────────────────────────────────────

  private assertInvoiceId(invoiceId: string): void {
    if (!CORA_INVOICE_ID.test(invoiceId)) throw new BadRequestException('Identificador de cobrança da Cora inválido.')
  }

  private resetConnection(): void {
    this.client = undefined
    this.accessToken = undefined
    this.tokenExpiresAt = 0
    this.tokenRequest = undefined
  }

  private getClient(): AxiosInstance {
    if (this.client) return this.client
    const files = coraCertFiles(this.certDir, this.environment)
    if (!files.present) {
      throw new BadRequestException(
        `Certificado da Cora (${this.environment === 'stage' ? 'teste' : 'produção'}) não encontrado no servidor.`,
      )
    }
    let httpsAgent: Agent
    try {
      httpsAgent = new Agent({ cert: readFileSync(files.cert), key: readFileSync(files.key), keepAlive: true })
    } catch {
      // Sem detalhe do erro: a mensagem do OpenSSL não pode carregar nada da chave.
      throw new BadRequestException('Não foi possível ler o certificado ou a chave privada da Cora no servidor.')
    }
    this.client = axios.create({ baseURL: BASE_URLS[this.environment], httpsAgent, timeout: 15_000, maxRedirects: 0 })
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
    try {
      const { data } = await client.post(
        '/token',
        new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId }).toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
      )
      if (!data?.access_token) throw new Error('resposta sem access_token')
      // Credencial trocada durante a chamada: este token é da conta antiga.
      if (this.client === client) {
        this.accessToken = data.access_token
        this.tokenExpiresAt = Date.now() + Math.max(Number(data.expires_in ?? 3600) - 300, 30) * 1000
      }
      return data.access_token
    } catch (err: any) {
      this.logger.error(`Cora OAuth: HTTP ${err.response?.status ?? 'sem resposta'} ${err.response?.data?.error ?? err.code ?? ''}`)
      throw new BadGatewayException(`Falha ao autenticar na Cora: ${this.describe(err)}`)
    }
  }

  private async request<T = unknown>(req: AxiosRequestConfig, attempt = 1): Promise<T> {
    const token = await this.ensureToken()
    try {
      const { data } = await this.getClient().request<T>({
        ...req,
        headers: { Accept: 'application/json', ...req.headers, Authorization: `Bearer ${token}` },
      })
      return data
    } catch (err: any) {
      const status = err.response?.status
      // Repetir é seguro: GET não altera nada e POST/DELETE repetem a mesma Idempotency-Key.
      if (attempt === 1 && (status === 401 || !status || status >= 500)) {
        if (status === 401 && this.accessToken === token) this.accessToken = undefined
        return this.request<T>(req, 2)
      }
      // Só códigos e mensagens: o corpo enviado tem nome e CPF do pagador.
      this.logger.error(`Cora API: ${status ?? err.code ?? 'sem resposta'} ${req.method} ${req.url} — ${this.describe(err)}`)
      throw new BadGatewayException(`Erro no gateway Cora: ${this.describe(err)}`)
    }
  }

  private describe(err: any): string {
    const data = err.response?.data
    const first = data?.errors?.[0]
    if (first?.message) return `${first.code ? `${first.code}: ` : ''}${first.message}`
    return data?.message ?? data?.error ?? (err.response?.status ? `HTTP ${err.response.status}` : err.code ?? err.message)
  }
}
