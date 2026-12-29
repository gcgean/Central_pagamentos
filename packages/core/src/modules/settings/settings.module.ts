import { Module } from '@nestjs/common'
import { SettingsController } from './settings.controller'
import { SettingsService } from './settings.service'
import { SettingsRepository } from './settings.repository'
import { LivePixGateway } from '../payments/gateways/livepix.gateway'
import { StripeGateway } from '../payments/gateways/stripe.gateway'
import { CoraGateway } from '../payments/gateways/cora.gateway'
import { EfiGateway } from '../payments/gateways/efi.gateway'
import { InterGateway } from '../payments/gateways/inter.gateway'
import { EfiSettingsController, InterSettingsController } from './pix-bank-settings.controller'

@Module({
  controllers: [SettingsController, EfiSettingsController, InterSettingsController],
  providers: [SettingsService, SettingsRepository, LivePixGateway, StripeGateway, CoraGateway, EfiGateway, InterGateway],
  exports: [SettingsService],
})
export class SettingsModule {}
