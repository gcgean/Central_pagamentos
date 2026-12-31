import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import dayjs from 'dayjs'
import { InvoicesService } from './invoices.service'

describe('InvoicesService', () => {
  const repo: any = {
    findLatestChargeByExternalId: jest.fn(),
    updateCharge: jest.fn(),
    createPayment: jest.fn(),
    findById: jest.fn(),
    updateInvoice: jest.fn(),
  }
  const subscriptions: any = {
    findById: jest.fn(),
    activate: jest.fn(),
    markOverdue: jest.fn(),
  }
  const licenses: any = {
    emit: jest.fn(),
    findByCustomerAndProduct: jest.fn(),
    suspend: jest.fn(),
  }
  const orders: any = { findById: jest.fn(), markPaid: jest.fn() }
  const internalEvents: any = { dispatch: jest.fn() }
  const accessCache: any = { invalidateStatus: jest.fn(), invalidateCustomer: jest.fn() }

  let service: InvoicesService

  beforeEach(() => {
    jest.clearAllMocks()
    service = new InvoicesService(repo, subscriptions, licenses, orders, internalEvents, accessCache)
  })

  it('markPaid deve publicar payment.approved e invalidar cache de acesso', async () => {
    repo.findLatestChargeByExternalId.mockResolvedValue({
      id: 'charge-local-1',
      status: 'pending',
      customer_id: 'cust-1',
      amount: 9900,
      currency: 'BRL',
      payment_method: 'pix',
      gateway_name: 'mercadopago',
      invoice_id: 'inv-1',
    })
    repo.findById.mockResolvedValue({
      id: 'inv-1',
      subscription_id: 'sub-1',
    })
    subscriptions.findById
      .mockResolvedValueOnce({
        id: 'sub-1',
        customerId: 'cust-1',
        productId: 'prod-1',
        plan: { intervalUnit: 'month', intervalCount: 1 },
      })
      .mockResolvedValueOnce({
        id: 'sub-1',
        customerId: 'cust-1',
        productId: 'prod-1',
        plan: { intervalUnit: 'month', intervalCount: 1 },
      })

    await service.markPaid('charge-ext-1', { id: 'pay-1' })

    expect(internalEvents.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'payment.approved',
      productId: 'prod-1',
      customerId: 'cust-1',
    }))
    expect(accessCache.invalidateStatus).toHaveBeenCalledWith('cust-1', 'prod-1')
  })

  describe('validade da compra avulsa', () => {
    const pagar = async (licenca: any, plan: any) => {
      repo.findLatestChargeByExternalId.mockResolvedValue({ id: 'c1', status: 'pending', customer_id: 'cust-1', amount: 990, currency: 'BRL', payment_method: 'pix', invoice_id: 'inv-1' })
      repo.findById.mockResolvedValue({ id: 'inv-1', order_id: 'ord-1' })
      orders.findById.mockResolvedValue({ id: 'ord-1', customerId: 'cust-1', productId: 'prod-1', planId: 'pl-1', plan })
      licenses.findByCustomerAndProduct.mockResolvedValue(licenca)
      await service.markPaid('ext-1', { id: 'pay-1' })
      return licenses.emit.mock.calls[0][0].expiresAt
    }
    const mensal = { intervalUnit: 'month', intervalCount: 1 }
    const anual = { intervalUnit: 'year', intervalCount: 1 }
    const emDias = (n: number) => dayjs().add(n, 'day').toDate()
    const dia = (d: any) => dayjs(d).format('YYYY-MM-DD')

    it('renovou antes de vencer: soma ao que já tinha', async () => {
      const fim = emDias(5)
      expect(dia(await pagar({ status: 'active', originType: 'order', expiresAt: fim }, mensal))).toBe(dia(dayjs(fim).add(1, 'month')))
    })

    it('mensal pago por quem tem o anual não tira o ano', async () => {
      const fim = emDias(360)
      expect(dia(await pagar({ status: 'active', originType: 'order', expiresAt: fim }, mensal))).toBe(dia(dayjs(fim).add(1, 'month')))
    })

    it('sem licença, vencida, suspensa ou em teste: conta de hoje', async () => {
      for (const l of [
        null,
        { status: 'active', originType: 'order', expiresAt: emDias(-3) },
        { status: 'suspended', originType: 'order', expiresAt: emDias(10) },
        { status: 'active', originType: 'trial', expiresAt: emDias(10) },
      ]) {
        jest.clearAllMocks()
        expect(dia(await pagar(l, anual))).toBe(dia(dayjs().add(1, 'year')))
      }
    })

    it('plano vitalício continua sem data de fim', async () => {
      expect(await pagar(null, { intervalUnit: 'lifetime', intervalCount: 1 })).toBeNull()
    })
  })
})
