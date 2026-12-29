'use client'
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Check, CheckCircle2, Copy, QrCode } from 'lucide-react'
import { api } from '@/lib/api'
import { formatCurrency, pixQrSrc } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'

interface TestPix {
  id: string
  amount: number
  pixCode: string
  pixQrCode: string | null
  paid: boolean
}

const messageOf = (err: any) => err?.response?.data?.message ?? 'Não foi possível falar com o Hub. Tente de novo.'

const GATEWAYS = {
  cora: { name: 'Cora', amount: 500, asksPayer: true },
  efi:  { name: 'Efí',  amount: 100, asksPayer: false },
  inter: { name: 'Inter', amount: 100, asksPayer: false },
}

/** Pix de teste direto no banco: não cria pedido, cobrança nem licença no Hub. */
export function PixTest({ gateway, environment }: { gateway: keyof typeof GATEWAYS; environment: 'stage' | 'production' }) {
  const isStage = environment === 'stage'
  const { name, amount, asksPayer } = GATEWAYS[gateway]
  const baseUrl = `/settings/gateway/${gateway}/test-pix`
  const [payerName, setPayerName] = useState('')
  const [payerDocument, setPayerDocument] = useState('')
  const [pix, setPix] = useState<TestPix | null>(null)
  const [copied, setCopied] = useState(false)

  const status = useQuery<{ paid: boolean }>({
    queryKey: ['test-pix', gateway, pix?.id],
    queryFn: async () => (await api.get(`${baseUrl}/${pix!.id}`)).data,
    enabled: !!pix && !pix.paid,
    refetchInterval: (query) => (query.state.data?.paid ? false : 5000),
    retry: false,
  })
  const create = useMutation({
    mutationFn: async () =>
      (await api.post(baseUrl, asksPayer ? { payerName: payerName.trim(), payerDocument } : {})).data as TestPix,
    onSuccess: (data) => { simulate.reset(); setPix(data) },
  })
  const simulate = useMutation({
    mutationFn: async () => (await api.post(`${baseUrl}/${pix!.id}/pay`)).data,
    onSuccess: () => status.refetch(),
  })

  const paid = !!pix && (pix.paid || !!status.data?.paid)
  const error = create.error ?? simulate.error ?? (paid ? null : status.error)

  const copy = () => {
    navigator.clipboard.writeText(pix!.pixCode).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  return (
    <div className="space-y-3 pt-4 border-t border-gray-100">
      <div>
        <h4 className="text-sm font-semibold text-gray-900">Testar um Pix de {formatCurrency(amount)}</h4>
        <p className="text-sm text-gray-600">
          {isStage
            ? 'Ambiente de teste: nenhum dinheiro de verdade. Não cria pedido no Hub.'
            : `Ambiente de produção: é um Pix de verdade, que cai na sua conta ${name}. Não cria pedido no Hub.`}
        </p>
      </div>

      {!pix && (
        <>
          {asksPayer && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input id={`${gateway}-test-name`} label="Nome de quem paga" value={payerName} onChange={(e) => setPayerName(e.target.value)} />
              <Input id={`${gateway}-test-document`} label="CPF ou CNPJ" inputMode="numeric" autoComplete="off"
                value={payerDocument} onChange={(e) => setPayerDocument(e.target.value)} />
            </div>
          )}
          <Button type="button" size="sm" loading={create.isPending} onClick={() => create.mutate()}
            disabled={asksPayer && (!payerName.trim() || !payerDocument.trim())}>
            <QrCode size={14} /> Gerar Pix de teste
          </Button>
        </>
      )}

      {pix && !paid && (
        <div className="space-y-3">
          {pix.pixQrCode && (
            <img src={pixQrSrc(pix.pixQrCode)} alt="QR Code do Pix de teste"
              className="w-48 h-48 border border-gray-200 rounded-lg" />
          )}
          <p className="text-xs text-gray-700 break-all font-mono bg-gray-50 rounded-lg p-3">{pix.pixCode}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copy}>
              {copied ? <><Check size={14} /> Copiado!</> : <><Copy size={14} /> Copiar código Pix</>}
            </Button>
            {isStage && gateway === 'cora' && (
              <Button type="button" size="sm" loading={simulate.isPending} onClick={() => simulate.mutate()}>
                Simular pagamento
              </Button>
            )}
            <span className="text-sm text-gray-500">Aguardando pagamento…</span>
          </div>
        </div>
      )}

      {paid && (
        <div role="status" className="flex items-center gap-2 p-3 rounded-lg border bg-green-50 border-green-200 text-sm text-green-800">
          <CheckCircle2 size={14} className="flex-shrink-0" />
          <p>Pix de {formatCurrency(pix!.amount)} pago e confirmado ({name}).</p>
        </div>
      )}

      {error && <p role="alert" className="text-sm text-red-700">{messageOf(error)}</p>}

      {pix && (
        <Button type="button" variant="ghost" size="sm" onClick={() => { setPix(null); create.reset(); simulate.reset() }}>
          Fazer outro teste
        </Button>
      )}
    </div>
  )
}
