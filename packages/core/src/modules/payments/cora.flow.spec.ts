import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import { CheckoutService } from './checkout.service'
import { PaymentsService } from './payments.service'
import { WebhooksController } from '../webhooks/webhooks.service'
import { buildSyntheticDocument } from '../../shared/utils/document.util'

const ID = 'inv_abcdef123'
const cfg = { activeGateway: 'asaas', cora: { environment: 'stage', clientId: 'int-1', isConfigured: true } }
const settings: any = { getGatewayConfig: async () => cfg }

describe('Cora: confirmação', () => {
  let repo: any, cora: any, invoices: any, service: PaymentsService
  beforeEach(() => {
    repo = { findChargeByExternalId: jest.fn(async () => ({ id: 'c1', status: 'pending', amount: 990 })), listPendingPix: jest.fn(async () => [{ id: 'c1', externalChargeId: ID }]), touchCharge: jest.fn() }
    cora = { setCredentials: jest.fn(), getInvoice: jest.fn(async () => ({ id: ID, status: 'PAID', total_amount: 990, total_paid: 990, customer: { name: 'Fulano' } })) }
    invoices = { markPaid: jest.fn(async () => undefined), markFailed: jest.fn(async () => undefined) }
    service = new PaymentsService({} as any, {} as any, {} as any, {} as any, cora, {} as any, {} as any, settings, repo, invoices)
  })

  it('aviso falso não libera: a Cora diz que está em aberto', async () => {
    cora.getInvoice.mockResolvedValue({ id: ID, status: 'OPEN', total_paid: 0 })
    expect(await service.confirmPixCharge('cora', ID)).toBe('pending')
    expect(invoices.markPaid).not.toHaveBeenCalled()
  })

  it('aviso de cobrança desconhecida nem chega a consultar a Cora', async () => {
    repo.findChargeByExternalId.mockResolvedValue(null)
    expect(await service.confirmPixCharge('cora', ID)).toBe('pending')
    expect(cora.getInvoice).not.toHaveBeenCalled()
  })

  it('paga: libera uma vez, mesmo com aviso e varredura juntos, sem guardar o nome', async () => {
    const r = await Promise.all([service.confirmPixCharge('cora', ID), service.confirmPixCharge('cora', ID)])
    expect(r).toEqual(['paid', 'paid'])
    expect(invoices.markPaid).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(invoices.markPaid.mock.calls[0])).not.toContain('Fulano')
  })

  it('valor menor que o cobrado não libera', async () => {
    cora.getInvoice.mockResolvedValue({ id: ID, status: 'PAID', total_paid: 500 })
    expect(await service.confirmPixCharge('cora', ID)).toBe('pending')
    expect(invoices.markPaid).not.toHaveBeenCalled()
  })

  it('já paga: ignora repetição, mas a nova tentativa do aviso refaz a liberação', async () => {
    repo.findChargeByExternalId.mockResolvedValue({ id: 'c1', status: 'paid', amount: 990 })
    await service.confirmPixCharge('cora', ID)
    expect(invoices.markPaid).not.toHaveBeenCalled()
    await service.confirmPixCharge('cora', ID, true)
    expect(invoices.markPaid).toHaveBeenCalledTimes(1)
  })

  it('varredura segue depois de um erro e não roda sem credenciais', async () => {
    repo.listPendingPix.mockResolvedValue([{ id: 'c0', externalChargeId: 'inv_erro000' }, { id: 'c1', externalChargeId: ID }])
    cora.getInvoice.mockRejectedValueOnce(new Error('fora do ar'))
    expect(await service.syncPendingPixBatch('cora', 20, 0)).toEqual({ scanned: 2, paid: 1, failed: 0 })
    cfg.cora.isConfigured = false
    expect((await service.syncPendingPixBatch('cora', 20, 0)).scanned).toBe(0)
    cfg.cora.isConfigured = true
  })
})

describe('Cora: checkout', () => {
  const email = 'a@b.com'
  let repo: any, cora: any, amount: number, reusable: any
  const run = (over: any = {}, product: any = { gatewayRouting: { PIX: 'cora' } }) => {
    const service = new CheckoutService({ get: () => '' } as any, settings, {} as any, {} as any, {} as any, {} as any, cora, {} as any, {} as any, repo,
      { findById: async () => ({ legalName: 'Fulano', email, documentClean: buildSyntheticDocument(email, 'PF') }), persistDocumentFromCheckout: jest.fn() } as any,
      { findById: async () => ({ status: 'active', amount, currency: 'BRL', name: 'Mensal' }) } as any,
      { findById: async () => ({ name: 'Produto', ...product }) } as any)
    return service.createCheckout({ customerId: 'u', productId: 'p', planId: 'l', originType: 'order', originId: 'o1', billingType: 'PIX', payerDocument: '529.982.247-25', ...over })
  }
  beforeEach(() => {
    amount = 990
    reusable = null
    repo = { findInvoiceByOrigin: jest.fn(async () => ({ id: 'i1' })), findReusablePendingPix: jest.fn(async () => reusable), createCharge: jest.fn(async () => ({ id: 'c1', status: 'pending' })) }
    cora = { setCredentials: jest.fn(), createPixInvoice: jest.fn(async () => ({ id: ID, status: 'OPEN', pix: { emv: '000201' } })), getInvoice: jest.fn(async () => ({ id: ID, status: 'PAID', pix: { emv: '000201' } })), getQrCodeBase64: jest.fn(async () => null) }
  })

  it('devolve copia e cola na própria tela, mesmo sem a imagem', async () => {
    expect(await run()).toMatchObject({ chargeId: 'c1', externalChargeId: ID, pixCode: '000201', pixQrCode: null, checkoutUrl: null, amount: 990 })
    expect(repo.createCharge.mock.calls[0][0]).toMatchObject({ gatewayName: 'cora', externalChargeId: ID, paymentMethod: 'pix' })
  })

  it('segundo clique devolve o mesmo PIX, inclusive se acabou de ser pago', async () => {
    reusable = { id: 'c9', status: 'pending', external_charge_id: ID, pix_qr_code: 'img' }
    expect(await run()).toMatchObject({ chargeId: 'c9', pixCode: '000201', pixQrCode: 'img' })
    expect(cora.createPixInvoice).not.toHaveBeenCalled()
  })

  it('recusa menos de R$ 5, cartão e cliente sem CPF de verdade', async () => {
    await expect(run({ payerDocument: undefined })).rejects.toThrow()
    await expect(run({ billingType: 'CREDIT_CARD' }, { gatewayRouting: { CREDIT_CARD: 'cora' } })).rejects.toThrow('apenas PIX')
    amount = 490
    await expect(run()).rejects.toThrow('R$ 5,00')
    expect(cora.createPixInvoice).not.toHaveBeenCalled()
  })

  it('documento sintético que passa nos dígitos também é recusado', async () => {
    const service: any = new CheckoutService({} as any, settings, {} as any, {} as any, {} as any, {} as any, cora, {} as any, {} as any, repo, {} as any, {} as any, {} as any)
    expect(() => service.assertRealDocument(buildSyntheticDocument(email, 'PF', 3), ' A@B.com ')).toThrow()
    expect(() => service.assertRealDocument('52998224725', email)).not.toThrow()
  })
})

describe('Cora: aviso recebido', () => {
  const ingest: any = { ingest: jest.fn(async () => ({ received: true })) }
  const controller = new WebhooksController(ingest, {} as any, settings, {} as any, {} as any, {} as any)
  const receive = (type?: string, resource?: string, event = 'evt_abcdef1') =>
    controller.receive('cora', { body: null } as any, undefined, undefined, undefined, undefined, event, type, resource)

  it('aceita POST sem corpo e só guarda aviso de cobrança bem formado', async () => {
    await receive('invoice.PAID', ID)
    expect(ingest.ingest).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'cora.invoice', externalEventId: 'evt_abcdef1', payload: { chargeId: ID, event: 'invoice.PAID' } }))
    ingest.ingest.mockClear()
    for (const [t, r] of [['transfer.COMPLETED', ID], ['invoice.PAID', '../x'], [undefined, undefined]]) {
      expect(await receive(t, r)).toEqual({ received: true, ignored: true })
    }
    expect(ingest.ingest).not.toHaveBeenCalled()
  })
})
