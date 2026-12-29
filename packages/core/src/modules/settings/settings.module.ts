import { Module } from '@nestjs/common'
import { SettingsController } from './settings.controller'
import { SettingsService } from './settings.service'
import { SettingsRepository } from './settings.repository'
import { LivePixGateway } from '../payments/gateways/livepix.gateway'
import { StripeGateway } from '../payments/gateways/stripe.gateway'
import { CoraGateway } from '../payments/gateways/cora.gateway'
import { EfiGateway } from '../payments/gateways/efi.gateway'
import { EfiSettingsController } from './efi-settings.controller'

@Module({
  controllers: [SettingsController, EfiSettingsController],
  providers: [SettingsService, SettingsRepository, LivePixGateway, StripeGateway, CoraGateway, EfiGateway],
  exports: [SettingsService],
})
export class SettingsModule {}
