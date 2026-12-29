import {
  Controller, Get, Put, Post, Body, Param, UseGuards, BadRequestException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger'
import { IsOptional, IsString, IsIn, ValidateNested } from 'class-validator'
import { Type } from 'class-transformer'
import { ApiProperty } from '@nestjs/swagger'
import { randomUUID } from 'node:crypto'
import dayjs from 'dayjs'
import { AdminJwtGuard } from '../../shared/guards/admin-jwt.guard'
import { SettingsService, ActiveGateway } from './settings.service'
import { LivePixGateway } from '../payments/gateways/livepix.gateway'
import { StripeGateway } from '../payments/gateways/stripe.gateway'
import { CoraGateway, CORA_MIN_AMOUNT } from '../payments/gateways/cora.gateway'
import { cleanDocument, validateDocument } from '../../shared/utils/document.util'

// ── DTOs ──────────────────────────────────────────────────────────────────────

class MercadoPagoCredentialsDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  accessToken?: string

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  publicKey?: string

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  webhookSecret?: string
}

class AsaasCredentialsDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  apiKey?: string
}

class LivePixCredentialsDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  clientId?: string

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  clientSecret?: string

  @ApiProperty({ required: false, description: 'Scopes da aplicação OAuth2, conforme configurado no painel da LivePix' })
  @IsOptional()
  @IsString()
  scope?: string
}

class StripeCredentialsDto {
  @ApiProperty({ required: false, description: 'Secret Key (sk_test_... ou sk_live_...)' })
  @IsOptional()
  @IsString()
  secretKey?: string

  @ApiProperty({ required: false, description: 'Publishable Key (pk_test_... ou pk_live_...), usada no frontend' })
  @IsOptional()
  @IsString()
  publishableKey?: string

  @ApiProperty({ required: false, description: 'Webhook signing secret (whsec_...). Preenchido automaticamente ao registrar o webhook.' })
  @IsOptional()
  @IsString()
  webhookSecret?: string
}

class CoraCredentialsDto {
  @ApiProperty({ required: false, enum: ['stage', 'production'], description: 'Ambiente da Cora: teste (stage) ou produção' })
  @IsOptional()
  @IsIn(['stage', 'production'])
  environment?: 'stage' | 'production'

  @ApiProperty({ required: false, description: 'Client ID da Integração Direta. Certificado e chave ficam em arquivos no servidor.' })
  @IsOptional()
  @IsString()
  clientId?: string
}

class PixBankCredentialsDto {
  @ApiProperty({ required: false, description: 'O certificado fica em arquivo no servidor.' })
  @IsOptional()
  @IsString()
  clientId?: string

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  clientSecret?: string

  @ApiProperty({ required: false, description: 'Chave Pix da conta que recebe' })
  @IsOptional()
  @IsString()
  pixKey?: string
}

class EfiCredentialsDto extends PixBankCredentialsDto {
  @ApiProperty({ required: false, enum: ['stage', 'production'], description: 'Ambiente da Efí: teste (homologação) ou produção' })
  @IsOptional()
  @IsIn(['stage', 'production'])
  environment?: 'stage' | 'production'
}

class UpdateGatewayDto {
  @ApiProperty({ enum: ['mercadopago', 'asaas', 'livepix', 'stripe'], required: false })
  @IsOptional()
  @IsIn(['mercadopago', 'asaas', 'livepix', 'stripe'])
  activeGateway?: ActiveGateway

  @ApiProperty({ type: MercadoPagoCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => MercadoPagoCredentialsDto)
  mercadopago?: MercadoPagoCredentialsDto

  @ApiProperty({ type: AsaasCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => AsaasCredentialsDto)
  asaas?: AsaasCredentialsDto

  @ApiProperty({ type: LivePixCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => LivePixCredentialsDto)
  livepix?: LivePixCredentialsDto

  @ApiProperty({ type: StripeCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => StripeCredentialsDto)
  stripe?: StripeCredentialsDto

  @ApiProperty({ type: CoraCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CoraCredentialsDto)
  cora?: CoraCredentialsDto

  @ApiProperty({ type: EfiCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => EfiCredentialsDto)
  efi?: EfiCredentialsDto

  @ApiProperty({ type: PixBankCredentialsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PixBankCredentialsDto)
  inter?: PixBankCredentialsDto
}

class TestGatewayDto {
  @ApiProperty({ enum: ['mercadopago', 'asaas', 'livepix', 'stripe', 'cora'] })
  @IsIn(['mercadopago', 'asaas', 'livepix', 'stripe', 'cora'])
  gateway: ActiveGateway | 'cora'
}

class CoraTestPixDto {
  @ApiProperty({ description: 'Nome de quem vai pagar o Pix de teste' })
  @IsString()
  payerName: string

  @ApiProperty({ description: 'CPF ou CNPJ de quem vai pagar. Vai só para a Cora, não fica salvo no Hub.' })
  @IsString()
  payerDocument: string
}

class RegisterLivePixWebhookDto {
  @ApiProperty({
    required: false,
    description: 'URL pública do webhook. Se omitida, usa APP_URL + /api/v1/webhooks/gateway/livepix.',
  })
  @IsOptional()
  @IsString()
  url?: string
}

class RegisterStripeWebhookDto {
  @ApiProperty({
    required: false,
    description: 'URL pública do webhook. Se omitida, usa APP_URL + /api/v1/webhooks/gateway/stripe.',
  })
  @IsOptional()
  @IsString()
  url?: string
}

// ── Controller ────────────────────────────────────────────────────────────────

@ApiTags('settings')
@ApiBearerAuth()
@UseGuards(AdminJwtGuard)
@Controller({ path: 'settings', version: '1' })
export class SettingsController {

  constructor(
    private readonly settings: SettingsService,
    private readonly livepix: LivePixGateway,
    private readonly stripe: StripeGateway,
    private readonly cora: CoraGateway,
    private readonly config: ConfigService,
  ) {}

  @Get('gateway')
  @ApiOperation({ summary: 'Retorna configuração do gateway de pagamento (mascarada)' })
  getGateway() {
    return this.settings.getGatewayConfigMasked()
  }

  @Get('gateway/mercadopago/public-key')
  @ApiOperation({ summary: 'Retorna Public Key do Mercado Pago para tokenização no frontend' })
  async getMercadoPagoPublicKey() {
    const publicKey = await this.settings.getMercadoPagoPublicKey()
    return { publicKey }
  }

  @Put('gateway')
  @ApiOperation({ summary: 'Salva configuração do gateway de pagamento' })
  updateGateway(@Body() dto: UpdateGatewayDto) {
    return this.settings.updateGatewayConfig(dto)
  }

  @Post('gateway/test')
  @ApiOperation({ summary: 'Testa conectividade do gateway selecionado' })
  async testGateway(@Body() dto: TestGatewayDto) {
    const cfg = await this.settings.getGatewayConfig()

    if (dto.gateway === 'mercadopago') {
      if (!cfg.mercadopago.isConfigured) {
        throw new BadRequestException('Access Token do Mercado Pago não configurado.')
      }
      const token = cfg.mercadopago.accessToken
      const isTest = token.startsWith('TEST-')
      const isProd = token.startsWith('APP_USR-')
      if (!isTest && !isProd) {
        throw new BadRequestException(
          'Access Token inválido. Deve começar com TEST- (homologação) ou APP_USR- (produção).',
        )
      }
      const account = await this.settings.validateMercadoPagoCredentials(token)
      return {
        ok: true,
        message: `Conexão Mercado Pago OK. Conta: ${account.accountEmail ?? 'sem e-mail'} (${account.accountId ?? 'sem id'}). Ambiente: ${isTest ? '🧪 Homologação' : '🚀 Produção'}`,
      }
    }

    if (dto.gateway === 'asaas') {
      if (!cfg.asaas.isConfigured) {
        throw new BadRequestException('API Key do Asaas não configurada.')
      }
      return { ok: true, message: 'API Key do Asaas salva com sucesso.' }
    }

    if (dto.gateway === 'livepix') {
      if (!cfg.livepix.isConfigured) {
        throw new BadRequestException('Client ID/Secret da LivePix não configurados.')
      }
      try {
        const result = await this.livepix.verifyCredentials(
          cfg.livepix.clientId,
          cfg.livepix.clientSecret,
          cfg.livepix.scope,
        )
        return {
          ok: true,
          message: `Conexão LivePix OK. Token OAuth emitido com sucesso${result.scope ? ` (scopes: ${result.scope})` : ' (sem scope específico)'}.`,
        }
      } catch (err: any) {
        // Converte para 400 para que a mensagem real chegue ao frontend —
        // um 502 seria interceptado pelo reverse proxy e substituído por HTML.
        throw new BadRequestException(err?.message ?? 'Falha ao testar conexão com a LivePix')
      }
    }

    if (dto.gateway === 'stripe') {
      if (!cfg.stripe.isConfigured) {
        throw new BadRequestException('Secret Key da Stripe não configurada.')
      }
      const isTest = cfg.stripe.secretKey.startsWith('sk_test_')
      const isLive = cfg.stripe.secretKey.startsWith('sk_live_')
      if (!isTest && !isLive) {
        throw new BadRequestException('Secret Key inválida. Deve começar com sk_test_ ou sk_live_.')
      }
      try {
        const account = await this.stripe.verifyCredentials(cfg.stripe.secretKey)
        return {
          ok: true,
          message: `Conexão Stripe OK. Conta: ${account.email ?? account.accountId ?? 'sem identificação'}. Ambiente: ${isTest ? '🧪 Teste' : '🚀 Produção'}`,
        }
      } catch (err: any) {
        throw new BadRequestException(err?.message ?? 'Falha ao testar conexão com a Stripe')
      }
    }

    if (dto.gateway === 'cora') {
      this.assertCoraReady(cfg)
      const ambiente = cfg.cora.environment === 'stage' ? '🧪 Teste' : '🚀 Produção'
      try {
        await this.cora.verifyCredentials(cfg.cora.environment, cfg.cora.clientId)
        return { ok: true, message: `Conexão Cora OK. Ambiente: ${ambiente}` }
      } catch (err: any) {
        throw new BadRequestException(err?.message ?? 'Falha ao testar conexão com a Cora')
      }
    }

    throw new BadRequestException('Gateway desconhecido.')
  }

  private assertCoraReady(cfg: Awaited<ReturnType<SettingsService['getGatewayConfig']>>): void {
    if (!cfg.cora.clientId) throw new BadRequestException('Client ID da Cora não configurado.')
    if (!cfg.cora.certificatePresent) {
      const pasta = cfg.cora.environment === 'stage' ? 'teste' : 'produção'
      throw new BadRequestException(`Certificado e chave da Cora (${pasta}) ainda não estão no servidor.`)
    }
  }

  @Post('gateway/cora/webhook')
  @ApiOperation({ summary: 'Registra (ou confirma) a URL de aviso de pagamento na Cora' })
  async registerCoraWebhook() {
    const cfg = await this.settings.getGatewayConfig()
    this.assertCoraReady(cfg)
    const appUrl = (this.config.get<string>('app.url', '') || this.config.get<string>('APP_URL', '') || '').replace(/\/$/, '')
    if (!/^https:\/\//.test(appUrl)) {
      throw new BadRequestException('Configure APP_URL com o endereço público (https) do Hub.')
    }
    const webhookUrl = `${appUrl}/api/v1/webhooks/gateway/cora`
    try {
      this.cora.setCredentials(cfg.cora.environment, cfg.cora.clientId)
      const result = await this.cora.ensureWebhook(webhookUrl)
      return {
        ok: true,
        webhookUrl,
        webhookId: result.id,
        message: result.alreadyRegistered ? 'Aviso já estava registrado na Cora.' : 'Aviso registrado na Cora.',
      }
    } catch (err: any) {
      throw new BadRequestException(err?.message ?? 'Falha ao registrar o aviso na Cora')
    }
  }

  // ── Pix de teste da Cora ───────────────────────────────────────────────────
  // Vai direto à Cora: não cria pedido, cobrança nem licença no Hub.

  @Post('gateway/cora/test-pix')
  @ApiOperation({ summary: 'Gera um Pix de teste de R$ 5,00 na Cora, sem criar pedido no Hub' })
  createCoraTestPix(@Body() dto: CoraTestPixDto) {
    const payerName = dto.payerName.trim()
    const payerDocument = cleanDocument(dto.payerDocument)
    if (!payerName) throw new BadRequestException('Informe o nome de quem vai pagar.')
    if (!validateDocument(payerDocument, payerDocument.length === 14 ? 'PJ' : 'PF')) {
      throw new BadRequestException('CPF ou CNPJ inválido.')
    }
    return this.withCora(async () => {
      const invoice = await this.cora.createPixInvoice({
        amount: CORA_MIN_AMOUNT,
        description: 'Pix de teste do Hub',
        dueDate: dayjs().add(1, 'day').format('YYYY-MM-DD'),
        payerName,
        payerDocument,
        externalReference: `teste:${randomUUID()}`,
      })
      if (!invoice?.id || !invoice.pix?.emv) {
        throw new BadRequestException('A Cora não gerou o código Pix. Confira se a conta tem uma chave Pix cadastrada.')
      }
      return {
        id: invoice.id,
        amount: CORA_MIN_AMOUNT,
        pixCode: invoice.pix.emv,
        pixQrCode: await this.cora.getQrCodeBase64(invoice),
        paid: invoice.status === 'PAID',
      }
    })
  }

  @Get('gateway/cora/test-pix/:id')
  @ApiOperation({ summary: 'Consulta na Cora se o Pix de teste foi pago' })
  getCoraTestPix(@Param('id') id: string) {
    return this.withCora(async () => {
      const invoice = await this.cora.getInvoice(id)
      return { id: invoice.id, paid: invoice.status === 'PAID' }
    })
  }

  @Post('gateway/cora/test-pix/:id/pay')
  @ApiOperation({ summary: 'Simula o pagamento do Pix de teste (só no ambiente de teste da Cora)' })
  payCoraTestPix(@Param('id') id: string) {
    return this.withCora(async () => {
      await this.cora.simulatePayment(id)
      return { ok: true }
    })
  }

  private async withCora<T>(action: () => Promise<T>): Promise<T> {
    const cfg = await this.settings.getGatewayConfig()
    this.assertCoraReady(cfg)
    try {
      this.cora.setCredentials(cfg.cora.environment, cfg.cora.clientId)
      return await action()
    } catch (err: any) {
      // 400 em vez de 502 para a mensagem real chegar ao frontend (proxy-safe).
      throw new BadRequestException(err?.message ?? 'Falha ao falar com a Cora')
    }
  }

  @Post('gateway/livepix/webhook')
  @ApiOperation({ summary: 'Registra (ou confirma) a URL de webhook da LivePix' })
  async registerLivePixWebhook(@Body() dto: RegisterLivePixWebhookDto) {
    const cfg = await this.settings.getGatewayConfig()
    if (!cfg.livepix.isConfigured) {
      throw new BadRequestException('Client ID/Secret da LivePix não configurados.')
    }

    const appUrl = (this.config.get<string>('app.url', '') || this.config.get<string>('APP_URL', '') || '').replace(/\/$/, '')
    const webhookUrl = dto.url || `${appUrl}/api/v1/webhooks/gateway/livepix`
    if (!/^https?:\/\//.test(webhookUrl)) {
      throw new BadRequestException(
        'Informe uma URL de webhook válida (ou configure APP_URL no ambiente).',
      )
    }

    this.livepix.setCredentials(cfg.livepix.clientId, cfg.livepix.clientSecret, cfg.livepix.scope)
    try {
      const result = await this.livepix.ensureWebhook(webhookUrl)
      return {
        ok: true,
        webhookUrl,
        webhookId: result.id,
        message: result.alreadyRegistered
          ? 'Webhook já estava registrado na LivePix.'
          : 'Webhook registrado com sucesso na LivePix.',
      }
    } catch (err: any) {
      // 400 em vez de 502 para a mensagem real chegar ao frontend (proxy-safe).
      throw new BadRequestException(err?.message ?? 'Falha ao registrar webhook na LivePix')
    }
  }

  @Post('gateway/stripe/webhook')
  @ApiOperation({ summary: 'Registra (ou confirma) o webhook endpoint da Stripe' })
  async registerStripeWebhook(@Body() dto: RegisterStripeWebhookDto) {
    const cfg = await this.settings.getGatewayConfig()
    if (!cfg.stripe.isConfigured) {
      throw new BadRequestException('Secret Key da Stripe não configurada.')
    }

    const appUrl = (this.config.get<string>('app.url', '') || this.config.get<string>('APP_URL', '') || '').replace(/\/$/, '')
    const webhookUrl = dto.url || `${appUrl}/api/v1/webhooks/gateway/stripe`
    if (!/^https?:\/\//.test(webhookUrl)) {
      throw new BadRequestException('Informe uma URL de webhook válida (ou configure APP_URL no ambiente).')
    }

    this.stripe.setCredentials(cfg.stripe.secretKey, cfg.stripe.webhookSecret)
    try {
      const result = await this.stripe.ensureWebhookEndpoint(webhookUrl)
      // A Stripe só revela o signing secret na criação — salvamos automaticamente
      // para que a verificação de assinatura funcione sem passo manual.
      if (result.secret) {
        await this.settings.updateGatewayConfig({ stripe: { webhookSecret: result.secret } })
      }
      return {
        ok: true,
        webhookUrl,
        webhookId: result.id,
        secretSaved: !!result.secret,
        message: !result.alreadyRegistered
          ? 'Webhook registrado na Stripe e signing secret salvo automaticamente.'
          : result.eventsUpdated
            ? 'Webhook já registrado — lista de eventos atualizada com os novos eventos necessários.'
            : 'Webhook já estava registrado na Stripe.',
      }
    } catch (err: any) {
      throw new BadRequestException(err?.message ?? 'Falha ao registrar webhook na Stripe')
    }
  }
}
