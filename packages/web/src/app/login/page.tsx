'use client'
import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useAuth, type LoginChallenge, type LoginData, type TotpSetup } from '@/contexts/AuthContext'
import { api } from '@/lib/api'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { BarChart3, Eye, EyeOff, ShieldCheck, Smartphone, KeyRound } from 'lucide-react'

const schema = z.object({
  email: z.string().email('E-mail inválido'),
  password: z.string().min(6, 'Mínimo 6 caracteres'),
})

type FormData = z.infer<typeof schema>

export default function LoginPage() {
  const { login, confirmLoginCode, confirmTotp, setupTotp, completeLogin } = useAuth()
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  // Segundo passo depois da senha: os 6 números do aplicativo autenticador.
  // Quem ainda não cadastrou o app confirma o código do e-mail e cadastra (QR code).
  const [desafio, setDesafio] = useState<LoginChallenge | null>(null)
  const [configTotp, setConfigTotp] = useState<TotpSetup | null>(null)
  const [qrTotp, setQrTotp] = useState('')
  const [recuperacao, setRecuperacao] = useState<{ codes: string[]; login: LoginData } | null>(null)
  const [usarRecuperacao, setUsarRecuperacao] = useState(false)
  const [codigo, setCodigo] = useState('')
  const [conferindo, setConferindo] = useState(false)
  const [aviso, setAviso] = useState('')

  useEffect(() => {
    if (!configTotp) { setQrTotp(''); return }
    QRCode.toDataURL(configTotp.otpauthUrl, { margin: 1, width: 220 }).then(setQrTotp).catch(() => setQrTotp(''))
  }, [configTotp])

  const voltar = () => {
    setDesafio(null); setConfigTotp(null); setRecuperacao(null)
    setUsarRecuperacao(false); setCodigo(''); setError(''); setAviso('')
  }

  const mensagemDoErro = (err: unknown, padrao: string) => {
    const axiosErr = err as { response?: { data?: { message?: string } } }
    return axiosErr?.response?.data?.message ?? padrao
  }

  const codigoPronto = usarRecuperacao ? codigo.replace(/[^0-9a-f]/gi, '').length === 10 : codigo.length === 6

  const confirmarCodigo = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!codigoPronto) return
    setError('')
    setAviso('')
    setConferindo(true)
    try {
      if (configTotp) {
        const r = await setupTotp(configTotp.setupToken, codigo)
        setRecuperacao({ codes: r.recoveryCodes, login: { accessToken: r.accessToken, admin: r.admin } })
        setConfigTotp(null)
      } else if (desafio?.method === 'totp') {
        await confirmTotp(desafio.challengeId, codigo)
      } else if (desafio) {
        const setup = await confirmLoginCode(desafio.challengeId, codigo)
        if (setup) setConfigTotp(setup)
      }
      setCodigo('')
    } catch (err) {
      setError(mensagemDoErro(err, 'Não foi possível conferir o código.'))
      setCodigo('')
    } finally {
      setConferindo(false)
    }
  }

  const reenviar = async () => {
    if (!desafio) return
    setError('')
    setAviso('')
    try {
      const { data } = await api.post('/auth/login/2fa/resend', { challengeId: desafio.challengeId })
      setDesafio({ ...desafio, challengeId: data.challengeId, previewCode: data.previewCode })
      setAviso('Enviamos um código novo.')
    } catch (err) {
      setError(mensagemDoErro(err, 'Não foi possível reenviar o código.'))
    }
  }

  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<FormData>({
    resolver: zodResolver(schema),
  })

  const onSubmit = async (data: FormData) => {
    setError('')
    try {
      const pendente = await login(data.email, data.password)
      if (pendente) {
        setDesafio(pendente)
        setConfigTotp(null)
        setRecuperacao(null)
        setUsarRecuperacao(false)
        setCodigo('')
        setAviso('')
      }
    } catch (err: unknown) {
      setError(mensagemDoErro(err, 'Credenciais inválidas. Tente novamente.'))
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-gray-800 to-blue-900 flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="bg-white rounded-2xl shadow-2xl p-8">
          {/* Logo */}
          <div className="flex items-center gap-3 mb-8">
            <div className="w-10 h-10 bg-blue-600 rounded-xl flex items-center justify-center">
              <BarChart3 size={20} className="text-white" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-gray-900">Hub Billing</h1>
              <p className="text-xs text-gray-500">Painel Administrativo</p>
            </div>
          </div>

          <div className="mb-6">
            {recuperacao ? (
              <>
                <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
                  <KeyRound size={22} className="text-blue-600" /> Códigos de recuperação
                </h2>
                <p className="text-sm text-gray-500 mt-1">
                  Autenticador ativado. Guarde estes códigos fora do celular (papel ou gerenciador de senhas).
                  Se perder o celular, cada um entra no lugar do código do aplicativo uma única vez.
                  Eles não serão mostrados de novo.
                </p>
              </>
            ) : configTotp ? (
              <>
                <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
                  <Smartphone size={22} className="text-blue-600" /> Aplicativo autenticador
                </h2>
                <p className="text-sm text-gray-500 mt-1">
                  O painel agora entra com a senha e com o código de um aplicativo autenticador
                  (Google Authenticator, Microsoft Authenticator, Authy ou 1Password).
                  Abra o aplicativo, toque em adicionar e leia o QR code. Depois digite os 6 números que aparecerem.
                </p>
              </>
            ) : desafio?.method === 'totp' ? (
              <>
                <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
                  <ShieldCheck size={22} className="text-blue-600" /> Verificação
                </h2>
                <p className="text-sm text-gray-500 mt-1">
                  {usarRecuperacao
                    ? 'Digite um dos códigos de recuperação que você guardou. Cada um vale uma vez.'
                    : 'Abra o aplicativo autenticador e digite os 6 números do Hub Billing.'}
                </p>
              </>
            ) : desafio ? (
              <>
                <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
                  <ShieldCheck size={22} className="text-blue-600" /> Verificação
                </h2>
                <p className="text-sm text-gray-500 mt-1">
                  Enviamos um código de 6 números para <strong>{desafio.emailMasked}</strong>. Ele vale por 10 minutos.
                  Em seguida você vai cadastrar o aplicativo autenticador.
                </p>
              </>
            ) : (
              <>
                <h2 className="text-2xl font-bold text-gray-900">Entrar</h2>
                <p className="text-sm text-gray-500 mt-1">Faça login para acessar o painel</p>
              </>
            )}
          </div>

          {error && (
            <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
              <p className="text-sm text-red-700">{error}</p>
            </div>
          )}

          {aviso && desafio && !configTotp && !recuperacao && (
            <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-lg">
              <p className="text-sm text-green-700">{aviso}</p>
            </div>
          )}

          {recuperacao ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2 rounded-lg border border-gray-200 bg-gray-50 p-4 font-mono text-base text-gray-900">
                {recuperacao.codes.map((c) => <span key={c} className="text-center">{c}</span>)}
              </div>
              <Button
                type="button"
                variant="secondary"
                className="w-full justify-center"
                onClick={() => { navigator.clipboard?.writeText(recuperacao.codes.join('\n')).then(() => setAviso('Códigos copiados.')).catch(() => {}) }}
              >
                Copiar códigos
              </Button>
              {aviso && <p className="text-center text-sm text-green-700">{aviso}</p>}
              <Button type="button" className="w-full justify-center py-2.5" size="lg" onClick={() => completeLogin(recuperacao.login)}>
                Já guardei, entrar no painel
              </Button>
            </div>
          ) : desafio || configTotp ? (
            <form onSubmit={confirmarCodigo} className="space-y-4">
              {configTotp && (
                <div className="flex flex-col items-center gap-2">
                  {qrTotp
                    ? <img src={qrTotp} alt="QR code para o aplicativo autenticador" className="h-[220px] w-[220px] rounded-lg border border-gray-200 bg-white p-2" />
                    : <div className="h-[220px] w-[220px] rounded-lg bg-gray-100" />}
                  <p className="text-xs text-gray-500">Não consegue ler? Digite esta chave no aplicativo:</p>
                  <code className="select-all break-all rounded bg-gray-100 px-2 py-1 text-center text-xs text-gray-800">{configTotp.secret}</code>
                </div>
              )}
              <div className="space-y-1">
                <label htmlFor="codigo" className="block text-sm font-medium text-gray-700">
                  {usarRecuperacao ? 'Código de recuperação' : configTotp || desafio?.method === 'totp' ? 'Código do aplicativo' : 'Código do e-mail'}
                </label>
                <input
                  id="codigo"
                  key={configTotp ? 'setup' : usarRecuperacao ? 'rec' : desafio?.method}
                  inputMode={usarRecuperacao ? 'text' : 'numeric'}
                  autoComplete="one-time-code"
                  autoFocus
                  maxLength={usarRecuperacao ? 11 : 6}
                  placeholder={usarRecuperacao ? 'xxxxx-xxxxx' : '000000'}
                  value={codigo}
                  onChange={(e) => setCodigo(usarRecuperacao
                    ? e.target.value.toLowerCase().replace(/[^0-9a-f-]/g, '').slice(0, 11)
                    : e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="block w-full rounded-md border border-gray-300 px-3 py-2 text-center text-2xl tracking-[0.5em] font-semibold shadow-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                {desafio?.previewCode && !configTotp && desafio.method === 'email' && (
                  <p className="text-xs text-amber-600">Ambiente de teste, sem e-mail: código {desafio.previewCode}</p>
                )}
              </div>

              <Button type="submit" loading={conferindo} disabled={!codigoPronto} className="w-full justify-center py-2.5" size="lg">
                {conferindo ? 'Conferindo...' : configTotp ? 'Ativar e entrar' : 'Confirmar'}
              </Button>

              <div className="flex justify-between text-sm">
                <button type="button" onClick={voltar} className="text-gray-500 hover:text-gray-700">
                  Voltar
                </button>
                {desafio?.method === 'email' && !configTotp && (
                  <button type="button" onClick={reenviar} className="text-blue-600 hover:text-blue-700">
                    Reenviar código
                  </button>
                )}
                {desafio?.method === 'totp' && (
                  <button
                    type="button"
                    onClick={() => { setUsarRecuperacao(!usarRecuperacao); setCodigo(''); setError('') }}
                    className="text-blue-600 hover:text-blue-700"
                  >
                    {usarRecuperacao ? 'Usar o aplicativo' : 'Perdi o celular'}
                  </button>
                )}
              </div>
            </form>
          ) : (
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
            <Input
              id="email"
              label="E-mail"
              type="email"
              placeholder="seu@email.com"
              autoComplete="email"
              error={errors.email?.message}
              {...register('email')}
            />

            <div className="space-y-1">
              <label htmlFor="password" className="block text-sm font-medium text-gray-700">
                Senha
              </label>
              <div className="relative">
                <input
                  id="password"
                  type={showPassword ? 'text' : 'password'}
                  placeholder="••••••••"
                  autoComplete="current-password"
                  className={`block w-full rounded-md border px-3 py-2 text-sm placeholder-gray-400 shadow-sm pr-10 focus:outline-none focus:ring-1 ${
                    errors.password
                      ? 'border-red-400 focus:border-red-500 focus:ring-red-500'
                      : 'border-gray-300 focus:border-blue-500 focus:ring-blue-500'
                  }`}
                  {...register('password')}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {errors.password && <p className="text-xs text-red-600">{errors.password.message}</p>}
            </div>

            <Button
              type="submit"
              loading={isSubmitting}
              className="w-full justify-center py-2.5"
              size="lg"
            >
              {isSubmitting ? 'Entrando...' : 'Entrar'}
            </Button>
          </form>
          )}
        </div>

        <p className="text-center text-xs text-gray-500 mt-6">
          Hub Billing Admin Panel &copy; {new Date().getFullYear()}
        </p>
      </div>
    </div>
  )
}
