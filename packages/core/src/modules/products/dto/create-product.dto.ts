import { IsString, IsBoolean, IsOptional, IsEnum, IsIn, IsInt, Min, MinLength, MaxLength, Matches, ValidateNested } from 'class-validator'
import { Type } from 'class-transformer'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'

export enum ProductBillingType {
  RECURRING = 'recurring',
  ONE_TIME   = 'one_time',
  HYBRID     = 'hybrid',
}

export enum ProductStatus {
  ACTIVE   = 'active',
  INACTIVE = 'inactive',
  DRAFT    = 'draft',
}

export enum ProductGateway {
  ASAAS       = 'asaas',
  MERCADOPAGO = 'mercadopago',
  LIVEPIX     = 'livepix',
  STRIPE      = 'stripe',
}

/** Gateways aceitos só no PIX — não valem como padrão do produto nem para cartão/boleto. */
export const PIX_ONLY_GATEWAYS = ['cora', 'efi', 'inter'] as const

export class GatewayRoutingDto {
  @ApiPropertyOptional({
    enum: [...Object.values(ProductGateway), ...PIX_ONLY_GATEWAYS],
    description: 'Gateway usado quando o método escolhido no checkout for PIX. "cora", "efi" e "inter" só são aceitos aqui.',
  })
  @IsOptional()
  @IsIn([...Object.values(ProductGateway), ...PIX_ONLY_GATEWAYS])
  PIX?: ProductGateway | (typeof PIX_ONLY_GATEWAYS)[number]

  @ApiPropertyOptional({ enum: ProductGateway, description: 'Gateway usado quando o método escolhido no checkout for Cartão de Crédito.' })
  @IsOptional()
  @IsEnum(ProductGateway)
  CREDIT_CARD?: ProductGateway

  @ApiPropertyOptional({ enum: ProductGateway, description: 'Gateway usado quando o método escolhido no checkout for Boleto.' })
  @IsOptional()
  @IsEnum(ProductGateway)
  BOLETO?: ProductGateway
}

export class CreateProductDto {
  @ApiProperty({ example: 'CRM_PRO', description: 'Código único do produto (slug)' })
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  @Matches(/^[A-Z0-9_-]+$/, { message: 'Código deve conter apenas letras maiúsculas, números, underscores e hífens' })
  code: string

  @ApiProperty({ example: 'CRM Pro' })
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name: string

  @ApiPropertyOptional({ example: 'Sistema CRM para gestão de clientes' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string

  @ApiPropertyOptional({ enum: ProductBillingType, default: ProductBillingType.RECURRING })
  @IsOptional()
  @IsEnum(ProductBillingType)
  billingType?: ProductBillingType = ProductBillingType.RECURRING

  @ApiPropertyOptional({ enum: ProductStatus, default: ProductStatus.ACTIVE })
  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus

  @ApiPropertyOptional({ default: true, description: 'Atalho para status=active/inactive' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean

  @ApiPropertyOptional({
    example: 14,
    default: 0,
    description: 'Dias de trial gratuito concedidos automaticamente no primeiro acesso. 0 = sem trial.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  trialDays?: number

  @ApiPropertyOptional({
    enum: ProductGateway,
    description: 'Gateway de pagamento específico deste produto. Se omitido, usa o gateway ativo global.',
  })
  @IsOptional()
  @IsEnum(ProductGateway)
  gatewayName?: ProductGateway

  @ApiPropertyOptional({
    type: GatewayRoutingDto,
    description: 'Override de gateway por método de pagamento (PIX/CREDIT_CARD/BOLETO). Método sem override cai para gatewayName, depois para o gateway ativo global.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => GatewayRoutingDto)
  gatewayRouting?: GatewayRoutingDto
}
