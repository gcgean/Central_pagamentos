import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals'
import { ConfigService } from '@nestjs/config'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { AdminJwtGuard } from '../../shared/guards/admin-jwt.guard'
import { EfiGateway } from '../payments/gateways/efi.gateway'
import { InterGateway } from '../payments/gateways/inter.gateway'
import { EfiSettingsController, InterSettingsController } from './pix-bank-settings.controller'
import { SettingsService } from './settings.service'

// As rotas vêm de uma classe base: garante que existem nos dois bancos e que o
// login de administrador vale para todas.
describe('configuração dos bancos de Pix', () => {
  let app: NestFastifyApplication
  let admin = false
  const TXID = 'c'.repeat(32)
  const gateway = () => ({
    setCredentials: jest.fn(), verifyCredentials: jest.fn(async () => undefined), describeConnection: () => 'ok',
    getCharge: jest.fn(async () => ({ txid: TXID, status: 'CONCLUIDA' })), paidAmount: () => 100,
    registerWebhook: jest.fn(async (_url: string) => undefined),
  })
  const efi = gateway()
  const inter = gateway()

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [EfiSettingsController, InterSettingsController],
      providers: [
        { provide: SettingsService, useValue: { getGatewayConfig: async () => ({ efi: { id: 'efi' }, inter: { id: 'inter' } }) } },
        { provide: EfiGateway, useValue: efi },
        { provide: InterGateway, useValue: inter },
        { provide: ConfigService, useValue: { get: () => 'https://hub.exemplo.com/' } },
      ],
    }).overrideGuard(AdminJwtGuard).useValue({ canActivate: () => admin }).compile()
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
    await app.init()
  })
  afterAll(() => app.close())

  const call = (method: 'GET' | 'POST', path: string) => app.inject({ method, url: `/settings/gateway/${path}` })

  it('sem login, nenhuma rota responde', async () => {
    admin = false
    for (const bank of ['efi', 'inter']) {
      for (const path of ['test', 'webhook', 'test-pix']) expect((await call('POST', `${bank}/${path}`)).statusCode).toBe(403)
      expect((await call('GET', `${bank}/test-pix/${TXID}`)).statusCode).toBe(403)
    }
    expect((await call('POST', 'efi/pix-key')).statusCode).toBe(403)
    expect(efi.setCredentials).not.toHaveBeenCalled()
  })

  it('cada banco usa a própria conta e o próprio endereço de aviso', async () => {
    admin = true
    expect((await call('POST', 'inter/test')).json()).toMatchObject({ ok: true, message: 'Conexão Inter OK. ok' })
    expect(inter.verifyCredentials).toHaveBeenCalledWith({ id: 'inter' })
    expect((await call('GET', `inter/test-pix/${TXID}`)).json()).toEqual({ id: TXID, paid: true })
    await call('POST', 'inter/webhook')
    expect(inter.registerWebhook).toHaveBeenCalledWith('https://hub.exemplo.com/api/v1/webhooks/gateway/inter')
    expect(efi.setCredentials).not.toHaveBeenCalled()
    expect((await call('POST', 'inter/pix-key')).statusCode).toBe(404)
  })
})
