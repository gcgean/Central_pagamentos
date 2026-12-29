'use client'
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useParams, useRouter } from 'next/navigation'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { api } from '@/lib/api'
import { formatCurrency, formatDate } from '@/lib/utils'
import { Card, CardHeader, CardBody } from '@/components/ui/Card'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Select } from '@/components/ui/Select'
import { Modal } from '@/components/ui/Modal'
import { Spinner } from '@/components/ui/Spinner'
import { EmptyState } from '@/components/ui/EmptyState'
import { ArrowLeft, Plus, Archive, Package, Pencil, Power } from 'lucide-react'

type GatewayId = 'asaas' | 'mercadopago' | 'livepix' | 'stripe'

interface Product {
  id: string
  code: string
  name: string
  description?: string
  trialDays?: number
  gatewayName?: GatewayId | null
  gatewayRouting?: { PIX?: GatewayId | 'cora' | 'efi' | 'inter'; CREDIT_CARD?: GatewayId; BOLETO?: GatewayId } | null
  isActive: boolean
  createdAt: string
}

interface Plan {
  id: string
  code: string
  name: string
  amount: number
  interval: string
  intervalUnit?: string
  intervalCount: number
  quantity?: number | null
  maxUsers?: number
  status?: string
  isArchived: boolean
  createdAt: string
}

const planSchema = z.object({
  code: z.string().min(2, 'Código obrigatório'),
  name: z.string().min(2, 'Nome obrigatório'),
  amount: z.string().refine((v) => !isNaN(parseFloat(v)) && parseFloat(v) > 0, 'Valor inválido'),
  interval: z.enum(['day', 'month', 'year']),
  intervalCount: z.coerce.number().int().min(1),
  quantity: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(0).optional(),
  ),
  maxUsers: z.coerce.number().int().min(1).optional(),
})

type PlanFormData = z.infer<typeof planSchema>

const gatewayOptionValues = ['', 'asaas', 'mercadopago', 'livepix', 'stripe'] as const
// Cora, Efí e Inter só fazem PIX: aparecem apenas nesse método.
const pixGatewayOptionValues = [...gatewayOptionValues, 'cora', 'efi', 'inter'] as const

const productSchema = z.object({
  trialDays: z.coerce.number().int().min(0, 'Dias de trial deve ser maior ou igual a 0'),
  gatewayName: z.enum(gatewayOptionValues).optional(),
  gatewayRoutingPix: z.enum(pixGatewayOptionValues).optional(),
  gatewayRoutingCard: z.enum(gatewayOptionValues).optional(),
  gatewayRoutingBoleto: z.enum(gatewayOptionValues).optional(),
})

const gatewayLabels: Record<string, string> = {
  asaas: 'Asaas',
  mercadopago: 'Mercado Pago',
  livepix: 'LivePix',
  stripe: 'Stripe',
  cora: 'Cora',
  efi: 'Efí',
  inter: 'Banco Inter',
}

type ProductFormData = z.infer<typeof productSchema>

function productFormValues(product?: Product | null): ProductFormData {
  return {
    trialDays: product?.trialDays ?? 0,
    gatewayName: product?.gatewayName ?? '',
    gatewayRoutingPix: product?.gatewayRouting?.PIX ?? '',
    gatewayRoutingCard: product?.gatewayRouting?.CREDIT_CARD ?? '',
    gatewayRoutingBoleto: product?.gatewayRouting?.BOLETO ?? '',
  }
}

const intervalLabels: Record<string, string> = {
  day: 'Diario',
  month: 'Mensal',
  year: 'Anual',
}

export default function ProductDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const queryClient = useQueryClient()
  const [showPlanModal, setShowPlanModal] = useState(false)
  const [showEditPlanModal, setShowEditPlanModal] = useState(false)
  const [showEditProductModal, setShowEditProductModal] = useState(false)
  const [editingPlan, setEditingPlan] = useState<Plan | null>(null)
  const [error, setError] = useState('')
  const [planError, setPlanError] = useState('')
  const [productError, setProductError] = useState('')

  const isArchived = (plan: Plan) => plan.isArchived || plan.status === 'archived'

  const { data: product, isLoading } = useQuery<Product>({
    queryKey: ['product', id],
    queryFn: async () => {
      const { data } = await api.get(`/products/${id}`)
      return data
    },
  })

  const { data: plans, isLoading: loadingPlans } = useQuery<Plan[]>({
    queryKey: ['plans', id],
    queryFn: async () => {
      const { data } = await api.get(`/products/${id}/plans`)
      return data
    },
  })

  const toggleActiveMutation = useMutation({
    mutationFn: () => api.put(`/products/${id}`, { isActive: !product?.isActive }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['product', id] }),
    onError: () => setError('Erro ao atualizar status'),
  })

  const archivePlanMutation = useMutation({
    mutationFn: (planId: string) => api.put(`/products/${id}/plans/${planId}/archive`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['plans', id] }),
  })

  const togglePlanStatusMutation = useMutation({
    mutationFn: ({ planId, activate }: { planId: string; activate: boolean }) =>
      api.put(`/products/${id}/plans/${planId}/${activate ? 'activate' : 'deactivate'}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['plans', id] }),
    onError: (err: unknown) => {
      const axiosErr = err as { response?: { data?: { message?: string } } }
      setError(axiosErr?.response?.data?.message ?? 'Erro ao atualizar status do plano')
    },
  })

  const { register, handleSubmit, reset, formState: { errors: planErrors } } = useForm<PlanFormData>({
    resolver: zodResolver(planSchema),
    defaultValues: { interval: 'month', intervalCount: 1 },
  })

  const {
    register: registerProduct,
    handleSubmit: handleSubmitProduct,
    reset: resetProduct,
    formState: { errors: productFormErrors },
  } = useForm<ProductFormData>({
    resolver: zodResolver(productSchema),
    defaultValues: productFormValues(product),
  })

  const createPlanMutation = useMutation({
    mutationFn: (data: PlanFormData) => {
      const { interval, ...rest } = data
      const payload = {
        ...rest,
        intervalUnit: interval,           // API espera intervalUnit
        amount: Math.round(parseFloat(data.amount) * 100),
        intervalCount: Number(data.intervalCount),
        quantity: data.quantity === undefined ? undefined : Number(data.quantity),
        maxUsers: data.maxUsers ? Number(data.maxUsers) : undefined,
      }
      return api.post(`/products/${id}/plans`, payload)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['plans', id] })
      setShowPlanModal(false)
      reset()
      setPlanError('')
    },
    onError: (err: unknown) => {
      const axiosErr = err as { response?: { data?: { message?: string } } }
      setPlanError(axiosErr?.response?.data?.message ?? 'Erro ao criar plano')
    },
  })

  const updatePlanMutation = useMutation({
    mutationFn: (data: PlanFormData) => {
      if (!editingPlan) throw new Error('Plano não selecionado')
      const { interval, ...rest } = data
      const payload = {
        ...rest,
        intervalUnit: interval,
        amount: Math.round(parseFloat(data.amount) * 100),
        intervalCount: Number(data.intervalCount),
        quantity: data.quantity === undefined ? undefined : Number(data.quantity),
        maxUsers: data.maxUsers ? Number(data.maxUsers) : undefined,
      }
      return api.put(`/products/${id}/plans/${editingPlan.id}`, payload)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['plans', id] })
      setShowEditPlanModal(false)
      setEditingPlan(null)
      reset({ interval: 'month', intervalCount: 1 })
      setPlanError('')
    },
    onError: (err: unknown) => {
      const axiosErr = err as { response?: { data?: { message?: string } } }
      setPlanError(axiosErr?.response?.data?.message ?? 'Erro ao atualizar plano')
    },
  })

  const updateProductMutation = useMutation({
    mutationFn: (data: ProductFormData) => {
      const gatewayRouting: Record<string, string> = {}
      if (data.gatewayRoutingPix) gatewayRouting.PIX = data.gatewayRoutingPix
      if (data.gatewayRoutingCard) gatewayRouting.CREDIT_CARD = data.gatewayRoutingCard
      if (data.gatewayRoutingBoleto) gatewayRouting.BOLETO = data.gatewayRoutingBoleto
      return api.put(`/products/${id}`, {
        trialDays: Number(data.trialDays),
        gatewayName: data.gatewayName || null,
        gatewayRouting,
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['product', id] })
      setShowEditProductModal(false)
      setProductError('')
    },
    onError: (err: unknown) => {
      const axiosErr = err as { response?: { data?: { message?: string } } }
      setProductError(axiosErr?.response?.data?.message ?? 'Erro ao atualizar produto')
    },
  })

  const openEditPlanModal = (plan: Plan) => {
    setEditingPlan(plan)
    setPlanError('')
    reset({
      code: plan.code,
      name: plan.name,
      amount: (plan.amount / 100).toFixed(2),
      interval: (plan.intervalUnit ?? plan.interval ?? 'month') as 'day' | 'month' | 'year',
      intervalCount: plan.intervalCount,
      quantity: plan.quantity ?? undefined,
      maxUsers: plan.maxUsers,
    })
    setShowEditPlanModal(true)
  }

  if (isLoading) return <Spinner />
  if (!product) return <div className="text-gray-500 text-sm">Produto não encontrado.</div>

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={() => router.back()}>
          <ArrowLeft size={16} /> Voltar
        </Button>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg">
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}

      {/* Product Card */}
      <Card>
        <CardBody className="flex items-start justify-between">
          <div className="flex-1">
            <div className="flex items-center gap-3 mb-2">
              <code className="text-xs bg-gray-100 text-gray-700 px-2 py-1 rounded font-mono">{product.code}</code>
              <Badge variant={product.isActive ? 'green' : 'gray'}>
                {product.isActive ? 'Ativo' : 'Inativo'}
              </Badge>
            </div>
            <h2 className="text-lg font-semibold text-gray-900">{product.name}</h2>
            {product.description && <p className="text-sm text-gray-500 mt-1">{product.description}</p>}
            <p className="text-sm text-gray-500 mt-1">Trial gratuito: {product.trialDays ?? 0} dia(s)</p>
            <p className="text-sm text-gray-500 mt-1">
              Gateway: {product.gatewayName ? gatewayLabels[product.gatewayName] ?? product.gatewayName : 'Padrão (Configurações)'}
            </p>
            {product.gatewayRouting && Object.keys(product.gatewayRouting).length > 0 && (
              <p className="text-xs text-gray-500 mt-0.5">
                Por método: {(['PIX', 'CREDIT_CARD', 'BOLETO'] as const)
                  .filter((m) => product.gatewayRouting?.[m])
                  .map((m) => `${m === 'CREDIT_CARD' ? 'Cartão' : m === 'BOLETO' ? 'Boleto' : 'PIX'} → ${gatewayLabels[product.gatewayRouting![m]!] ?? product.gatewayRouting![m]}`)
                  .join(' · ')}
              </p>
            )}
            <p className="text-xs text-gray-400 mt-2">Criado em {formatDate(product.createdAt)}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                resetProduct(productFormValues(product))
                setProductError('')
                setShowEditProductModal(true)
              }}
            >
              <Pencil size={14} /> Editar Produto
            </Button>
            <Button
              variant={product.isActive ? 'danger' : 'secondary'}
              size="sm"
              onClick={() => toggleActiveMutation.mutate()}
              loading={toggleActiveMutation.isPending}
            >
              {product.isActive ? 'Desativar' : 'Ativar'}
            </Button>
          </div>
        </CardBody>
      </Card>

      {/* Plans */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-semibold text-gray-900">Planos</h3>
          <Button size="sm" onClick={() => setShowPlanModal(true)}>
            <Plus size={14} /> Novo Plano
          </Button>
        </div>

        <Card>
          {loadingPlans ? (
            <Spinner />
          ) : !plans?.length ? (
            <EmptyState icon={Package} title="Nenhum plano" description="Crie o primeiro plano para este produto." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-100">
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">ID</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Código</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Nome</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Valor</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Periodicidade</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Quantidade</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Max. Usuários</th>
                    <th className="text-left px-6 py-3 text-xs font-medium text-gray-500 uppercase">Status</th>
                    <th className="px-6 py-3 text-xs font-medium text-gray-500 uppercase text-right sticky right-0 bg-white z-10">
                      Ações
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {plans.map((plan) => (
                    <tr key={plan.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-6 py-3 whitespace-nowrap">
                        <span className="text-xs font-mono text-gray-500 bg-gray-100 px-2 py-1 rounded" title={plan.id}>
                          {plan.id}
                        </span>
                      </td>
                      <td className="px-6 py-3">
                        <code className="text-xs bg-gray-100 text-gray-700 px-2 py-0.5 rounded font-mono">{plan.code}</code>
                      </td>
                      <td className="px-6 py-3 text-sm font-medium text-gray-900">{plan.name}</td>
                      <td className="px-6 py-3 text-sm text-gray-700 font-medium">{formatCurrency(plan.amount)}</td>
                      <td className="px-6 py-3 text-sm text-gray-600">
                        A cada {plan.intervalCount} {intervalLabels[plan.intervalUnit ?? plan.interval] ?? plan.intervalUnit ?? plan.interval}
                      </td>
                      <td className="px-6 py-3 text-sm text-gray-500">{plan.quantity ?? '—'}</td>
                      <td className="px-6 py-3 text-sm text-gray-500">{plan.maxUsers ?? '—'}</td>
                      <td className="px-6 py-3">
                        <Badge variant={isArchived(plan) ? 'gray' : 'green'}>
                          {isArchived(plan) ? 'Arquivado' : 'Ativo'}
                        </Badge>
                      </td>
                      <td className="px-6 py-3 text-right sticky right-0 bg-white">
                        <div className="flex items-center justify-end gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => openEditPlanModal(plan)}
                          >
                            <Pencil size={14} /> Editar
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              togglePlanStatusMutation.mutate({ planId: plan.id, activate: isArchived(plan) })
                            }
                            loading={togglePlanStatusMutation.isPending}
                          >
                            <Power size={14} /> {isArchived(plan) ? 'Ativar' : 'Desativar'}
                          </Button>
                          {!isArchived(plan) && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => archivePlanMutation.mutate(plan.id)}
                              loading={archivePlanMutation.isPending}
                            >
                              <Archive size={14} /> Arquivar
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {/* New Plan Modal */}
      <Modal open={showPlanModal} onClose={() => { setShowPlanModal(false); reset(); setPlanError('') }} title="Novo Plano">
        {planError && (
          <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
            <p className="text-sm text-red-700">{planError}</p>
          </div>
        )}
        <form onSubmit={handleSubmit((data) => createPlanMutation.mutate(data))} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Input
              id="plan-code"
              label="Código"
              placeholder="BASICO"
              error={planErrors.code?.message}
              {...register('code', {
                onChange: (e) => { e.target.value = e.target.value.toUpperCase() },
              })}
            />
            <Input
              id="plan-name"
              label="Nome"
              placeholder="Plano Básico"
              error={planErrors.name?.message}
              {...register('name')}
            />
          </div>
          <Input
            id="plan-amount"
            label="Valor (R$)"
            type="number"
            step="0.01"
            min="0.01"
            placeholder="99.90"
            error={planErrors.amount?.message}
            {...register('amount')}
          />
          <div className="grid grid-cols-2 gap-4">
            <Select
              id="plan-interval"
              label="Intervalo"
              options={[
                { value: 'month', label: 'Mensal' },
                { value: 'year', label: 'Anual' },
                { value: 'day', label: 'Diario' },
              ]}
              error={planErrors.interval?.message}
              {...register('interval')}
            />
            <Input
              id="plan-intervalCount"
              label="A cada (intervalo)"
              type="number"
              min="1"
              placeholder="1"
              error={planErrors.intervalCount?.message}
              {...register('intervalCount')}
            />
          </div>
          <Input
            id="plan-quantity"
            label="Quantidade (limite)"
            type="number"
            min="0"
            placeholder="30"
            error={planErrors.quantity?.message}
            {...register('quantity')}
          />
          <Input
            id="plan-maxUsers"
            label="Máx. de Usuários (opcional)"
            type="number"
            min="1"
            placeholder="10"
            {...register('maxUsers')}
          />
          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="outline" onClick={() => { setShowPlanModal(false); reset(); setPlanError('') }}>
              Cancelar
            </Button>
            <Button type="submit" loading={createPlanMutation.isPending}>
              Criar Plano
            </Button>
          </div>
        </form>
      </Modal>

      {/* Edit Plan Modal */}
      <Modal
        open={showEditPlanModal}
        onClose={() => { setShowEditPlanModal(false); setEditingPlan(null); reset({ interval: 'month', intervalCount: 1 }); setPlanError('') }}
        title="Editar Plano"
      >
        {planError && (
          <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
            <p className="text-sm text-red-700">{planError}</p>
          </div>
        )}
        <form onSubmit={handleSubmit((data) => updatePlanMutation.mutate(data))} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Input
              id="plan-edit-code"
              label="Código"
              placeholder="BASICO"
              error={planErrors.code?.message}
              {...register('code', {
                onChange: (e) => { e.target.value = e.target.value.toUpperCase() },
              })}
            />
            <Input
              id="plan-edit-name"
              label="Nome"
              placeholder="Plano Básico"
              error={planErrors.name?.message}
              {...register('name')}
            />
          </div>
          <Input
            id="plan-edit-amount"
            label="Valor (R$)"
            type="number"
            step="0.01"
            min="0.01"
            placeholder="99.90"
            error={planErrors.amount?.message}
            {...register('amount')}
          />
          <div className="grid grid-cols-2 gap-4">
            <Select
              id="plan-edit-interval"
              label="Intervalo"
              options={[
                { value: 'month', label: 'Mensal' },
                { value: 'year', label: 'Anual' },
                { value: 'day', label: 'Diario' },
              ]}
              error={planErrors.interval?.message}
              {...register('interval')}
            />
            <Input
              id="plan-edit-intervalCount"
              label="A cada (intervalo)"
              type="number"
              min="1"
              placeholder="1"
              error={planErrors.intervalCount?.message}
              {...register('intervalCount')}
            />
          </div>
          <Input
            id="plan-edit-quantity"
            label="Quantidade (limite)"
            type="number"
            min="0"
            placeholder="30"
            error={planErrors.quantity?.message}
            {...register('quantity')}
          />
          <Input
            id="plan-edit-maxUsers"
            label="Máx. de Usuários (opcional)"
            type="number"
            min="1"
            placeholder="10"
            {...register('maxUsers')}
          />
          <div className="flex gap-3 justify-end pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => { setShowEditPlanModal(false); setEditingPlan(null); reset({ interval: 'month', intervalCount: 1 }); setPlanError('') }}
            >
              Cancelar
            </Button>
            <Button type="submit" loading={updatePlanMutation.isPending}>
              Salvar Alterações
            </Button>
          </div>
        </form>
      </Modal>

      {/* Edit Product Modal */}
      <Modal
        open={showEditProductModal}
        onClose={() => {
          setShowEditProductModal(false)
          setProductError('')
          resetProduct(productFormValues(product))
        }}
        title="Editar Produto"
        size="sm"
      >
        {productError && (
          <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
            <p className="text-sm text-red-700">{productError}</p>
          </div>
        )}
        <form onSubmit={handleSubmitProduct((data) => updateProductMutation.mutate(data))} className="space-y-4">
          <Input id="product-code" label="Código" value={product.code} disabled />
          <Input id="product-name" label="Nome" value={product.name} disabled />
          <Input
            id="product-trialDays"
            label="Dias de trial"
            type="number"
            min="0"
            placeholder="15"
            error={productFormErrors.trialDays?.message}
            {...registerProduct('trialDays')}
          />
          <Select
            id="product-gatewayName"
            label="Gateway de Pagamento (padrão)"
            placeholder="Usar gateway padrão (Configurações)"
            options={[
              { value: 'asaas', label: 'Asaas' },
              { value: 'mercadopago', label: 'Mercado Pago' },
              { value: 'livepix', label: 'LivePix' },
              { value: 'stripe', label: 'Stripe' },
            ]}
            {...registerProduct('gatewayName')}
          />

          <div className="pt-2 border-t border-gray-100">
            <p className="text-sm font-medium text-gray-700">Personalizar por método de pagamento</p>
            <p className="text-xs text-gray-500 mb-3">
              Opcional. Quando definido, o método escolhido no checkout usa esse gateway específico — ignora o padrão acima.
            </p>
            <div className="space-y-3">
              <Select
                id="product-gatewayRoutingPix"
                label="PIX"
                placeholder="Usar gateway padrão"
                options={[
                  { value: 'asaas', label: 'Asaas' },
                  { value: 'mercadopago', label: 'Mercado Pago' },
                  { value: 'livepix', label: 'LivePix' },
                  { value: 'stripe', label: 'Stripe' },
                  { value: 'cora', label: 'Cora' },
                  { value: 'efi', label: 'Efí' },
                  { value: 'inter', label: 'Banco Inter' },
                ]}
                {...registerProduct('gatewayRoutingPix')}
              />
              <Select
                id="product-gatewayRoutingCard"
                label="Cartão de Crédito"
                placeholder="Usar gateway padrão"
                options={[
                  { value: 'asaas', label: 'Asaas' },
                  { value: 'mercadopago', label: 'Mercado Pago' },
                  { value: 'livepix', label: 'LivePix' },
                  { value: 'stripe', label: 'Stripe' },
                ]}
                {...registerProduct('gatewayRoutingCard')}
              />
              <Select
                id="product-gatewayRoutingBoleto"
                label="Boleto"
                placeholder="Usar gateway padrão"
                options={[
                  { value: 'asaas', label: 'Asaas' },
                  { value: 'mercadopago', label: 'Mercado Pago' },
                  { value: 'livepix', label: 'LivePix' },
                  { value: 'stripe', label: 'Stripe' },
                ]}
                {...registerProduct('gatewayRoutingBoleto')}
              />
            </div>
          </div>

          <div className="flex gap-3 justify-end pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setShowEditProductModal(false)
                setProductError('')
                resetProduct(productFormValues(product))
              }}
            >
              Cancelar
            </Button>
            <Button type="submit" loading={updateProductMutation.isPending}>
              Salvar Alterações
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
