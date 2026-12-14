import {
  Controller, Post, Body, HttpCode, HttpStatus, UnauthorizedException,
  Inject, UseGuards, Req, Patch, BadRequestException, ServiceUnavailableException,
  ConflictException, HttpException, InternalServerErrorException, Logger
} from '@nestjs/common'
import { ApiTags, ApiOperation, ApiProperty, ApiBearerAuth } from '@nestjs/swagger'
import { JwtService } from '@nestjs/jwt'
import { ConfigService } from '@nestjs/config'
import { IsEmail, IsString, MinLength, Matches, IsOptional, MaxLength, IsBoolean, IsUUID } from 'class-validator'
import { compare, hash } from 'bcrypt'
import { DATABASE_CONNECTION } from '../../shared/database/database.module'
import type { Sql } from 'postgres'
import { AdminJwtGuard } from '../../shared/guards/admin-jwt.guard'
import { TwoFactorService, MENSAGEM_DO_MOTIVO, mascararEmail } from './two-factor.service'
import {
  cifrarSegredo, conferirCodigo, decifrarSegredo, enderecoOtpauth, hashRecuperacao,
  normalizarRecuperacao, novoSegredo, novosCodigosDeRecuperacao,
} from './totp'

class LoginDto {
  @ApiProperty({ example: 'admin@hub.local' })
  @IsEmail()
  email: string

  @ApiProperty({ example: 'hub@2025' })
  @IsString()
  @MinLength(6)
  password: string

  // Token de "confiar neste aparelho" guardado no navegador (dispensa o código).
  @IsOptional()
  @IsString()
  @MaxLength(128)
  deviceToken?: string
}

class LoginCodeDto {
  @IsUUID()
  challengeId: string

  @Matches(/^\d{6}$/, { message: 'Digite os 6 números do código.' })
  code: string

  @IsOptional()
  @IsBoolean()
  trustDevice?: boolean
}

class TotpLoginDto {
  @IsString()
  @MaxLength(2000)
  challengeId: string

  // 6 números do app ou um código de recuperação (xxxxx-xxxxx).
  @IsString()
  @MinLength(6)
  @MaxLength(20)
  code: string
}

class TotpSetupDto {
  @IsString()
  @MaxLength(4000)
  setupToken: string

  @Matches(/^\d{6}$/, { message: 'Digite os 6 números do aplicativo.' })
  code: string
}

class ResendCodeDto {
  @IsUUID()
  challengeId: string
}

class ChangePasswordDto {
  @ApiProperty({ example: 'SenhaAtual123' })
  @IsString()
  currentPassword: string

  @ApiProperty({ example: 'NovaSenhaForte@2026' })
  @IsString()
  @MinLength(8, { message: 'A nova senha deve ter no mínimo 8 caracteres' })
  @Matches(/((?=.*\d)|(?=.*\W+))(?![.\n])(?=.*[A-Z])(?=.*[a-z]).*$/, {
    message: 'A senha deve conter maiúsculas, minúsculas, números e caracteres especiais'
  })
  newPassword: string
}

import { ThrottlerGuard, Throttle } from '@nestjs/throttler'

@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
@UseGuards(ThrottlerGuard)
export class AuthController {
  private readonly logger = new Logger(AuthController.name)

  constructor(
    @Inject(DATABASE_CONNECTION) private readonly sql: Sql,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly twoFactor: TwoFactorService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 tentativas por minuto
  @ApiOperation({ summary: 'Login do painel administrativo' })
  async login(@Body() dto: LoginDto, @Req() req: any) {
    const [admin] = await this.sql`
      SELECT id, name, email, password_hash, role, is_active, must_change_password,
             (totp_activated_at IS NOT NULL AND totp_secret IS NOT NULL) AS com_autenticador
      FROM admins
      WHERE email = ${dto.email}
    `

    if (!admin || !admin.is_active) {
      throw new UnauthorizedException('Credenciais inválidas')
    }

    const valid = await compare(dto.password, admin.password_hash)
    if (!valid) {
      throw new UnauthorizedException('Credenciais inválidas')
    }

    // Sistema satélite (NoSigilo, SISLOTE) entra com senha + X-API-Key da
    // integração e recebe o token direto, como sempre: não tem celular.
    // Pessoa no painel: aplicativo autenticador em todo login, sem "confiar
    // neste aparelho" (o Hub controla todos os recebimentos).
    if (
      this.twoFactor.ativa() &&
      !(await this.twoFactor.chaveDeIntegracaoValida(req?.headers?.['x-api-key']))
    ) {
      if (admin.com_autenticador) {
        const challengeId = this.jwt.sign({ sub: admin.id, type: 'totp_login' }, { expiresIn: '5m' })
        return { requires2fa: true, method: 'totp', challengeId }
      }
      // Ainda sem autenticador: primeiro o código do e-mail (mesmo em aparelho
      // de confiança), depois cadastra o celular. A senha sozinha não basta
      // para cadastrar um celular na conta.
      const desafio = await this.twoFactor.criarDesafio(admin as any)
      if ('erro' in desafio) {
        throw new ServiceUnavailableException('Não foi possível enviar o código agora. Tente de novo em instantes.')
      }
      return {
        requires2fa: true,
        method: 'email',
        challengeId: desafio.id,
        emailMasked: mascararEmail(String(admin.email)),
        ...(desafio.previewCode ? { previewCode: desafio.previewCode } : {}),
      }
    }

    return this.concluirLogin(admin)
  }

  // Segundo passo do login: código certo libera o token.
  @Post('login/2fa')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Login do painel: confirma o código enviado por e-mail' })
  async loginCode(@Body() dto: LoginCodeDto, @Req() req: any) {
    // 400 e não 401: o painel trata 401 como sessão vencida e recarrega a página.
    const r = await this.twoFactor.conferir(dto.challengeId, dto.code)
    if (!r.ok) throw new BadRequestException(MENSAGEM_DO_MOTIVO[r.motivo])

    const [admin] = await this.sql`
      SELECT id, name, email, role, is_active, must_change_password, totp_activated_at
      FROM admins WHERE id = ${r.adminId}
    `
    if (!admin || !admin.is_active) throw new UnauthorizedException('Credenciais inválidas')

    // O código do e-mail confirmou que é a pessoa; agora cadastra o aplicativo
    // autenticador. Não entra sem isso nem vira aparelho de confiança.
    if (admin.totp_activated_at) throw new ConflictException('Volte e entre de novo com a senha.')
    return this.novaConfiguracaoTotp(admin)
  }

  // O segredo novo viaja dentro do próprio token de configuração (cifrado e
  // assinado), então nada fica gravado até o primeiro código do app bater.
  private novaConfiguracaoTotp(admin: any) {
    const segredo = novoSegredo()
    const setupToken = this.jwt.sign(
      { sub: admin.id, type: 'totp_setup', s: cifrarSegredo(segredo, this.config.getOrThrow('JWT_SECRET')) },
      { expiresIn: '15m' },
    )
    return { requiresTotpSetup: true, setupToken, secret: segredo, otpauthUrl: enderecoOtpauth(segredo, String(admin.email)) }
  }

  private lerDesafioTotp(token: string, type: 'totp_login' | 'totp_setup'): any {
    try {
      const d: any = this.jwt.verify(token, { secret: this.config.getOrThrow('JWT_SECRET') })
      return d?.type === type && typeof d.sub === 'string' ? d : null
    } catch {
      return null
    }
  }

  // Login do painel, segundo passo: código do app ou um código de recuperação.
  @Post('login/totp')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Login do painel: confirma o código do aplicativo autenticador' })
  async loginTotp(@Body() dto: TotpLoginDto, @Req() req: any) {
    // 400 e não 401: o painel trata 401 como sessão vencida e recarrega a página.
    const desafio = this.lerDesafioTotp(dto.challengeId, 'totp_login')
    if (!desafio) throw new BadRequestException('Passou do tempo. Volte e entre de novo com a senha.')
    const adminId = String(desafio.sub)
    if (this.twoFactor.totpTravado(adminId)) {
      throw new HttpException('Muitos códigos errados. Espere 15 minutos.', HttpStatus.TOO_MANY_REQUESTS)
    }
    const [admin] = await this.sql`
      SELECT id, name, email, role, is_active, must_change_password, totp_secret, totp_activated_at
      FROM admins WHERE id = ${adminId}
    `
    if (!admin || !admin.is_active || !admin.totp_secret || !admin.totp_activated_at) {
      throw new BadRequestException('Volte e entre de novo com a senha.')
    }
    const segredo = decifrarSegredo(String(admin.totp_secret), this.config.getOrThrow('JWT_SECRET'))
    if (!segredo) throw new InternalServerErrorException('Não foi possível conferir o código. Fale com o suporte técnico.')

    const codigo = dto.code.replace(/\s/g, '')
    let aceito = false
    let usouRecuperacao = false
    if (/^\d{6}$/.test(codigo)) {
      const passo = conferirCodigo(segredo, codigo)
      // O mesmo código (mesmo passo de 30 s) não vale duas vezes, nem em dois envios simultâneos.
      if (passo !== null) {
        const [ok] = await this.sql`
          UPDATE admins SET totp_last_step = ${passo} WHERE id = ${adminId} AND totp_last_step < ${passo} RETURNING id
        `
        aceito = !!ok
      }
    } else if (normalizarRecuperacao(codigo).length === 10) {
      const h = hashRecuperacao(codigo)
      const [ok] = await this.sql`
        UPDATE admins SET totp_recovery_hashes = array_remove(totp_recovery_hashes, ${h})
        WHERE id = ${adminId} AND ${h} = ANY(totp_recovery_hashes) RETURNING id
      `
      aceito = usouRecuperacao = !!ok
    }
    if (!aceito) {
      this.twoFactor.totpErrou(adminId)
      throw new BadRequestException('Código incorreto. Confira o aplicativo e tente de novo.')
    }
    this.twoFactor.totpAcertou(adminId)
    if (usouRecuperacao) this.logger.warn(`Login do painel com código de recuperação: admin ${adminId}`)
    this.twoFactor.avisarNovoAparelho(String(admin.email), String(req.headers?.['user-agent'] || ''), String(req.ip || ''))
    return this.concluirLogin(admin)
  }

  // Primeira configuração, no próprio login: confere o primeiro código do app,
  // liga o autenticador, revoga os aparelhos de confiança e devolve os códigos
  // de recuperação (mostrados uma única vez).
  @Post('login/totp-setup')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Login do painel: cadastra o aplicativo autenticador' })
  async loginTotpSetup(@Body() dto: TotpSetupDto, @Req() req: any) {
    const desafio = this.lerDesafioTotp(dto.setupToken, 'totp_setup')
    if (!desafio) throw new BadRequestException('Passou do tempo. Volte e entre de novo com a senha.')
    const adminId = String(desafio.sub)
    if (this.twoFactor.totpTravado(adminId)) {
      throw new HttpException('Muitos códigos errados. Espere 15 minutos.', HttpStatus.TOO_MANY_REQUESTS)
    }
    const jwtSecret = this.config.getOrThrow('JWT_SECRET')
    const segredo = decifrarSegredo(String(desafio.s || ''), jwtSecret)
    const [admin] = await this.sql`
      SELECT id, name, email, role, is_active, must_change_password, totp_activated_at FROM admins WHERE id = ${adminId}
    `
    if (!segredo || !admin || !admin.is_active) throw new BadRequestException('Volte e entre de novo com a senha.')
    if (admin.totp_activated_at) throw new ConflictException('O autenticador já está ativo. Volte e entre de novo.')

    const passo = conferirCodigo(segredo, dto.code)
    if (passo === null) {
      this.twoFactor.totpErrou(adminId)
      throw new BadRequestException('Código incorreto. Confira se o relógio do celular está certo e tente de novo.')
    }
    this.twoFactor.totpAcertou(adminId)

    const recuperacao = novosCodigosDeRecuperacao()
    // Só liga se ainda não estava ligado: duas abas configurando ao mesmo tempo não passam as duas.
    const [ligado] = await this.sql`
      UPDATE admins SET
        totp_secret = ${cifrarSegredo(segredo, jwtSecret)},
        totp_activated_at = NOW(),
        totp_last_step = ${passo},
        totp_recovery_hashes = ${this.sql.array(recuperacao.map(hashRecuperacao))},
        updated_at = NOW()
      WHERE id = ${adminId} AND totp_activated_at IS NULL
      RETURNING id
    `
    if (!ligado) throw new ConflictException('O autenticador já está ativo. Volte e entre de novo.')
    await this.twoFactor.revogarAparelhos(adminId)
    this.logger.log(`Aplicativo autenticador ativado: admin ${adminId}`)
    this.twoFactor.avisarNovoAparelho(String(admin.email), String(req.headers?.['user-agent'] || ''), String(req.ip || ''))
    return { ...(await this.concluirLogin(admin)), recoveryCodes: recuperacao }
  }

  // Reenviar o código (no máximo um por minuto).
  @Post('login/2fa/resend')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @ApiOperation({ summary: 'Login do painel: reenvia o código por e-mail' })
  async resendCode(@Body() dto: ResendCodeDto) {
    const antigo = await this.twoFactor.desafioParaReenvio(dto.challengeId)
    if (!antigo) throw new BadRequestException('Volte e entre de novo com a senha.')
    if (antigo.segundos < 60) throw new BadRequestException('Aguarde um minuto para pedir outro código.')
    const [admin] = await this.sql`SELECT id, name, email, is_active FROM admins WHERE id = ${antigo.adminId}`
    if (!admin || !admin.is_active) throw new BadRequestException('Volte e entre de novo com a senha.')
    const desafio = await this.twoFactor.criarDesafio(admin as any)
    if ('erro' in desafio) {
      throw new ServiceUnavailableException('Não foi possível enviar o código agora. Tente de novo em instantes.')
    }
    return { challengeId: desafio.id, ...(desafio.previewCode ? { previewCode: desafio.previewCode } : {}) }
  }

  private async concluirLogin(admin: any) {
    await this.sql`
      UPDATE admins SET last_login_at = NOW() WHERE id = ${admin.id}
    `

    const token = this.jwt.sign(
      {
        sub: admin.id,
        email: admin.email,
        role: admin.role,
        type: 'admin',
        mustChangePassword: admin.must_change_password
      },
      { expiresIn: this.config.get('JWT_EXPIRY', '8h') }
    )

    return {
      accessToken: token,
      admin: {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        mustChangePassword: admin.must_change_password
      },
    }
  }

  @Patch('change-password')
  @UseGuards(AdminJwtGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alterar senha obrigatória ou voluntária' })
  async changePassword(@Body() dto: ChangePasswordDto, @Req() req: any) {
    const adminId = req.admin.sub

    const [admin] = await this.sql`
      SELECT id, password_hash FROM admins WHERE id = ${adminId}
    `

    if (!admin) {
      throw new UnauthorizedException('Admin não encontrado')
    }

    const valid = await compare(dto.currentPassword, admin.password_hash)
    if (!valid) {
      throw new BadRequestException('Senha atual incorreta')
    }

    const newHash = await hash(dto.newPassword, 12)

    await this.sql`
      UPDATE admins 
      SET 
        password_hash = ${newHash},
        must_change_password = false,
        updated_at = NOW()
      WHERE id = ${adminId}
    `

    return { message: 'Senha alterada com sucesso' }
  }
}
