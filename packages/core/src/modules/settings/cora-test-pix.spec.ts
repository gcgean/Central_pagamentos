import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import { SettingsController } from './settings.controller'

const ID = 'inv_abcdef123'

describe('Pix de teste da Cora', () => {
  let cfg: any, cora: any, controller: SettingsController
  beforeEach(() => {
    cfg = { cora: { environment: 'stage', clientId: 'int-1', certificatePresent: true } }
    cora = {
      setCredentials: jest.fn(),
      createPixInvoice: jest.fn(async () => ({ id: ID, status: 'OPEN', pix: { emv: '000201' }, customer: { name: 'Fulano' } })),
      getInvoice: jest.fn(async () => ({ id: ID, status: 'PAID', customer: { name: 'Fulano' } })),
      getQrCodeBase64: jest.fn(async () => null),
      simulatePayment: jest.fn(async () => undefined),
    }
    controller = new SettingsController({ getGatewayConfig: async () => cfg } as any, {} as any, {} as any, cora, {} as any)
  })

  it('gera R$ 5 com o CPF limpo e devolve só o necessário', async () => {
    const result = await controller.createCoraTestPix({ payerName: ' Fulano ', payerDocument: '529.982.247-25' })
    expect(cora.createPixInvoice).toHaveBeenCalledWith(expect.objectContaining({ amount: 500, payerName: 'Fulano', payerDocument: '52998224725' }))
    expect(result).toEqual({ id: ID, amount: 500, pixCode: '000201', pixQrCode: null, paid: false })
    expect(await controller.getCoraTestPix(ID)).toEqual({ id: ID, paid: true })
  })

  it('CPF inválido, falta de certificado e erro da Cora viram mensagem clara', async () => {
    expect(() => controller.createCoraTestPix({ payerName: 'Fulano', payerDocument: '111' })).toThrow('inválido')
    cora.simulatePayment.mockRejectedValue(new Error('Erro no gateway Cora: x'))
    await expect(controller.payCoraTestPix(ID)).rejects.toMatchObject({ status: 400, message: 'Erro no gateway Cora: x' })
    cfg.cora.certificatePresent = false
    await expect(controller.createCoraTestPix({ payerName: 'Fulano', payerDocument: '52998224725' })).rejects.toThrow('ainda não estão no servidor')
    expect(cora.createPixInvoice).not.toHaveBeenCalled()
  })
})
