import { BadRequestException, Controller, Get, Param, Post, UseGuards } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger'
import { AdminJwtGuard } from '../../shared/guards/admin-jwt.guard'
import { EfiGateway } from '../payments/gateways/efi.gateway'
import { InterGateway } from '../payments/gateways/inter.gateway'
import { SettingsService } from './settings.service'

const TEST_AMOUNT = 100

/** Testes e aviso de pagamento dos bancos de Pix. O teste não cria pedido, cobrança nem licença no Hub. */
abstract class PixBankSettingsController<G extends EfiGateway | InterGateway> {

  constructor(
    private readonly bank: { id: 'efi' | 'inter'; name: string },
    protected readonly settings: SettingsService,
    private readonly gateway: G,
    private readonly config: ConfigService,
  ) {}

  @Post('test')
  @ApiOperation({ summary: 'Testa Client ID, Client Secret e certificado' })
  testConnection() {
    return this.withBank(async (gateway, cfg) => {
      await gateway.verifyCredentials(cfg)
      return { ok: true, message: `Conexão ${this.bank.name} OK. ${gateway.describeConnection()}` }
    })
  }

  @Post('webhook')
  @ApiOperation({ summary: 'Registra no banco a URL de aviso de pagamento' })
  registerWebhook() {
    const appUrl = (this.config.get<string>('app.url', '') || this.config.get<string>('APP_URL', '') || '').replace(/\/$/, '')
    if (!appUrl.startsWith('https://')) {
      throw new BadRequestException('Configure APP_URL com o endereço público (https) do Hub.')
    }
    return this.withBank(async (gateway) => {
      await gateway.registerWebhook(`${appUrl}/api/v1/webhooks/gateway/${this.bank.id}`)
      return { ok: true, message: 'Aviso de pagamento registrado.' }
    })
  }

  @Post('test-pix')
  @ApiOperation({ summary: 'Gera um Pix de teste de R$ 1,00, sem criar pedido no Hub' })
  createTestPix() {
    return this.withBank(async (gateway) => {
      const charge = await gateway.createCharge({ amount: TEST_AMOUNT, expiresInSeconds: 3600 })
      if (!charge?.pixCopiaECola) throw new Error('O banco não gerou o código Pix. Confira a chave Pix.')
      return {
        id: charge.txid,
        amount: TEST_AMOUNT,
        pixCode: charge.pixCopiaECola,
        pixQrCode: await gateway.getQrCodeImage(charge),
        paid: charge.status === 'CONCLUIDA',
      }
    })
  }

  @Get('test-pix/:id')
  @ApiOperation({ summary: 'Consulta no banco se o Pix de teste foi pago' })
  getTestPix(@Param('id') id: string) {
    return this.withBank(async (gateway) => {
      const charge = await gateway.getCharge(id)
      return { id: charge.txid, paid: charge.status === 'CONCLUIDA' && gateway.paidAmount(charge) >= TEST_AMOUNT }
    })
  }

  protected async withBank<T>(action: (gateway: G, cfg: any) => Promise<T>): Promise<T> {
    const cfg: any = (await this.settings.getGatewayConfig())[this.bank.id]
    try {
      this.gateway.setCredentials(cfg)
      return await action(this.gateway, cfg)
    } catch (err: any) {
      // 400 em vez de 502 para a mensagem real chegar ao frontend (proxy-safe).
      throw new BadRequestException(err?.message ?? `Falha ao falar com o banco (${this.bank.name})`)
    }
  }
}

@ApiTags('settings')
@ApiBearerAuth()
@UseGuards(AdminJwtGuard)
@Controller({ path: 'settings/gateway/efi', version: '1' })
export class EfiSettingsController extends PixBankSettingsController<EfiGateway> {

  constructor(settings: SettingsService, gateway: EfiGateway, config: ConfigService) {
    super({ id: 'efi', name: 'Efí' }, settings, gateway, config)
  }

  @Post('pix-key')
  @ApiOperation({ summary: 'Busca (ou cria) a chave Pix aleatória da conta e salva no Hub' })
  useRandomKey() {
    return this.withBank(async (gateway, cfg) => {
      const { key, created } = await gateway.ensureRandomKey()
      const config = await this.settings.updateGatewayConfig({ efi: { environment: cfg.environment, pixKey: key } })
      return { ok: true, config, message: created ? 'Chave aleatória criada na Efí e salva.' : 'Chave aleatória da conta salva.' }
    })
  }
}

@ApiTags('settings')
@ApiBearerAuth()
@UseGuards(AdminJwtGuard)
@Controller({ path: 'settings/gateway/inter', version: '1' })
export class InterSettingsController extends PixBankSettingsController<InterGateway> {

  constructor(settings: SettingsService, gateway: InterGateway, config: ConfigService) {
    super({ id: 'inter', name: 'Inter' }, settings, gateway, config)
  }
}
