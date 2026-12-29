import { Injectable, Logger, BadRequestException } from '@nestjs/common'
import { InjectQueue } from '@nestjs/bullmq'
import { Queue } from 'bullmq'
import { createHmac, timingSafeEqual } from 'crypto'
import { WebhookEventsRepository } from './webhook-events.repository'

export interface InboundWebhook {
  gatewayName: string
  eventType: string
  externalEventId: string
  payload: Record<string, unknown>
  rawBody: Buffer
  signature?: string
}

@Injectable()
export class WebhooksIngestService {

  private readonly logger = new Logger(WebhooksIngestService.name)

  constructor(
    private readonly repo: WebhookEventsRepository,
    @InjectQueue('webhook-processing') private readonly queue: Queue,
  ) {}

  async ingest(data: InboundWebhook): Promise<{ received: boolean; eventId: string; duplicate: boolean }> {
    // 1. Idempotência — impede processamento duplicado
    const existing = await this.repo.findByExternalId(data.gatewayName, data.externalEventId)

    if (existing) {
      this.logger.warn(`Webhook duplicado ignorado: ${data.gatewayName}::${data.externalEventId}`)
      return { received: true, eventId: existing.id, duplicate: true }
    }

    // 2. Salva o evento ANTES de processar (garante que não se perde)
    const event = await this.repo.create({
      gatewayName: data.gatewayName,
      eventType: data.eventType,
      externalEventId: data.externalEventId,
      payload: data.payload,
      signatureValid: true, // validado antes de chegar aqui
    })

    // 3. Enfileira para processamento assíncrono
    await this.queue.add('process-webhook', { eventId: event.id }, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: true,
      removeOnFail: false,
    })

    this.logger.log(`Webhook recebido e enfileirado: ${event.id} [${data.eventType}]`)

    return { received: true, eventId: event.id, duplicate: false }
  }

  // Validação de assinatura HMAC (Asaas, Stripe, etc.)
  validateSignature(rawBody: Buffer, signature: string, secret: string): boolean {
    try {
      const expected = createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex')

      const expectedBuf = Buffer.from(expected, 'hex')
      const receivedBuf = Buffer.from(signature.replace('sha256=', ''), 'hex')

      if (expectedBuf.length !== receivedBuf.length) return false

      // timingSafeEqual previne timing attacks
      return timingSafeEqual(expectedBuf, receivedBuf)
    } catch {
      return false
    }
  }
}

// ── webhook-processor.service.ts ─────────────────────────────────────────────
import { Processor, WorkerHost } from '@nestjs/bullmq'
import { Job } from 'bullmq'
import { SubscriptionsService } from '../subscriptions/subscriptions.service'
import { LicensesService } from '../licenses/licenses.service'
import { InvoicesService } from '../invoices/invoices.service'
import { PaymentsService } from '../payments/payments.service'

@Processor('webhook-processing')
export class WebhookProcessorService extends WorkerHost {

  private readonly log = new Logger(WebhookProcessorService.name)

  constructor(
    private readonly repo: WebhookEventsRepository,
    private readonly subscriptions: SubscriptionsService,
    private readonly licenses: LicensesService,
    private readonly invoices: InvoicesService,
    private readonly payments: PaymentsService,
  ) {
    super()
  }

  async process(job: Job<{ eventId: string }>) {
    const event = await this.repo.findById(job.data.eventId)
    if (!event || event.processed) return
    const eventType = event.eventType ?? event.event_type

    this.log.log(`Processando webhook ${event.id} [${eventType}]`)

    try {
      await this.dispatch(event, job.attemptsMade > 0)
      await this.repo.markProcessed(event.id, { success: true })
    } catch (err) {
      this.log.error(`Erro ao processar webhook ${event.id}:`, err)
      await this.repo.markFailed(event.id, err.message)
      throw err // BullMQ fará retry conforme configurado
    }
  }

  private async dispatch(event: any, retry = false) {
    const eventType = event.eventType ?? event.event_type
    const payload = event.payload

    switch (eventType) {
      // ── Pagamento aprovado ───────────────────────────────────────────────
      case 'payment.approved':
      case 'payment.confirmed':
        await this.invoices.markPaid(
          String(payload?.chargeId ?? payload?.invoiceExternalId ?? payload?.data?.id ?? payload?.charge?.id),
          payload?.charge ?? payload,
        )
        break

      // ── Cora, Efí e Inter: aviso sem prova. A consulta ao banco decide se foi pago
      case 'cora.invoice':
        await this.payments.confirmPixCharge('cora', String(payload?.chargeId ?? ''), retry)
        break
      case 'efi.pix':
        await this.payments.confirmPixCharge('efi', String(payload?.chargeId ?? ''), retry)
        break
      case 'inter.pix':
        await this.payments.confirmPixCharge('inter', String(payload?.chargeId ?? ''), retry)
        break

      // ── Pagamento falhou ─────────────────────────────────────────────────
      case 'payment.failed':
      case 'payment.declined':
        await this.invoices.markFailed(
          String(payload?.chargeId ?? payload?.data?.id ?? payload?.charge?.id),
          payload?.charge?.status_detail ?? payload?.status_detail ?? payload?.reason ?? 'Falha no pagamento',
        )
        break

      // ── Assinatura cancelada pelo gateway ────────────────────────────────
      case 'subscription.canceled':
        await this.subscriptions.cancelByExternal(payload.externalSubscriptionId)
        break

      // ── Recorrência nativa do gateway (ex: Stripe Subscriptions) ─────────
      // Vincula o id externo assim que o Checkout Session de assinatura é
      // concluído — precisa acontecer antes do primeiro subscription.renewed.
      case 'subscription.linked': {
        const sessao = (payload?.data?.object ?? {}) as { payment_status?: string }
        await this.subscriptions.linkExternalSubscription(
          String(payload?.externalReference ?? ''),
          String(payload?.externalSubscriptionId ?? ''),
          'stripe',
          // Checkout concluído e PAGO: libera na hora, sem depender só do
          // invoice.paid (que pode chegar antes do vínculo e esgotar as
          // tentativas, ou se perder).
          sessao.payment_status === 'paid',
        )
        break
      }

      // Cobrança do ciclo confirmada no cartão salvo (1º ciclo ou renovação).
      case 'subscription.renewed': {
        const periodStart = payload?.periodStart ? new Date(Number(payload.periodStart) * 1000) : new Date()
        const periodEnd = payload?.periodEnd ? new Date(Number(payload.periodEnd) * 1000) : periodStart
        // invoice.paid da Stripe: amount_paid em centavos, currency em minúsculas.
        const fatura = (payload?.data?.object ?? {}) as { id?: string; amount_paid?: number; currency?: string }
        await this.subscriptions.activateByExternal(
          String(payload?.externalSubscriptionId ?? ''),
          periodStart,
          periodEnd,
          {
            amount: Number(fatura.amount_paid ?? 0),
            currency: String(fatura.currency ?? 'brl').toUpperCase(),
            externalInvoiceId: String(fatura.id ?? ''),
          },
        )
        break
      }

      // Cobrança do ciclo recusada no cartão salvo.
      case 'subscription.payment_failed':
        await this.subscriptions.markOverdueByExternal(String(payload?.externalSubscriptionId ?? ''))
        break

      // ── Chargeback ───────────────────────────────────────────────────────
      case 'payment.chargeback':
        await this.invoices.handleChargeback(payload.chargeId)
        break

      // ── Pix expirado ─────────────────────────────────────────────────────
      case 'pix.expired':
        await this.invoices.markChargeExpired(payload.chargeId)
        break

      default:
        this.log.warn(`Tipo de evento não mapeado: ${eventType}`)
    }
  }
}

// ── webhooks.controller.ts ────────────────────────────────────────────────────
import { Controller, Post, Param, Req, Headers, RawBodyRequest } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { MercadoPagoGateway } from '../payments/gateways/mercadopago.gateway'
import { LivePixGateway } from '../payments/gateways/livepix.gateway'
import { StripeGateway } from '../payments/gateways/stripe.gateway'
import { CORA_INVOICE_ID } from '../payments/gateways/cora.gateway'
import { PIX_TXID } from '../payments/gateways/bacen-pix.gateway'
import { SettingsService } from '../settings/settings.service'

@Controller({ path: 'webhooks', version: '1' })
export class WebhooksController {

  private readonly logger = new Logger(WebhooksController.name)

  constructor(
    private readonly ingest: WebhooksIngestService,
    private readonly config: ConfigService,
    private readonly settings: SettingsService,
    private readonly mp: MercadoPagoGateway,
    private readonly livepix: LivePixGateway,
    private readonly stripe: StripeGateway,
  ) {}

  // No padrão do Banco Central, o banco pode acrescentar /pix ao endereço registrado.
  @Post('gateway/inter/pix')
  receiveInterPix(@Req() req: RawBodyRequest<any>) {
    return this.receive('inter', req)
  }

  // Ponto de entrada para qualquer gateway: /api/v1/webhooks/gateway/asaas
  @Post('gateway/:provider')
  async receive(
    @Param('provider') provider: string,
    @Req() req: RawBodyRequest<any>,
    @Headers('x-asaas-signature') asaasSignature?: string,
    @Headers('stripe-signature') stripeSignature?: string,
    @Headers('x-signature') mpSignature?: string,
    @Headers('x-request-id') mpRequestId?: string,
    @Headers('webhook-event-id') coraEventId?: string,
    @Headers('webhook-event-type') coraEventType?: string,
    @Headers('webhook-resource-id') coraResourceId?: string,
  ) {
    // Cora: POST sem corpo, tudo nos cabeçalhos, e resposta esperada em até 2 s.
    // Só guarda e enfileira; quem confirma o pagamento é o processador.
    if (provider === 'cora') {
      const isInvoice = /^invoice\.(paid|canceled|cancelled)$/i.test(coraEventType ?? '')
      if (!isInvoice || !CORA_INVOICE_ID.test(coraResourceId ?? '') || !/^[\w-]{6,200}$/.test(coraEventId ?? '')) {
        return { received: true, ignored: true }
      }
      return this.ingest.ingest({
        gatewayName: 'cora',
        eventType: 'cora.invoice',
        externalEventId: String(coraEventId),
        payload: { chargeId: coraResourceId, event: coraEventType },
        rawBody: Buffer.alloc(0),
      })
    }

    // Efí e Inter: um aviso pode trazer vários Pix. Guarda só os identificadores — o corpo
    // original traz dados do pagador — e quem confirma é o processador.
    // O Inter documenta a lista tanto solta quanto dentro de `pix`.
    if (provider === 'efi' || provider === 'inter') {
      const list = provider === 'inter' && Array.isArray(req.body) ? req.body : req.body?.pix
      const received = (Array.isArray(list) ? list.slice(0, 100) : []).filter(
        (p: any) => PIX_TXID.test(String(p?.txid ?? '')) && /^[A-Za-z0-9]{10,64}$/.test(String(p?.endToEndId ?? '')),
      )
      for (const p of received) {
        await this.ingest.ingest({
          gatewayName: provider,
          eventType: `${provider}.pix`,
          externalEventId: String(p.endToEndId),
          payload: { chargeId: String(p.txid) },
          rawBody: Buffer.alloc(0),
        })
      }
      return { received: true, ignored: received.length === 0 }
    }

    const body = req.body
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(body ?? {}))
    const signature = mpSignature ?? asaasSignature ?? stripeSignature

    if (provider === 'mercadopago') {
      const cfg = await this.settings.getGatewayConfig()
      const dataId = String(body?.data?.id ?? body?.id ?? '')
      if (cfg.mercadopago.webhookSecret && mpSignature && mpRequestId && dataId) {
        this.mp.setCredentials(cfg.mercadopago.accessToken, cfg.mercadopago.webhookSecret)
        const valid = this.mp.validateWebhookSignature(mpSignature, mpRequestId, dataId)
        if (!valid) {
          throw new BadRequestException('Assinatura de webhook inválida')
        }
      }
    } else if (provider === 'stripe') {
      // A Stripe exige os bytes brutos originais do corpo (rawBody) para validar o
      // HMAC — um JSON.stringify do body reparseado teria espaçamento/ordem
      // diferentes e invalidaria a assinatura.
      if (!stripeSignature) {
        throw new BadRequestException('Assinatura de webhook ausente (header stripe-signature)')
      }
      const cfg = await this.settings.getGatewayConfig()
      this.stripe.setCredentials(cfg.stripe.secretKey, cfg.stripe.webhookSecret)
      this.stripe.verifyWebhookSignature(rawBody, stripeSignature) // lança BadRequestException se inválida
    } else {
      const secret = this.config.get<string>(`gateways.${provider}.webhookSecret`)
      if (secret && signature) {
        const valid = this.ingest.validateSignature(rawBody, signature, secret)
        if (!valid) {
          throw new BadRequestException('Assinatura de webhook inválida')
        }
      }
    }

    let eventType =
      provider === 'mercadopago'
        ? (body.action ?? body.type ?? 'unknown')
        : (body.event ?? body.type ?? 'unknown')
    let externalId =
      provider === 'mercadopago'
        ? (body.data?.id ?? body.id ?? body.paymentId)
        : (body.id ?? body.data?.object?.id ?? body.paymentId)

    let payload = body

    // LivePix envia {userId, clientId, event, resource:{id, reference, type}}.
    // NÃO chamamos GET /v2/payments aqui: o evento já é a confirmação do pagamento,
    // aquela rota rejeita o id do recurso, e é uma chamada rate-limited a menos.
    // Ligamos à cobrança pela reference (que casa com o externalChargeId gravado no
    // checkout); o id do recurso fica como candidato de fallback na busca.
    if (provider === 'livepix') {
      this.logger.log(`LivePix webhook payload: ${JSON.stringify(body)}`)
      const resource = (body?.resource ?? {}) as { id?: string; reference?: string; type?: string }
      const reference = String(resource.reference ?? '')
      const resourceId = String(resource.id ?? '')
      const lpEvent = String(body?.event ?? '')

      if (resource.type === 'subscription') {
        eventType = lpEvent === 'cancelled' ? 'subscription.canceled' : 'subscription.new'
        payload = { ...body, externalSubscriptionId: reference || resourceId }
      } else if (resource.type === 'payment') {
        eventType = 'payment.approved'
        payload = {
          ...body,
          chargeId: reference || resourceId,
          chargeIdCandidates: [reference, resourceId].filter(Boolean),
        }
      }

      externalId = resourceId || reference
    }

    // Stripe: o Event já traz o Checkout Session completo em data.object — sem
    // chamada extra à API. externalId = session id, o mesmo gravado como
    // externalChargeId no checkout (correlação direta, como na LivePix).
    if (provider === 'stripe') {
      const stripeType = String(body?.type ?? '')
      const obj = (body?.data?.object ?? {}) as {
        id?: string
        client_reference_id?: string
        mode?: string
        subscription?: string
        period_start?: number
        period_end?: number
        lines?: { data?: Array<{ period?: { start?: number; end?: number } }> }
        parent?: { subscription_details?: { subscription?: string } }
      }
      const objId = String(obj.id ?? '')
      const externalReference = String(obj.client_reference_id ?? '')
      // A partir da API version 2025-03-31 da Stripe, invoice.subscription saiu
      // do nível raiz e foi para dentro de invoice.parent.subscription_details —
      // sem esse fallback, toda fatura de recorrência chega sem o ID vinculável.
      const invoiceSubscriptionId = String(obj.subscription ?? obj.parent?.subscription_details?.subscription ?? '')
      // O período de cobrança real da assinatura vive no item de linha. O
      // period_start/period_end do nível raiz descreve a fatura em si e, na
      // criação, vem com início == fim — usar ele faz a licença nascer vencida
      // (o cliente paga um mês e recebe só os dias de carência). Por isso a
      // linha tem prioridade; o topo é fallback para contas em API antiga.
      const invoiceLine = obj.lines?.data?.find(
        (line) => Number(line?.period?.end ?? 0) > Number(line?.period?.start ?? 0),
      )
      const invoicePeriodStart = invoiceLine?.period?.start ?? obj.period_start ?? null
      const invoicePeriodEnd = invoiceLine?.period?.end ?? obj.period_end ?? null

      if (stripeType === 'checkout.session.completed' && obj.mode === 'subscription') {
        // Recorrência nativa: aqui só vinculamos o external_subscription_id à
        // assinatura interna (via client_reference_id) — quem ativa de fato é o
        // invoice.paid logo em seguida, que já traz o período de cobrança certo.
        eventType = 'subscription.linked'
        payload = { ...body, externalReference, externalSubscriptionId: String(obj.subscription ?? '') }
      } else if (stripeType === 'checkout.session.completed') {
        eventType = 'payment.approved'
        payload = { ...body, chargeId: objId, externalReference }
      } else if (stripeType === 'checkout.session.expired') {
        eventType = 'payment.failed'
        payload = { ...body, chargeId: objId, externalReference, reason: 'checkout_session_expired' }
      } else if (stripeType === 'customer.subscription.deleted') {
        eventType = 'subscription.canceled'
        payload = { ...body, externalSubscriptionId: objId }
      } else if (stripeType === 'invoice.paid') {
        // Cobrança automática do ciclo (1º ou renovação) no cartão salvo.
        eventType = 'subscription.renewed'
        payload = {
          ...body,
          externalSubscriptionId: invoiceSubscriptionId,
          periodStart: invoicePeriodStart,
          periodEnd: invoicePeriodEnd,
        }
      } else if (stripeType === 'invoice.payment_failed') {
        eventType = 'subscription.payment_failed'
        payload = { ...body, externalSubscriptionId: invoiceSubscriptionId }
      } else {
        eventType = stripeType || 'unknown'
      }

      // Idempotência pelo id do EVENTO da Stripe (evt_…), não do objeto. Com o
      // id do objeto, invoice.payment_failed e invoice.paid da MESMA fatura
      // tinham o mesmo id: o "pago" chegava depois e era descartado como
      // duplicado — o cliente pagava e a licença nunca era liberada (NoSigilo,
      // 29/09/2026: 2 clientes, um deles tentou 3x e pagou 3x). Reenvio da
      // própria Stripe repete o mesmo evt_, então a proteção continua valendo.
      const stripeEventId = String(body?.id ?? '')
      externalId = stripeEventId.startsWith('evt_') ? stripeEventId : objId
    }

    if (provider === 'mercadopago' && ['payment.updated', 'payment.created'].includes(eventType) && externalId) {
      const cfg = await this.settings.getGatewayConfig()
      this.mp.setCredentials(cfg.mercadopago.accessToken, cfg.mercadopago.webhookSecret)
      const charge = await this.mp.getCharge(String(externalId))
      const externalReference = String((charge as any).external_reference ?? '')
      const [originType, ...rest] = externalReference.split(':')
      const originId = rest.join(':')
      payload = { ...body, charge, chargeId: String(charge.id), externalReference, originType, originId }
      if (charge.status === 'approved') eventType = 'payment.approved'
      else if (['rejected', 'cancelled', 'refunded', 'charged_back'].includes(charge.status)) eventType = 'payment.failed'
    }

    return this.ingest.ingest({
      gatewayName: provider,
      eventType,
      externalEventId: String(externalId),
      payload,
      rawBody,
      signature,
    })
  }
}
