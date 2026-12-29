import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import { CheckoutService } from './checkout.service'
import { PaymentsService } from './payments.service'
import { EfiGateway } from './gateways/efi.gateway'
import { WebhooksController } from '../webhooks/webhooks.service'

const TXID = 'b'.repeat(32)
const E2E = 'E00000000202612282300abcdef12345'
const cfg = { activeGateway: 'asaas', efi: { environment: 'stage', clientId: 'i', clientSecret: 's', pixKey: 'k', isConfigured: true } }
const settings: any = { getGatewayConfig: async () => cfg }
const none = {} as any
const { paidAmount } = EfiGateway.prototype
const paidCharge = (valor = '9.90') => ({
  txid: TXID, status: 'CONCLUIDA', valor: { original: '9.90' }, pixCopiaECola: '000201',
  pix: [{ txid: TXID, endToEndId: E2E, valor, horario: '2026-12-28T20:00:00Z', pagador: { nome: 'Fulano', cpf: '1' } }],
})

describe('Efí: confirmação', () => {
  let repo: any, efi: any, invoices: any, service: PaymentsService
  beforeEach(() => {
    repo = { findChargeByExternalId: jest.fn(async () => ({ id: 'c1', status: 'pending', amount: 990 })), listPendingPix: jest.fn(async () => [{ id: 'c1', externalChargeId: TXID }]), touchCharge: jest.fn() }
    efi = { setCredentials: jest.fn(), getCharge: jest.fn(async () => paidCharge()), paidAmount }
    invoices = { markPaid: jest.fn(async () => undefined), markFailed: jest.fn(async () => undefined) }
    service = new PaymentsService(none, none, none, none, none, efi, settings, repo, invoices)
  })

  it('aviso falso não libera e cobrança desconhecida nem consulta a Efí', async () => {
    efi.getCharge.mockResolvedValue({ txid: TXID, status: 'ATIVA', valor: { original: '9.90' } })
    expect(await service.confirmPixCharge('efi', TXID)).toBe('pending')
    efi.getCharge.mockClear()
    repo.findChargeByExternalId.mockResolvedValue(null)
    expect(await service.confirmPixCharge('efi', TXID)).toBe('pending')
    expect(efi.getCharge).not.toHaveBeenCalled()
    expect(invoices.markPaid).not.toHaveBeenCalled()
  })

  it('paga: libera uma vez com aviso e varredura juntos, sem guardar o pagador', async () => {
    const r = await Promise.all([service.confirmPixCharge('efi', TXID), service.syncPendingPixBatch('efi', 20, 0)])
    expect(r).toEqual(['paid', { scanned: 1, paid: 1, failed: 0 }])
    expect(invoices.markPaid).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(invoices.markPaid.mock.calls[0])).not.toContain('Fulano')
  })

  it('valor menor não libera; cobrança removida vira falha', async () => {
    efi.getCharge.mockResolvedValue(paidCharge('0.01'))
    expect(await service.confirmPixCharge('efi', TXID)).toBe('pending')
    expect(invoices.markPaid).not.toHaveBeenCalled()
    efi.getCharge.mockResolvedValue({ txid: TXID, status: 'REMOVIDA_PELO_PSP', valor: { original: '9.90' } })
    expect(await service.confirmPixCharge('efi', TXID)).toBe('failed')
    expect(invoices.markFailed).toHaveBeenCalledWith(TXID, 'efi_cancelled')
  })
})

describe('Efí: checkout', () => {
  let repo: any, efi: any, reusable: any
  const run = (over: any = {}, routing: any = { PIX: 'efi' }) => new CheckoutService(
    { get: () => '' } as any, settings, none, none, none, none, none, efi, repo,
    { findById: async () => ({ legalName: 'Fulano', email: 'a@b.com', documentClean: '1' }) } as any,
    { findById: async () => ({ status: 'active', amount: 990, currency: 'BRL', name: 'Mensal' }) } as any,
    { findById: async () => ({ name: 'Produto', gatewayRouting: routing }) } as any,
  ).createCheckout({ customerId: 'u', productId: 'p', planId: 'l', originType: 'order', originId: 'o1', billingType: 'PIX', ...over })
  beforeEach(() => {
    reusable = null
    repo = { findInvoiceByOrigin: jest.fn(async () => ({ id: 'i1' })), findReusablePendingPix: jest.fn(async () => reusable), createCharge: jest.fn(async () => ({ id: 'c1', status: 'pending' })) }
    efi = { setCredentials: jest.fn(), createCharge: jest.fn(async () => ({ txid: TXID, status: 'ATIVA', pixCopiaECola: '000201' })), getCharge: jest.fn(async () => paidCharge()), getQrCodeImage: jest.fn(async () => 'data:image/svg+xml;base64,x') }
  })

  it('gera o PIX sem CPF e sem mandar nada do cliente para a Efí', async () => {
    expect(await run()).toMatchObject({ chargeId: 'c1', externalChargeId: TXID, pixCode: '000201', pixQrCode: 'data:image/svg+xml;base64,x', checkoutUrl: null, amount: 990 })
    expect(efi.createCharge.mock.calls[0][0]).toEqual({ amount: 990, expiresInSeconds: 86400 })
    expect(repo.createCharge.mock.calls[0][0]).toMatchObject({ gatewayName: 'efi', externalChargeId: TXID })
  })

  it('segundo clique devolve o mesmo PIX, mesmo se acabou de ser pago; cartão é recusado', async () => {
    reusable = { id: 'c9', status: 'pending', external_charge_id: TXID, pix_qr_code: 'img' }
    expect(await run()).toMatchObject({ chargeId: 'c9', pixCode: '000201', pixQrCode: 'img' })
    expect(efi.createCharge).not.toHaveBeenCalled()
    await expect(run({ billingType: 'CREDIT_CARD' }, { CREDIT_CARD: 'efi' })).rejects.toThrow('apenas PIX')
  })
})

describe('Efí: aviso recebido', () => {
  it('guarda só os identificadores e ignora o aviso de teste e os malformados', async () => {
    const ingest: any = { ingest: jest.fn(async () => ({ received: true })) }
    const controller = new WebhooksController(ingest, none, settings, none, none, none)
    const receive = (body: any) => controller.receive('efi', { body } as any)
    expect(await receive({ pix: [{ txid: TXID, endToEndId: E2E, valor: '9.90', gnExtras: { pagador: { nome: 'Fulano' } } }] })).toEqual({ received: true, ignored: false })
    expect(ingest.ingest).toHaveBeenCalledTimes(1)
    expect(ingest.ingest).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'efi.pix', externalEventId: E2E, payload: { chargeId: TXID } }))
    ingest.ingest.mockClear()
    for (const body of [null, {}, { evento: 'teste_webhook' }, { pix: 'x' }, { pix: [null, { txid: '../x', endToEndId: E2E }] }]) {
      expect(await receive(body)).toEqual({ received: true, ignored: true })
    }
    expect(ingest.ingest).not.toHaveBeenCalled()
  })
})
