import { Controller, Get, UseGuards, Query, BadRequestException, NotFoundException } from '@nestjs/common'
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger'
import { AdminJwtGuard } from '../../shared/guards/admin-jwt.guard'
import { AuditService } from './audit.service'
import { Inject } from '@nestjs/common'
import { DATABASE_CONNECTION } from '../../shared/database/database.module'
import type { Sql } from 'postgres'
import Stripe from 'stripe'
import { SettingsService } from '../settings/settings.service'

type MetodoPagamento = 'pix' | 'credit_card' | 'boleto'
type PagamentoPorMetodo = { metodo: MetodoPagamento; pagoEm: Date; valorCents: number; cliente: string; renovacao: boolean }

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminJwtGuard)
@Controller({ path: 'admin', version: '1' })
export class AdminController {

  // Faturas pagas da Stripe por produto: a lista inteira é lida da API, então
  // guarda por 10 min para o painel não bater na Stripe a cada abertura.
  private cacheCartao = new Map<string, { em: number; itens: PagamentoPorMetodo[] }>()

  constructor(
    private readonly audit: AuditService,
    @Inject(DATABASE_CONNECTION) private readonly sql: Sql,
    private readonly settings: SettingsService,
  ) {}

  // Pagamentos confirmados por forma de pagamento (Pix, cartão, boleto).
  //
  // Pix, boleto e cartão avulso ficam em `charges`. O cartão RECORRENTE (Stripe
  // Subscriptions) não passa por `charges`: a Stripe cobra sozinha e só avisa
  // com invoice.paid — e parte desses avisos foi descartada até 29/09/2026
  // (bug de idempotência). Por isso o cartão recorrente vem direto da Stripe.
  @Get('payment-methods')
  @ApiOperation({ summary: 'Pagamentos confirmados por forma de pagamento (quantidade, valor, clientes, mês a mês)' })
  async getPaymentMethods(@Query('productId') productId?: string, @Query('since') since?: string) {
    if (!productId) throw new BadRequestException('productId é obrigatório')
    const [product] = await this.sql`SELECT id, code, name FROM products WHERE id = ${productId}`
    if (!product) throw new NotFoundException('Produto não encontrado')
    const desde = since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? new Date(`${since}T00:00:00Z`) : null

    const hub = await this.sql`
      SELECT ch.payment_method::text AS metodo, ch.amount::int AS valor, ch.paid_at, ch.customer_id::text AS cliente,
             i.subscription_id IS NOT NULL AS de_assinatura
      FROM charges ch
      JOIN invoices i ON i.id = ch.invoice_id
      LEFT JOIN orders o ON o.id = i.order_id
      LEFT JOIN subscriptions s ON s.id = i.subscription_id
      WHERE ch.status = 'paid' AND ch.paid_at IS NOT NULL
        AND COALESCE(o.product_id, s.product_id) = ${productId}
    `
    // "Renovação" no Pix/boleto = cliente que já tinha pago antes pelo mesmo método ou outro.
    const itens: PagamentoPorMetodo[] = hub.map((r: any) => ({
      metodo: r.metodo as MetodoPagamento,
      pagoEm: new Date(r.paid_at),
      valorCents: Number(r.valor || 0),
      cliente: String(r.cliente),
      renovacao: false,
    }))

    let cartaoErro: string | null = null
    try {
      itens.push(...(await this.faturasCartao(String(product.name))))
    } catch (err: any) {
      cartaoErro = err?.message ?? 'Falha ao ler a Stripe'
    }

    // Primeira vez de cada cliente vs. pagamentos seguintes.
    itens.sort((a, b) => a.pagoEm.getTime() - b.pagoEm.getTime())
    const jaPagou = new Set<string>()
    for (const it of itens) {
      if (it.metodo !== 'credit_card') it.renovacao = jaPagou.has(it.cliente)
      jaPagou.add(it.cliente)
    }

    const noPeriodo = desde ? itens.filter((i) => i.pagoEm >= desde) : itens
    const metodos: MetodoPagamento[] = ['pix', 'credit_card', 'boleto']
    const resumo = metodos.map((metodo) => {
      const doMetodo = noPeriodo.filter((i) => i.metodo === metodo)
      return {
        metodo,
        pagamentos: doMetodo.length,
        valorCents: doMetodo.reduce((s, i) => s + i.valorCents, 0),
        clientes: new Set(doMetodo.map((i) => i.cliente)).size,
        renovacoes: doMetodo.filter((i) => i.renovacao).length,
        primeiroPagamentoEm: doMetodo[0]?.pagoEm.toISOString() ?? null,
      }
    })

    const porMes = new Map<string, Record<MetodoPagamento, { pagamentos: number; valorCents: number }>>()
    for (const i of noPeriodo) {
      const mes = i.pagoEm.toISOString().slice(0, 7)
      if (!porMes.has(mes)) {
        porMes.set(mes, { pix: { pagamentos: 0, valorCents: 0 }, credit_card: { pagamentos: 0, valorCents: 0 }, boleto: { pagamentos: 0, valorCents: 0 } })
      }
      const m = porMes.get(mes)![i.metodo]
      m.pagamentos++
      m.valorCents += i.valorCents
    }

    // Cobranças que não viraram pagamento (Pix/boleto vencidos, cartão recusado).
    const naoPagas = await this.sql`
      SELECT ch.payment_method::text AS metodo, ch.status::text AS status, COUNT(*)::int AS qtd
      FROM charges ch
      JOIN invoices i ON i.id = ch.invoice_id
      LEFT JOIN orders o ON o.id = i.order_id
      LEFT JOIN subscriptions s ON s.id = i.subscription_id
      WHERE ch.status IN ('failed', 'pending') AND COALESCE(o.product_id, s.product_id) = ${productId}
        ${desde ? this.sql`AND ch.created_at >= ${desde}` : this.sql``}
      GROUP BY 1, 2
    `

    return {
      product: { id: product.id, code: product.code, name: product.name },
      desde: desde?.toISOString() ?? null,
      geradoEm: new Date().toISOString(),
      metodos: resumo,
      mensal: [...porMes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, m]) => ({ month, ...m })),
      naoPagas: naoPagas.map((r: any) => ({ metodo: r.metodo, status: r.status, qtd: Number(r.qtd) })),
      cartaoErro,
    }
  }

  // Lista de pagamentos confirmados do produto, um por linha, com quem pagou
  // (id do cliente no Hub e e-mail). Só leitura: o satélite cruza com os dados
  // dele (ex.: o NoSigilo soma a receita por estado do usuário). Cartão
  // recorrente vem da Stripe e só tem o e-mail.
  @Get('payments-ledger')
  @ApiOperation({ summary: 'Pagamentos confirmados do produto, um por linha, com cliente e e-mail' })
  async getPaymentsLedger(@Query('productId') productId?: string) {
    if (!productId) throw new BadRequestException('productId é obrigatório')
    const [product] = await this.sql`SELECT id, name FROM products WHERE id = ${productId}`
    if (!product) throw new NotFoundException('Produto não encontrado')
    const hub = await this.sql`
      SELECT ch.payment_method::text AS metodo, ch.amount::int AS valor, ch.paid_at,
             ch.customer_id::text AS cliente, c.email
      FROM charges ch
      JOIN invoices i ON i.id = ch.invoice_id
      LEFT JOIN orders o ON o.id = i.order_id
      LEFT JOIN subscriptions s ON s.id = i.subscription_id
      LEFT JOIN customers c ON c.id = ch.customer_id
      WHERE ch.status = 'paid' AND ch.paid_at IS NOT NULL
        AND COALESCE(o.product_id, s.product_id) = ${productId}
    `
    const itens = hub.map((r: any) => ({
      metodo: String(r.metodo),
      customerId: r.cliente ? String(r.cliente) : null,
      email: r.email ? String(r.email).toLowerCase() : null,
      valorCents: Number(r.valor || 0),
      pagoEm: new Date(r.paid_at).toISOString(),
    }))
    let cartaoErro: string | null = null
    try {
      for (const f of await this.faturasCartao(String(product.name))) {
        itens.push({
          metodo: 'credit_card',
          customerId: null,
          email: f.cliente.includes('@') ? f.cliente.toLowerCase() : null,
          valorCents: f.valorCents,
          pagoEm: f.pagoEm.toISOString(),
        })
      }
    } catch (err: any) {
      cartaoErro = err?.message ?? 'Falha ao ler a Stripe'
    }
    itens.sort((a, b) => a.pagoEm.localeCompare(b.pagoEm))
    return { product: { id: product.id, name: product.name }, geradoEm: new Date().toISOString(), itens, cartaoErro }
  }

  private async faturasCartao(nomeProduto: string): Promise<PagamentoPorMetodo[]> {
    const cache = this.cacheCartao.get(nomeProduto)
    if (cache && Date.now() - cache.em < 10 * 60 * 1000) return cache.itens.map((i) => ({ ...i }))
    const cfg = await this.settings.getGatewayConfig()
    if (!cfg.stripe.isConfigured) return []
    const stripe = new Stripe(cfg.stripe.secretKey, { timeout: 20_000 })
    const itens: PagamentoPorMetodo[] = []
    const alvo = nomeProduto.toUpperCase()
    for await (const inv of stripe.invoices.list({ status: 'paid', limit: 100 })) {
      if (!inv.amount_paid) continue
      const descricao = (inv.lines?.data ?? []).map((l) => l.description ?? '').join(' ').toUpperCase()
      if (!descricao.includes(alvo)) continue
      itens.push({
        metodo: 'credit_card',
        pagoEm: new Date(Number(inv.status_transitions?.paid_at ?? inv.created) * 1000),
        valorCents: inv.amount_paid,
        cliente: String(inv.customer_email || inv.customer || ''),
        renovacao: inv.billing_reason !== 'subscription_create',
      })
    }
    this.cacheCartao.set(nomeProduto, { em: Date.now(), itens })
    return itens.map((i) => ({ ...i }))
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Métricas gerais do painel administrativo' })
  async getDashboard() {
    const [metrics] = await this.sql`
      SELECT
        -- Clientes
        (SELECT COUNT(*) FROM customers)::int                                         AS total_customers,
        (SELECT COUNT(*) FROM customers WHERE status = 'active')::int                 AS active_customers,

        -- Assinaturas
        (SELECT COUNT(*) FROM subscriptions WHERE status = 'active')::int             AS active_subscriptions,
        (SELECT COUNT(*) FROM subscriptions WHERE status = 'overdue')::int            AS overdue_subscriptions,
        (SELECT COUNT(*) FROM subscriptions WHERE status = 'trialing')::int           AS trialing_subscriptions,
        (SELECT COUNT(*) FROM subscriptions
          WHERE status = 'canceled'
          AND canceled_at >= NOW() - INTERVAL '30 days')::int                         AS canceled_last_30d,

        -- Pedidos avulsos
        (SELECT COUNT(*) FROM orders WHERE status = 'paid')::int                      AS paid_orders,
        (SELECT COUNT(*) FROM orders WHERE status = 'pending_payment')::int           AS pending_orders,

        -- Licenças
        (SELECT COUNT(*) FROM licenses WHERE status = 'active')::int                  AS active_licenses,
        (SELECT COUNT(*) FROM licenses WHERE status = 'suspended')::int               AS suspended_licenses,

        -- Cobranças
        (SELECT COUNT(*) FROM invoices WHERE status = 'open'
          AND due_date < CURRENT_DATE)::int                                           AS overdue_invoices,
        (SELECT COUNT(*) FROM invoices
          WHERE status = 'paid'
          AND paid_at >= NOW() - INTERVAL '30 days')::int                             AS paid_invoices_30d,

        -- MRR
        (SELECT COALESCE(SUM(mrr_cents), 0) FROM v_mrr)::bigint                      AS mrr_cents
    `

    const mrrByProduct = await this.sql`
      SELECT
        product_code,
        product_name,
        active_subscriptions,
        mrr_cents
      FROM v_mrr
      ORDER BY mrr_cents DESC
    `

    const recentActivity = await this.audit.findRecent(20)

    return {
      metrics: {
        ...metrics,
        mrrFormatted: `R$ ${(Number(metrics.mrr_cents) / 100).toFixed(2)}`,
      },
      mrrByProduct,
      recentActivity,
    }
  }

  @Get('subscription-analytics')
  @ApiOperation({ summary: 'Analytics de assinaturas por produto (faturamento, churn, retenção, projeção)' })
  async getSubscriptionAnalytics(@Query('productId') productId?: string) {
    if (!productId) throw new BadRequestException('productId é obrigatório')

    const [product] = await this.sql`SELECT id, code, name FROM products WHERE id = ${productId}`
    if (!product) throw new NotFoundException('Produto não encontrado')

    // Meses no fuso de Brasília (01/12/2026): em UTC o mês virava às 21h daqui e
    // o card "Realizado até agora" de dezembro somou R$ 148,50 da noite de 30/11.

    // ── Faturamento por mês (pedidos pagos) ──
    const revenueRows = await this.sql`
      SELECT to_char(date_trunc('month', paid_at AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM') AS month,
             SUM(contracted_amount)::bigint AS revenue_cents,
             COUNT(*)::int AS payments
      FROM orders
      WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        AND paid_at >= ((date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '11 months') AT TIME ZONE 'America/Sao_Paulo')
      GROUP BY 1
    `

    // ── Novos clientes por mês (primeiro pagamento) ──
    const newRows = await this.sql`
      WITH fp AS (
        SELECT customer_id, MIN(paid_at) AS first_paid_at
        FROM orders
        WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        GROUP BY customer_id
      )
      SELECT to_char(date_trunc('month', first_paid_at AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM') AS month, COUNT(*)::int AS new_customers
      FROM fp
      WHERE first_paid_at >= ((date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '11 months') AT TIME ZONE 'America/Sao_Paulo')
      GROUP BY 1
    `

    // ── Renovações por mês (pagamentos que não são o primeiro do cliente) ──
    const renewalRows = await this.sql`
      WITH fp AS (
        SELECT customer_id, MIN(paid_at) AS first_paid_at
        FROM orders
        WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        GROUP BY customer_id
      )
      SELECT to_char(date_trunc('month', o.paid_at AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM') AS month, COUNT(*)::int AS renewals
      FROM orders o
      JOIN fp ON fp.customer_id = o.customer_id
      WHERE o.product_id = ${productId} AND o.status = 'paid' AND o.paid_at > fp.first_paid_at
        AND o.paid_at >= ((date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '11 months') AT TIME ZONE 'America/Sao_Paulo')
      GROUP BY 1
    `

    // ── Churn por mês (licenças cujo acesso terminou e o cliente não está mais ativo) ──
    const churnRows = await this.sql`
      SELECT to_char(date_trunc('month', COALESCE(l.grace_until, l.expires_at) AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM') AS month,
             COUNT(DISTINCT l.customer_id)::int AS churned
      FROM licenses l
      WHERE l.product_id = ${productId}
        AND l.expires_at IS NOT NULL
        AND COALESCE(l.grace_until, l.expires_at) < NOW()
        AND COALESCE(l.grace_until, l.expires_at) >= ((date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '11 months') AT TIME ZONE 'America/Sao_Paulo')
        AND NOT EXISTS (
          SELECT 1 FROM licenses l2
          WHERE l2.customer_id = l.customer_id AND l2.product_id = l.product_id
            AND l2.status = 'active' AND (l2.expires_at IS NULL OR l2.expires_at > NOW())
        )
      GROUP BY 1
    `

    // ── Snapshots atuais ──
    const [{ active_subscribers }] = await this.sql`
      SELECT COUNT(*)::int AS active_subscribers FROM licenses
      WHERE product_id = ${productId} AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW())
    `
    const [{ revenue_30d }] = await this.sql`
      SELECT COALESCE(SUM(contracted_amount), 0)::bigint AS revenue_30d FROM orders
      WHERE product_id = ${productId} AND status = 'paid' AND paid_at >= NOW() - INTERVAL '30 days'
    `
    const [{ paying_customers }] = await this.sql`
      SELECT COUNT(DISTINCT customer_id)::int AS paying_customers FROM orders
      WHERE product_id = ${productId} AND status = 'paid'
    `

    // ── Monta a série de 12 meses (preenche buracos com 0) ──
    const toMap = (rows: any[], key: string) =>
      new Map(rows.map((r) => [String(r.month), Number(r[key] || 0)]))
    const revenueMap = toMap(revenueRows, 'revenue_cents')
    const newMap = toMap(newRows, 'new_customers')
    const renewalMap = toMap(renewalRows, 'renewals')
    const churnMap = toMap(churnRows, 'churned')

    const months: string[] = []
    // "Agora" em Brasília (UTC-3 fixo desde 2019): os meses da série seguem o fuso daqui.
    const now = new Date(Date.now() - 3 * 60 * 60 * 1000)
    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
      months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
    }


    // ── Série diária (últimos 60 dias) ──
    // Mesmas regras da mensal, com o dia contado no fuso de Brasília: em UTC, um
    // pagamento feito às 22h daqui cairia no dia seguinte.
    const TZ = 'America/Sao_Paulo'
    const DIAS = 60
    const dailyRevenueRows = await this.sql`
      SELECT to_char((paid_at AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day,
             SUM(contracted_amount)::bigint AS revenue_cents
      FROM orders
      WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        AND paid_at >= NOW() - (${DIAS} * INTERVAL '1 day')
      GROUP BY 1
    `
    const dailyNewRows = await this.sql`
      WITH fp AS (
        SELECT customer_id, MIN(paid_at) AS first_paid_at
        FROM orders
        WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        GROUP BY customer_id
      )
      SELECT to_char((first_paid_at AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day, COUNT(*)::int AS new_customers
      FROM fp
      WHERE first_paid_at >= NOW() - (${DIAS} * INTERVAL '1 day')
      GROUP BY 1
    `
    const dailyRenewalRows = await this.sql`
      WITH fp AS (
        SELECT customer_id, MIN(paid_at) AS first_paid_at
        FROM orders
        WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        GROUP BY customer_id
      )
      SELECT to_char((o.paid_at AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day, COUNT(*)::int AS renewals
      FROM orders o
      JOIN fp ON fp.customer_id = o.customer_id
      WHERE o.product_id = ${productId} AND o.status = 'paid' AND o.paid_at > fp.first_paid_at
        AND o.paid_at >= NOW() - (${DIAS} * INTERVAL '1 day')
      GROUP BY 1
    `
    const dailyChurnRows = await this.sql`
      SELECT to_char((COALESCE(l.grace_until, l.expires_at) AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day,
             COUNT(DISTINCT l.customer_id)::int AS churned
      FROM licenses l
      WHERE l.product_id = ${productId}
        AND l.expires_at IS NOT NULL
        AND COALESCE(l.grace_until, l.expires_at) < NOW()
        AND COALESCE(l.grace_until, l.expires_at) >= NOW() - (${DIAS} * INTERVAL '1 day')
        AND NOT EXISTS (
          SELECT 1 FROM licenses l2
          WHERE l2.customer_id = l.customer_id AND l2.product_id = l.product_id
            AND l2.status = 'active' AND (l2.expires_at IS NULL OR l2.expires_at > NOW())
        )
      GROUP BY 1
    `
    const toDayMap = (rows: any[], key: string) =>
      new Map(rows.map((r) => [String(r.day), Number(r[key] || 0)]))
    const dRevenue = toDayMap(dailyRevenueRows, 'revenue_cents')
    const dNew = toDayMap(dailyNewRows, 'new_customers')
    const dRenewal = toDayMap(dailyRenewalRows, 'renewals')
    const dChurn = toDayMap(dailyChurnRows, 'churned')

    // Cartão recorrente (Stripe) não passa por `orders`: soma as faturas pagas
    // da Stripe em faturamento, novos (1ª fatura) e renovações. Sem isso, os
    // planos só no cartão (ex.: Mensal Portugal) ficavam fora do financeiro.
    const cartao = await this.faturasCartao(String(product.name)).catch(() => [] as PagamentoPorMetodo[])
    const somar = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v)
    const diaBr = (d: Date) => new Date(d.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const limite30d = Date.now() - 30 * 24 * 60 * 60 * 1000
    let cartao30d = 0
    const cardMap = new Map<string, number>()
    const dCard = new Map<string, number>()
    for (const c of cartao) {
      const dia = diaBr(c.pagoEm)
      const mes = dia.slice(0, 7)
      somar(revenueMap, mes, c.valorCents)
      somar(dRevenue, dia, c.valorCents)
      somar(cardMap, mes, c.valorCents)
      somar(dCard, dia, c.valorCents)
      if (c.renovacao) { somar(renewalMap, mes, 1); somar(dRenewal, dia, 1) }
      else { somar(newMap, mes, 1); somar(dNew, dia, 1) }
      if (c.pagoEm.getTime() >= limite30d) cartao30d += c.valorCents
    }
    const clientesCartao = new Set(cartao.filter((c) => !c.renovacao).map((c) => c.cliente)).size

    const monthly = months.map((m) => ({
      month: m,
      revenueCents: revenueMap.get(m) ?? 0,
      cardRevenueCents: cardMap.get(m) ?? 0, // parte do revenueCents que veio do cartão recorrente
      newCustomers: newMap.get(m) ?? 0,
      renewals: renewalMap.get(m) ?? 0,
      churned: churnMap.get(m) ?? 0,
    }))
    // Dias em Brasília (UTC-3 fixo desde 2019, sem horário de verão).
    const hojeBr = new Date(Date.now() - 3 * 60 * 60 * 1000)
    const daily = Array.from({ length: DIAS }, (_, idx) => {
      const d = new Date(Date.UTC(hojeBr.getUTCFullYear(), hojeBr.getUTCMonth(), hojeBr.getUTCDate() - (DIAS - 1 - idx)))
      const day = d.toISOString().slice(0, 10)
      return {
        day,
        revenueCents: dRevenue.get(day) ?? 0,
        cardRevenueCents: dCard.get(day) ?? 0,
        newCustomers: dNew.get(day) ?? 0,
        renewals: dRenewal.get(day) ?? 0,
        churned: dChurn.get(day) ?? 0,
      }
    })

    // ── Agregados de 12 meses ──
    const revenueLast12moCents = monthly.reduce((s, r) => s + r.revenueCents, 0)
    const newLast12mo = monthly.reduce((s, r) => s + r.newCustomers, 0)
    const churnedLast12mo = monthly.reduce((s, r) => s + r.churned, 0)
    const activeSubscribers = Number(active_subscribers || 0)
    const mrrCents = Number(revenue_30d || 0) + cartao30d
    const arpuCents = activeSubscribers > 0 ? Math.round(mrrCents / activeSubscribers) : 0

    // Churn/retenção: churned / base exposta ao churn no período (ativos agora + churned)
    const churnBase = activeSubscribers + churnedLast12mo
    const churnRatePct = churnBase > 0 ? Math.round((churnedLast12mo / churnBase) * 1000) / 10 : 0
    const retentionRatePct = Math.round((100 - churnRatePct) * 10) / 10

    // ── Projeção próximos 12 meses ──
    // Taxa líquida mensal a partir dos últimos 6 meses: (novos - churn) / base ativa.
    const last6 = monthly.slice(-6)
    const netAdds = last6.reduce((s, r) => s + r.newCustomers + r.renewals - r.churned, 0)
    const avgNetPerMonth = netAdds / Math.max(last6.length, 1)
    let netRate = activeSubscribers > 0 ? avgNetPerMonth / activeSubscribers : 0
    netRate = Math.max(-0.3, Math.min(0.3, netRate)) // limita a ±30%/mês
    const projFuture: { month: string; projectedRevenueCents: number }[] = []
    let projMrr = mrrCents
    for (let i = 1; i <= 12; i++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1))
      projMrr = Math.round(projMrr * (1 + netRate))
      projFuture.push({
        month: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`,
        projectedRevenueCents: projMrr,
      })
    }
    const projectedNext12moCents = projFuture.reduce((s, r) => s + r.projectedRevenueCents, 0)

    return {
      product: { id: product.id, code: product.code, name: product.name },
      currency: 'BRL',
      generatedAt: new Date().toISOString(),
      summary: {
        activeSubscribers,
        payingCustomersAllTime: Number(paying_customers || 0) + clientesCartao,
        newLast12mo,
        churnedLast12mo,
        revenueLast12moCents,
        mrrCents,
        arpuCents,
        churnRatePct,
        retentionRatePct,
        projectedNext12moCents,
        netMonthlyGrowthPct: Math.round(netRate * 1000) / 10,
      },
      monthly,
      daily,
      projection: projFuture,
    }
  }

  @Get('daily-summary')
  @ApiOperation({ summary: 'Resumo de um dia especifico: novos assinantes, faturamento do dia e acumulado do mes' })
  async getDailySummary(@Query('productId') productId?: string, @Query('date') dateParam?: string) {
    if (!productId) throw new BadRequestException('productId é obrigatório')

    const [product] = await this.sql`SELECT id FROM products WHERE id = ${productId}`
    if (!product) throw new NotFoundException('Produto não encontrado')

    // Sem data explicita, usa o dia de ontem (uso tipico: resumo diario as 08h
    // cobrindo o dia anterior completo).
    const date = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
      ? dateParam
      : new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10)

    // O banco roda em UTC, mas o dia que interessa é o de Brasília — é o que o
    // gestor vê no relógio, e é o mesmo recorte que o NoSigilo usa para contar
    // os cadastros do dia. Sem isso, as duas metades do resumo diário falam de
    // janelas de 24h diferentes: pagamentos entre 21h e meia-noite (BRT) já
    // estão no dia seguinte em UTC e caíam no resumo errado.
    // O Brasil não tem mais horário de verão desde 2019, então o -3 é fixo.
    const [ano, mes, dia] = date.split('-').map(Number)
    const inicioDia = new Date(Date.UTC(ano, mes - 1, dia, 3, 0, 0)).toISOString()
    const fimDia = new Date(Date.UTC(ano, mes - 1, dia + 1, 3, 0, 0)).toISOString()
    const inicioMes = new Date(Date.UTC(ano, mes - 1, 1, 3, 0, 0)).toISOString()

    const [{ new_subscribers }] = await this.sql`
      WITH fp AS (
        SELECT customer_id, MIN(paid_at) AS first_paid_at
        FROM orders
        WHERE product_id = ${productId} AND status = 'paid' AND paid_at IS NOT NULL
        GROUP BY customer_id
      )
      SELECT COUNT(*)::int AS new_subscribers FROM fp
      WHERE first_paid_at >= ${inicioDia} AND first_paid_at < ${fimDia}
    `

    const [{ revenue_today }] = await this.sql`
      SELECT COALESCE(SUM(contracted_amount), 0)::bigint AS revenue_today
      FROM orders
      WHERE product_id = ${productId} AND status = 'paid'
        AND paid_at >= ${inicioDia} AND paid_at < ${fimDia}
    `

    const [{ revenue_mtd }] = await this.sql`
      SELECT COALESCE(SUM(contracted_amount), 0)::bigint AS revenue_mtd
      FROM orders
      WHERE product_id = ${productId} AND status = 'paid'
        AND paid_at >= ${inicioMes} AND paid_at < ${fimDia}
    `

    // Cartão recorrente (Stripe) fica fora de `orders`: soma as faturas pagas.
    const [prod] = await this.sql`SELECT name FROM products WHERE id = ${productId}`
    const cartao = await this.faturasCartao(String(prod?.name ?? '')).catch(() => [] as PagamentoPorMetodo[])
    const ini = Date.parse(inicioDia), fim = Date.parse(fimDia), iniMes = Date.parse(inicioMes)
    const noDia = cartao.filter((c) => c.pagoEm.getTime() >= ini && c.pagoEm.getTime() < fim)
    const noMes = cartao.filter((c) => c.pagoEm.getTime() >= iniMes && c.pagoEm.getTime() < fim)

    return {
      date,
      newSubscribers: Number(new_subscribers || 0) + noDia.filter((c) => !c.renovacao).length,
      revenueTodayCents: Number(revenue_today || 0) + noDia.reduce((t, c) => t + c.valorCents, 0),
      revenueMonthToDateCents: Number(revenue_mtd || 0) + noMes.reduce((t, c) => t + c.valorCents, 0),
      cardRevenueTodayCents: noDia.reduce((t, c) => t + c.valorCents, 0),
    }
  }

  @Get('audit-logs')
  @ApiOperation({ summary: 'Consultar trilha de auditoria' })
  getAuditLogs(@Query('entityType') entityType?: string, @Query('entityId') entityId?: string) {
    if (entityType && entityId) {
      return this.audit.findByEntity(entityType, entityId)
    }
    return this.audit.findRecent(100)
  }

  // Pagamentos NÃO aprovados do produto num intervalo (08/12/2026), para o
  // aviso no Telegram e o resumo diário do NoSigilo:
  //   cartao_recusado     – 1ª cobrança do cartão recusada (invoice.payment_failed, subscription_create)
  //   renovacao_recusada  – renovação recusada, só a 1ª tentativa (a Stripe tenta de novo sozinha)
  //   cartao_desistiu     – abriu a página do cartão e saiu sem pagar (checkout.session.expired)
  //   pix_nao_pago        – Pix gerado há mais de 2 h e ainda não pago
  // Somente leitura: webhook_events (Stripe) e charges (Pix).
  @Get('payment-failures')
  @ApiOperation({ summary: 'Pagamentos não aprovados do produto (cartão recusado, desistência, Pix não pago)' })
  async getPaymentFailures(
    @Query('productId') productId?: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
  ) {
    if (!productId) throw new BadRequestException('productId é obrigatório')
    const [product] = await this.sql`SELECT id, name FROM products WHERE id = ${productId}`
    if (!product) throw new NotFoundException('Produto não encontrado')
    const desde = since && !Number.isNaN(Date.parse(since)) ? new Date(since) : new Date(Date.now() - 24 * 3600 * 1000)
    const ate = until && !Number.isNaN(Date.parse(until)) ? new Date(until) : new Date()
    const alvo = String(product.name).toUpperCase()

    type Falha = { tipo: string; em: string; email: string | null; customerId: string | null; valorCents: number; detalhe: string | null }
    const itens: Falha[] = []

    // Stripe: sessões expiradas e faturas recusadas.
    const eventos = await this.sql`
      SELECT w.created_at, w.payload
      FROM webhook_events w
      WHERE w.gateway_name = 'stripe'
        AND w.created_at >= ${desde.toISOString()} AND w.created_at < ${ate.toISOString()}
        AND w.payload->>'type' IN ('checkout.session.expired', 'invoice.payment_failed')
    `
    const refsAssinatura: string[] = []
    for (const e of eventos as any[]) {
      const o = e.payload?.data?.object ?? {}
      const m = /^subscription:([0-9a-f-]{36})$/i.exec(String(o?.metadata?.externalReference ?? ''))
      if (m) refsAssinatura.push(m[1])
    }
    const assinaturasDoProduto = new Map<string, string>()
    if (refsAssinatura.length) {
      const rows = await this.sql`
        SELECT id::text, customer_id::text FROM subscriptions WHERE id::text IN ${this.sql(refsAssinatura)} AND product_id = ${productId}`
      for (const r of rows as any[]) assinaturasDoProduto.set(String(r.id), String(r.customer_id))
    }
    for (const e of eventos as any[]) {
      const o = e.payload?.data?.object ?? {}
      const em = new Date(e.created_at).toISOString()
      if (e.payload?.type === 'checkout.session.expired') {
        const m = /^subscription:([0-9a-f-]{36})$/i.exec(String(o?.metadata?.externalReference ?? ''))
        if (!m || !assinaturasDoProduto.has(m[1])) continue
        itens.push({
          tipo: 'cartao_desistiu', em,
          email: String(o.customer_email || o.customer_details?.email || '').toLowerCase() || null,
          customerId: assinaturasDoProduto.get(m[1]) ?? null,
          valorCents: Number(o.amount_total || 0), detalhe: null,
        })
        continue
      }
      // invoice.payment_failed
      const descricao = (o?.lines?.data ?? []).map((l: any) => String(l?.description ?? '')).join(' ').toUpperCase()
      if (!descricao.includes(alvo)) continue
      const primeira = o.billing_reason === 'subscription_create'
      if (!primeira && Number(o.attempt_count || 0) > 1) continue
      itens.push({
        tipo: primeira ? 'cartao_recusado' : 'renovacao_recusada', em,
        email: String(o.customer_email || '').toLowerCase() || null,
        customerId: null,
        valorCents: Number(o.amount_due || 0),
        detalhe: o.last_finalization_error?.message ?? null,
      })
    }

    // Pix gerado e não pago em 2 h (conta pela hora em que foi gerado).
    const limitePix = new Date(Math.min(ate.getTime(), Date.now() - 2 * 3600 * 1000))
    if (limitePix > desde) {
      const pix = await this.sql`
        SELECT ch.created_at, ch.amount::int AS valor, ch.customer_id::text AS cliente, c.email
        FROM charges ch
        JOIN invoices i ON i.id = ch.invoice_id
        LEFT JOIN orders o ON o.id = i.order_id
        LEFT JOIN subscriptions s ON s.id = i.subscription_id
        LEFT JOIN customers c ON c.id = ch.customer_id
        WHERE ch.payment_method = 'pix' AND ch.status <> 'paid'
          AND ch.created_at >= ${desde.toISOString()} AND ch.created_at < ${limitePix.toISOString()}
          AND COALESCE(o.product_id, s.product_id) = ${productId}
          -- Quem gerou outro Pix depois e pagou não conta como falha.
          AND NOT EXISTS (
            SELECT 1 FROM charges ch2 WHERE ch2.customer_id = ch.customer_id
              AND ch2.status = 'paid' AND ch2.paid_at >= ch.created_at)
      `
      for (const r of pix as any[]) {
        itens.push({
          tipo: 'pix_nao_pago', em: new Date(r.created_at).toISOString(),
          email: r.email ? String(r.email).toLowerCase() : null,
          customerId: r.cliente ? String(r.cliente) : null,
          valorCents: Number(r.valor || 0), detalhe: null,
        })
      }
    }

    itens.sort((x, y) => x.em.localeCompare(y.em))
    const totais: Record<string, number> = {}
    for (const i of itens) totais[i.tipo] = (totais[i.tipo] ?? 0) + 1
    return { desde: desde.toISOString(), ate: ate.toISOString(), limitePix: limitePix.toISOString(), totais, itens }
  }

  @Get('webhook-events')
  @ApiOperation({ summary: 'Últimos eventos de webhook recebidos' })
  async getWebhookEvents(
    @Query('processed') processed?: string,
    @Query('limit') limit = 50,
  ) {
    const isProcessed = processed === 'true' ? true : processed === 'false' ? false : null

    return this.sql`
      SELECT
        id, gateway_name, event_type, external_event_id,
        processed, processed_at, error_message, retry_count,
        created_at
      FROM webhook_events
      WHERE (${isProcessed}::boolean IS NULL OR processed = ${isProcessed})
      ORDER BY created_at DESC
      LIMIT ${limit}
    `
  }

  @Get('mrr')
  @ApiOperation({ summary: 'MRR por produto' })
  getMrr() {
    return this.sql`SELECT * FROM v_mrr ORDER BY mrr_cents DESC`
  }
}
