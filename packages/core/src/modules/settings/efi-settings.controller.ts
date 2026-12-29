import { BadRequestException, Controller, Get, Param, Post, UseGuards } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger'
import { AdminJwtGuard } from '../../shared/guards/admin-jwt.guard'
import { EfiGateway } from '../payments/gateways/efi.gateway'
import { SettingsService } from './settings.service'

const TEST_AMOUNT = 100

/** Configuração da Efí e Pix de teste. O teste não cria pedido, cobrança nem licença no Hub. */
@ApiTags('settings')
@ApiBearerAuth()
@UseGuards(AdminJwtGuard)
@Controller({ path: 'settings/gateway/efi', version: '1' })
export class EfiSettingsController {

  constructor(
    private readonly settings: SettingsService,
    private readonly efi: EfiGateway,
    private readonly config: ConfigService,
  ) {}

  @Post('test')
  @ApiOperation({ summary: 'Testa Client ID, Client Secret e certificado' })
  testConnection() {
    return this.withEfi(async (cfg) => {
      await this.efi.verifyCredentials(cfg)
      return { ok: true, message: `Conexão Efí OK. Ambiente: ${cfg.environment === 'stage' ? '🧪 Teste' : '🚀 Produção'}` }
    })
  }

  @Post('pix-key')
  @ApiOperation({ summary: 'Busca (ou cria) a chave Pix aleatória da conta e salva no Hub' })
  useRandomKey() {
    return this.withEfi(async (cfg) => {
      const { key, created } = await this.efi.ensureRandomKey()
      const config = await this.settings.updateGatewayConfig({ efi: { environment: cfg.environment, pixKey: key } })
      return { ok: true, config, message: created ? 'Chave aleatória criada na Efí e salva.' : 'Chave aleatória da conta salva.' }
    })
  }

  @Post('webhook')
  @ApiOperation({ summary: 'Registra a URL de aviso de pagamento na Efí' })
  registerWebhook() {
    const appUrl = (this.config.get<string>('app.url', '') || this.config.get<string>('APP_URL', '') || '').replace(/\/$/, '')
    if (!appUrl.startsWith('https://')) {
      throw new BadRequestException('Configure APP_URL com o endereço público (https) do Hub.')
    }
    return this.withEfi(async () => {
      await this.efi.registerWebhook(`${appUrl}/api/v1/webhooks/gateway/efi`)
      return { ok: true, message: 'Aviso registrado na Efí.' }
    })
  }

  @Post('test-pix')
  @ApiOperation({ summary: 'Gera um Pix de teste de R$ 1,00 na Efí, sem criar pedido no Hub' })
  createTestPix() {
    return this.withEfi(async () => {
      const charge = await this.efi.createCharge({ amount: TEST_AMOUNT, expiresInSeconds: 3600 })
      if (!charge?.pixCopiaECola) throw new Error('A Efí não gerou o código Pix. Confira a chave Pix.')
      return {
        id: charge.txid,
        amount: TEST_AMOUNT,
        pixCode: charge.pixCopiaECola,
        pixQrCode: await this.efi.getQrCodeImage(charge),
        paid: charge.status === 'CONCLUIDA',
      }
    })
  }

  @Get('test-pix/:id')
  @ApiOperation({ summary: 'Consulta na Efí se o Pix de teste foi pago' })
  getTestPix(@Param('id') id: string) {
    return this.withEfi(async () => {
      const charge = await this.efi.getCharge(id)
      return { id: charge.txid, paid: charge.status === 'CONCLUIDA' && this.efi.paidAmount(charge) >= TEST_AMOUNT }
    })
  }

  private async withEfi<T>(
    action: (cfg: Awaited<ReturnType<SettingsService['getGatewayConfig']>>['efi']) => Promise<T>,
  ): Promise<T> {
    const { efi } = await this.settings.getGatewayConfig()
    if (!efi.clientId || !efi.clientSecret) throw new BadRequestException('Client ID e Client Secret da Efí não configurados.')
    if (!efi.certificatePresent) {
      throw new BadRequestException(`Certificado da Efí (${efi.environment === 'stage' ? 'teste' : 'produção'}) ainda não está no servidor.`)
    }
    try {
      this.efi.setCredentials(efi)
      return await action(efi)
    } catch (err: any) {
      // 400 em vez de 502 para a mensagem real chegar ao frontend (proxy-safe).
      throw new BadRequestException(err?.message ?? 'Falha ao falar com a Efí')
    }
  }
}
