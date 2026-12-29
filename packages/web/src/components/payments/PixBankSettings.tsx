'use client'
import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, KeyRound, Link2, QrCode, TestTube2, XCircle } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/Button'
import { Card, CardBody, CardHeader } from '@/components/ui/Card'
import { Input } from '@/components/ui/Input'
import { PixTest } from './PixTest'

type Environment = 'stage' | 'production'

export interface PixBankConfig {
  /** Só a Efí tem ambiente de teste. */
  environment?: Environment
  clientId: string
  /** Mascarado: serve só para saber se já existe um salvo. */
  clientSecret: string
  pixKey: string
  certificatePresent: boolean
  isConfigured: boolean
}

const BANKS = {
  efi: { name: 'Efí', color: 'text-orange-600', hasStage: true, refund: 'Devolução só pelo aplicativo ou site da Efí.' },
  inter: {
    name: 'Banco Inter', color: 'text-orange-500', hasStage: false,
    refund: 'Devolução só pelo aplicativo ou Internet Banking do Inter.',
  },
}

/** Só PIX, escolhido em cada produto. O certificado nunca passa pelo navegador. */
export function PixBankSettings({ bank, config }: { bank: keyof typeof BANKS; config?: PixBankConfig }) {
  const { name, color, hasStage, refund } = BANKS[bank]
  const queryClient = useQueryClient()
  const environment = hasStage ? config?.environment ?? 'stage' : 'production'
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [pixKey, setPixKey] = useState('')
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)

  useEffect(() => {
    setClientId(config?.clientId ?? '')
    setPixKey(config?.pixKey ?? '')
    setClientSecret('')
  }, [config?.environment, config?.clientId, config?.pixKey, config?.clientSecret])

  const changed = clientId.trim() !== (config?.clientId ?? '') || pixKey.trim() !== (config?.pixKey ?? '') || !!clientSecret.trim()
  const canConnect = !!config?.clientId && !!config.clientSecret && config.certificatePresent && !changed

  const onError = (err: any) => {
    setResult({ ok: false, message: err?.response?.data?.message ?? 'Não foi possível falar com o Hub. Tente de novo.' })
  }
  const updateConfig = (config: unknown) => queryClient.setQueryData(['settings-gateway'], config)

  const save = useMutation({
    mutationFn: async (data: Record<string, string>) => (await api.put('/settings/gateway', { [bank]: data })).data,
    onSuccess: (updated, data) => {
      updateConfig(updated)
      setResult('clientId' in data ? { ok: true, message: `${name}: dados salvos.` } : null)
    },
    onError,
  })
  const action = useMutation({
    mutationFn: async (path: 'test' | 'pix-key' | 'webhook') => (await api.post(`/settings/gateway/${bank}/${path}`)).data,
    onSuccess: (data) => {
      if (data.config) updateConfig(data.config)
      setResult(data)
    },
    onError,
  })
  const changeEnvironment = (value: Environment) => {
    const leavingLive = environment === 'production' && config?.isConfigured
    if (leavingLive && !window.confirm('Voltar para Teste? Os produtos que usam a Efí param de receber de verdade.')) return
    save.mutate({ environment: value })
  }
  const running = action.isPending ? action.variables : null

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <QrCode size={16} className={color} />
          <h3 className="text-sm font-semibold text-gray-900">{name} (só PIX)</h3>
          {config?.isConfigured && (
            <span className="ml-auto flex items-center gap-1 text-xs font-medium text-green-700">
              <CheckCircle2 size={12} /> Pronto para usar
            </span>
          )}
        </div>
      </CardHeader>
      <CardBody>
        <div className="space-y-4">
          <p className="text-sm text-gray-600">
            Para usar, escolha <strong>{name}</strong> no método PIX de cada produto. Não pede CPF de quem paga. {refund}
          </p>

          {hasStage && <fieldset disabled={save.isPending}>
            <legend className="text-sm font-medium text-gray-700 mb-1">Ambiente</legend>
            <div className="flex gap-4">
              {([['stage', 'Teste'], ['production', 'Produção']] as const).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm text-gray-700">
                  <input
                    type="radio"
                    name={`${bank}-environment`}
                    checked={environment === value}
                    onChange={() => changeEnvironment(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
            <p className="text-xs text-gray-500 mt-1">Cada ambiente guarda os próprios dados. A troca vale na hora.</p>
          </fieldset>}

          <Input id={`${bank}-client-id`} label="Client ID" autoComplete="off"
            value={clientId} onChange={(e) => setClientId(e.target.value)} />
          <Input id={`${bank}-client-secret`} label="Client Secret" type="password" autoComplete="new-password"
            placeholder={config?.clientSecret ? 'Já salvo. Preencha só para trocar.' : ''}
            value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />

          <div>
            <Input id={`${bank}-pix-key`} label="Chave Pix que recebe" autoComplete="off"
              value={pixKey} onChange={(e) => setPixKey(e.target.value)} />
            {bank === 'efi' && !pixKey && canConnect && (
              <Button type="button" variant="outline" size="sm" className="mt-2"
                onClick={() => action.mutate('pix-key')} loading={running === 'pix-key'}>
                <KeyRound size={14} /> Usar chave aleatória
              </Button>
            )}
          </div>

          <div className={`flex items-center gap-2 text-sm ${config?.certificatePresent ? 'text-green-700' : 'text-amber-700'}`}>
            {config?.certificatePresent ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
            {config?.certificatePresent ? 'Certificado encontrado no servidor' : 'Certificado ainda não está no servidor'}
          </div>

          {result && (
            <div
              role="status"
              className={`flex items-center gap-2 p-3 rounded-lg border text-sm ${
                result.ok ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-800'
              }`}
            >
              {result.ok ? <CheckCircle2 size={14} className="flex-shrink-0" /> : <XCircle size={14} className="flex-shrink-0" />}
              <p>{result.message}</p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-100">
            <Button type="button" variant="outline" size="sm" onClick={() => action.mutate('test')}
              loading={running === 'test'} disabled={!canConnect}>
              <TestTube2 size={14} /> Testar conexão
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => action.mutate('webhook')}
              loading={running === 'webhook'} disabled={!config?.isConfigured || changed}>
              <Link2 size={14} /> Registrar aviso de pagamento
            </Button>
            <Button type="button" size="sm" className="ml-auto" loading={save.isPending} disabled={!changed}
              onClick={() => save.mutate({ ...(hasStage && { environment }), clientId, clientSecret, pixKey })}>
              Salvar
            </Button>
          </div>

          {config?.isConfigured && !changed && <PixTest key={environment} gateway={bank} environment={environment} />}
        </div>
      </CardBody>
    </Card>
  )
}
