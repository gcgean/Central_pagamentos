import { Injectable, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { SettingsRepository } from './settings.repository'
import { coraCertFiles, CoraEnvironment } from '../payments/gateways/cora.gateway'
import { efiCertFile, EfiCredentials, EfiEnvironment } from '../payments/gateways/efi.gateway'
import { interCertFiles } from '../payments/gateways/inter.gateway'
import { PixBankCredentials } from '../payments/gateways/bacen-pix.gateway'

export type ActiveGateway = 'mercadopago' | 'asaas' | 'livepix' | 'stripe'

export interface GatewayConfig {
  activeGateway: ActiveGateway
  mercadopago: {
    accessToken: string
    publicKey: string
    webhookSecret: string
    isConfigured: boolean
  }
  asaas: {
    apiKey: string
    isConfigured: boolean
  }
  livepix: {
    clientId: string
    clientSecret: string
    scope: string
    isConfigured: boolean
  }
  stripe: {
    secretKey: string
    publishableKey: string
    webhookSecret: string
    isConfigured: boolean
  }
  // Fora de ActiveGateway de propósito: a Cora só faz PIX, então é escolhida por
  // produto (gatewayRouting.PIX), nunca como gateway global.
  cora: {
    environment: CoraEnvironment
    clientId: string
    certificatePresent: boolean
    isConfigured: boolean
  }
  // Também só PIX, escolhida por produto. Teste e produção têm credenciais
  // próprias, guardadas separadas: trocar de ambiente não apaga nada.
  efi: EfiCredentials & {
    certificatePresent: boolean
    isConfigured: boolean
  }
  // Também só PIX, escolhido por produto. Só existe em produção.
  inter: PixBankCredentials & {
    certificatePresent: boolean
    isConfigured: boolean
  }
}

export interface UpdateGatewayConfigDto {
  activeGateway?: ActiveGateway
  mercadopago?: {
    accessToken?: string
    publicKey?: string
    webhookSecret?: string
  }
  asaas?: {
    apiKey?: string
  }
  livepix?: {
    clientId?: string
    clientSecret?: string
    scope?: string
  }
  stripe?: {
    secretKey?: string
    publishableKey?: string
    webhookSecret?: string
  }
  cora?: {
    environment?: CoraEnvironment
    clientId?: string
  }
  efi?: Partial<EfiCredentials>
  inter?: Partial<PixBankCredentials>
}

@Injectable()
export class SettingsService implements OnModuleInit {

  constructor(
    private readonly repo: SettingsRepository,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit() {
    await this.repo.ensureTable()
  }

  // ── Leitura ────────────────────────────────────────────────────────────────

  async getGatewayConfig(): Promise<GatewayConfig> {
    const settings = await this.repo.getByPrefix('gateway.')

    const mpToken   = settings['gateway.mercadopago.access_token']  ?? this.config.get<string>('MERCADOPAGO_ACCESS_TOKEN',  '')
    const mpPublic  = settings['gateway.mercadopago.public_key']    ?? this.config.get<string>('MERCADOPAGO_PUBLIC_KEY', '')
    const mpSecret  = settings['gateway.mercadopago.webhook_secret'] ?? this.config.get<string>('MERCADOPAGO_WEBHOOK_SECRET', '')
    const asaasKey  = settings['gateway.asaas.api_key']             ?? this.config.get<string>('ASAAS_API_KEY', '')

    const lpClientId     = settings['gateway.livepix.client_id']     ?? this.config.get<string>('LIVEPIX_CLIENT_ID', '')
    const lpClientSecret = settings['gateway.livepix.client_secret'] ?? this.config.get<string>('LIVEPIX_CLIENT_SECRET', '')
    const lpScope         = settings['gateway.livepix.scope']         ?? this.config.get<string>('LIVEPIX_SCOPE', '')

    const stripeSecretKey      = settings['gateway.stripe.secret_key']      ?? this.config.get<string>('STRIPE_SECRET_KEY', '')
    const stripePublishableKey = settings['gateway.stripe.publishable_key'] ?? this.config.get<string>('STRIPE_PUBLISHABLE_KEY', '')
    const stripeWebhookSecret  = settings['gateway.stripe.webhook_secret']  ?? this.config.get<string>('STRIPE_WEBHOOK_SECRET', '')

    const coraClientId = settings['gateway.cora.client_id'] ?? this.config.get<string>('CORA_CLIENT_ID', '')
    const coraEnvironment: CoraEnvironment =
      (settings['gateway.cora.environment'] ?? this.config.get<string>('CORA_ENVIRONMENT', 'stage')) === 'production'
        ? 'production'
        : 'stage'
    const coraCertificatePresent = coraCertFiles(
      this.config.get<string>('CORA_CERT_DIR', '/run/secrets/cora'), coraEnvironment,
    ).present

    const efiEnvironment: EfiEnvironment = settings['gateway.efi.environment'] === 'production' ? 'production' : 'stage'
    const efi: EfiCredentials = {
      environment:  efiEnvironment,
      clientId:     settings[`gateway.efi.${efiEnvironment}.client_id`] ?? '',
      clientSecret: settings[`gateway.efi.${efiEnvironment}.client_secret`] ?? '',
      pixKey:       settings[`gateway.efi.${efiEnvironment}.pix_key`] ?? '',
    }
    const efiCertificatePresent = efiCertFile(
      this.config.get<string>('EFI_CERT_DIR', '/run/secrets/efi'), efiEnvironment,
    ).present

    const inter: PixBankCredentials = {
      clientId:     settings['gateway.inter.client_id'] ?? '',
      clientSecret: settings['gateway.inter.client_secret'] ?? '',
      pixKey:       settings['gateway.inter.pix_key'] ?? '',
    }
    const interCertificatePresent = interCertFiles(this.config.get<string>('INTER_CERT_DIR', '/run/secrets/inter')).present

    const dbActive = settings['gateway.active']
    const activeGateway: ActiveGateway =
      dbActive === 'mercadopago' || dbActive === 'livepix' || dbActive === 'stripe' ? dbActive : 'asaas'

    return {
      activeGateway,
      mercadopago: {
        accessToken:  mpToken,
        publicKey:    mpPublic,
        webhookSecret: mpSecret,
        isConfigured: !!mpToken,
      },
      asaas: {
        apiKey:       asaasKey,
        isConfigured: !!asaasKey,
      },
      livepix: {
        clientId:     lpClientId,
        clientSecret: lpClientSecret,
        scope:        lpScope,
        isConfigured: !!lpClientId && !!lpClientSecret,
      },
      stripe: {
        secretKey:      stripeSecretKey,
        publishableKey: stripePublishableKey,
        webhookSecret:  stripeWebhookSecret,
        isConfigured:   !!stripeSecretKey,
      },
      cora: {
        environment:        coraEnvironment,
        clientId:           coraClientId,
        certificatePresent: coraCertificatePresent,
        isConfigured:       !!coraClientId && coraCertificatePresent,
      },
      efi: {
        ...efi,
        certificatePresent: efiCertificatePresent,
        isConfigured:       !!efi.clientId && !!efi.clientSecret && !!efi.pixKey && efiCertificatePresent,
      },
      inter: {
        ...inter,
        certificatePresent: interCertificatePresent,
        isConfigured:       !!inter.clientId && !!inter.clientSecret && !!inter.pixKey && interCertificatePresent,
      },
    }
  }

  /** Versão mascarada para exibição no frontend */
  async getGatewayConfigMasked(): Promise<GatewayConfig> {
    const cfg = await this.getGatewayConfig()
    return {
      ...cfg,
      mercadopago: {
        ...cfg.mercadopago,
        accessToken:   cfg.mercadopago.accessToken   ? this.mask(cfg.mercadopago.accessToken)   : '',
        publicKey:     cfg.mercadopago.publicKey,
        webhookSecret: cfg.mercadopago.webhookSecret ? this.mask(cfg.mercadopago.webhookSecret) : '',
      },
      asaas: {
        ...cfg.asaas,
        apiKey: cfg.asaas.apiKey ? this.mask(cfg.asaas.apiKey) : '',
      },
      livepix: {
        ...cfg.livepix,
        clientId:     cfg.livepix.clientId,
        clientSecret: cfg.livepix.clientSecret ? this.mask(cfg.livepix.clientSecret) : '',
      },
      stripe: {
        ...cfg.stripe,
        secretKey:     cfg.stripe.secretKey ? this.mask(cfg.stripe.secretKey) : '',
        publishableKey: cfg.stripe.publishableKey,
        webhookSecret:  cfg.stripe.webhookSecret ? this.mask(cfg.stripe.webhookSecret) : '',
      },
      efi: {
        ...cfg.efi,
        clientSecret: cfg.efi.clientSecret ? this.mask(cfg.efi.clientSecret) : '',
      },
      inter: {
        ...cfg.inter,
        clientSecret: cfg.inter.clientSecret ? this.mask(cfg.inter.clientSecret) : '',
      },
    }
  }

  // ── Escrita ────────────────────────────────────────────────────────────────

  async updateGatewayConfig(dto: UpdateGatewayConfigDto): Promise<GatewayConfig> {
    if (dto.activeGateway !== undefined) {
      await this.repo.set('gateway.active', dto.activeGateway)
    }

    if (dto.mercadopago?.accessToken !== undefined && dto.mercadopago.accessToken !== '') {
      await this.repo.set('gateway.mercadopago.access_token', dto.mercadopago.accessToken)
    }
    if (dto.mercadopago?.publicKey !== undefined && dto.mercadopago.publicKey !== '') {
      await this.repo.set('gateway.mercadopago.public_key', dto.mercadopago.publicKey)
    }
    if (dto.mercadopago?.webhookSecret !== undefined && dto.mercadopago.webhookSecret !== '') {
      await this.repo.set('gateway.mercadopago.webhook_secret', dto.mercadopago.webhookSecret)
    }

    if (dto.asaas?.apiKey !== undefined && dto.asaas.apiKey !== '') {
      await this.repo.set('gateway.asaas.api_key', dto.asaas.apiKey)
    }

    if (dto.livepix?.clientId !== undefined && dto.livepix.clientId !== '') {
      await this.repo.set('gateway.livepix.client_id', dto.livepix.clientId)
    }
    if (dto.livepix?.clientSecret !== undefined && dto.livepix.clientSecret !== '') {
      await this.repo.set('gateway.livepix.client_secret', dto.livepix.clientSecret)
    }
    // scope pode ser salvo vazio de propósito: sem scope, o servidor OAuth da
    // LivePix concede os scopes padrão do app. Por isso salvamos mesmo quando '',
    // ao contrário de client_id/secret (que nunca devem ser zerados por engano).
    if (dto.livepix?.scope !== undefined) {
      await this.repo.set('gateway.livepix.scope', dto.livepix.scope)
    }

    if (dto.stripe?.secretKey !== undefined && dto.stripe.secretKey !== '') {
      await this.repo.set('gateway.stripe.secret_key', dto.stripe.secretKey)
    }
    if (dto.stripe?.publishableKey !== undefined && dto.stripe.publishableKey !== '') {
      await this.repo.set('gateway.stripe.publishable_key', dto.stripe.publishableKey)
    }
    if (dto.stripe?.webhookSecret !== undefined && dto.stripe.webhookSecret !== '') {
      await this.repo.set('gateway.stripe.webhook_secret', dto.stripe.webhookSecret)
    }

    if (dto.cora?.environment !== undefined) {
      await this.repo.set('gateway.cora.environment', dto.cora.environment)
    }
    if (dto.cora?.clientId !== undefined && dto.cora.clientId.trim() !== '') {
      await this.repo.set('gateway.cora.client_id', dto.cora.clientId.trim())
    }

    if (dto.efi) {
      const environment = dto.efi.environment ?? (await this.getGatewayConfig()).efi.environment
      await this.repo.set('gateway.efi.environment', environment)
      await this.savePixBank(`gateway.efi.${environment}`, dto.efi)
    }
    if (dto.inter) await this.savePixBank('gateway.inter', dto.inter)

    return this.getGatewayConfigMasked()
  }

  /** Campo vazio mantém o que já estava salvo. */
  private async savePixBank(prefix: string, dto: Partial<PixBankCredentials>): Promise<void> {
    const fields = { client_id: dto.clientId, client_secret: dto.clientSecret, pix_key: dto.pixKey }
    for (const [field, value] of Object.entries(fields)) {
      if (value?.trim()) await this.repo.set(`${prefix}.${field}`, value.trim())
    }
  }

  async validateMercadoPagoCredentials(accessToken: string): Promise<{ accountEmail?: string; accountId?: number }> {
    const res = await fetch('https://api.mercadopago.com/users/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`Falha ao validar credenciais no Mercado Pago: ${res.status} ${text}`)
    }
    const data = await res.json() as { email?: string; id?: number }
    return { accountEmail: data.email, accountId: data.id }
  }

  async getMercadoPagoPublicKey(): Promise<string> {
    const cfg = await this.getGatewayConfig()
    if (cfg.mercadopago.publicKey) return cfg.mercadopago.publicKey
    if (!cfg.mercadopago.accessToken) {
      throw new Error('Access Token do Mercado Pago não configurado')
    }

    // Tenta pegar a Public Key através da API do Mercado Pago
    try {
      const res = await fetch('https://api.mercadopago.com/v1/account/public_key', {
        headers: { Authorization: `Bearer ${cfg.mercadopago.accessToken}` },
      })
      if (!res.ok) {
        throw new Error(`Status ${res.status}`)
      }
      const data = await res.json() as { public_key?: string }
      if (data.public_key) {
        await this.repo.set('gateway.mercadopago.public_key', data.public_key)
        return data.public_key
      }
    } catch (err) {
      // Ignora erro se não conseguiu obter dinamicamente e exige do admin
    }

    throw new Error('Public Key do Mercado Pago não encontrada. Por favor, configure a Public Key manualmente no menu Configurações > Gateway.')
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private mask(val: string): string {
    if (val.length <= 8) return '••••••••'
    return val.slice(0, 6) + '•'.repeat(Math.max(val.length - 10, 4)) + val.slice(-4)
  }
}
