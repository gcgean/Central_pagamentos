import { Module } from '@nestjs/common'
import { PaymentsController } from './payments.controller'
import { PaymentsService } from './payments.service'
import { CheckoutService } from './checkout.service'
import { PaymentsRepository } from './payments.repository'
import { AsaasGateway } from './gateways/asaas.gateway'
import { MercadoPagoGateway } from './gateways/mercadopago.gateway'
import { LivePixGateway } from './gateways/livepix.gateway'
import { StripeGateway } from './gateways/stripe.gateway'
import { CoraGateway } from './gateways/cora.gateway'
import { EfiGateway } from './gateways/efi.gateway'
import { InterGateway } from './gateways/inter.gateway'
import { LicensesModule } from '../licenses/licenses.module'
import { PlansModule } from '../plans/plans.module'
import { ProductsModule } from '../products/products.module'
import { CustomersModule } from '../customers/customers.module'
import { SettingsModule } from '../settings/settings.module'
import { InvoicesModule } from '../invoices/invoices.module'
import { PaymentsSyncScheduler } from './payments-sync.scheduler'

@Module({
  imports: [LicensesModule, PlansModule, ProductsModule, CustomersModule, SettingsModule, InvoicesModule],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    CheckoutService,
    PaymentsRepository,
    AsaasGateway,
    MercadoPagoGateway,
    LivePixGateway,
    StripeGateway,
    CoraGateway,
    EfiGateway,
    InterGateway,
    PaymentsSyncScheduler,
  ],
  exports: [PaymentsService, CheckoutService, MercadoPagoGateway, LivePixGateway, StripeGateway],
})
export class PaymentsModule {}
