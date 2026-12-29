import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import axios from 'axios'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoraGateway } from './cora.gateway'

type Reply = { status: number; body?: unknown }
type Call = { method: string; url: string; headers: IncomingMessage['headers']; body: string }

describe('CoraGateway', () => {
  let server: Server
  let base = ''
  let dir = ''
  let calls: Call[] = []
  let route: (call: Call) => Reply
  let gateway: CoraGateway

  const pix = { amount: 990, description: 'Produto — Mensal', dueDate: '2026-12-31', payerName: 'Fulano', payerDocument: '52998224725', externalReference: 'order:1' }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cora-'))
    mkdirSync(join(dir, 'stage'))
    writeFileSync(join(dir, 'stage', 'certificate.pem'), 'x')
    writeFileSync(join(dir, 'stage', 'private-key.key'), 'x')
    server = createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const call = { method: req.method!, url: req.url!, headers: req.headers, body }
        calls.push(call)
        const reply = req.url === '/token' ? { status: 200, body: { access_token: `t${calls.length}`, expires_in: 86400 } } : route(call)
        res.writeHead(reply.status, { 'Content-Type': 'application/json' })
        res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body))
      })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await new Promise(r => server.close(r))
    rmSync(dir, { recursive: true, force: true })
  })
  beforeEach(() => {
    calls = []
    gateway = new CoraGateway({ get: () => dir } as any)
    gateway.setCredentials('stage', 'int-teste')
    ;(gateway as any).client = axios.create({ baseURL: base })
  })

  it('emite só PIX, com documento e chave de idempotência, e reaproveita o token', async () => {
    route = () => ({ status: 200, body: { id: 'inv_abcdef1', status: 'OPEN', pix: { emv: '000201' } } })
    await gateway.createPixInvoice(pix)
    await gateway.getInvoice('inv_abcdef1')

    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual(['POST /token', 'POST /v2/invoices/', 'GET /v2/invoices/inv_abcdef1'])
    expect(calls[0].body).toBe('grant_type=client_credentials&client_id=int-teste')
    expect(calls[1].headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
    expect(JSON.parse(calls[1].body)).toMatchObject({
      code: 'order:1', payment_forms: ['PIX'], services: [{ amount: 990 }],
      customer: { document: { identity: '52998224725', type: 'CPF' } },
    })
  })

  it('repete falha temporária com a MESMA chave, para não gerar dois PIX', async () => {
    let n = 0
    route = () => (++n === 1 ? { status: 503 } : { status: 200, body: { id: 'inv_abcdef1', status: 'OPEN' } })
    await gateway.createPixInvoice(pix)
    const posts = calls.filter(c => c.url === '/v2/invoices/')
    expect(posts).toHaveLength(2)
    expect(posts[0].headers['idempotency-key']).toBe(posts[1].headers['idempotency-key'])
  })

  it('renova o token recusado uma vez; erro de dados não é repetido', async () => {
    let n = 0
    route = () => (++n === 1 ? { status: 401 } : { status: 200, body: { id: 'inv_abcdef1' } })
    await gateway.getInvoice('inv_abcdef1')
    expect(calls.filter(c => c.url === '/token')).toHaveLength(2)

    calls = []
    route = () => ({ status: 400, body: { errors: [{ code: 'customer', message: 'must not be null' }] } })
    await expect(gateway.createPixInvoice(pix)).rejects.toThrow('customer: must not be null')
    expect(calls).toHaveLength(1)
  })

  it('não consulta identificador malformado nem funciona sem certificado', async () => {
    await expect(gateway.getInvoice('inv_x/../../token')).rejects.toThrow('inválido')
    gateway.setCredentials('production', 'int-teste')
    await expect(gateway.getInvoice('inv_abcdef1')).rejects.toThrow('produção) não encontrado')
    expect(calls).toHaveLength(0)
  })

  it('simula o pagamento só no ambiente de teste', async () => {
    route = () => ({ status: 200, body: { id: 'inv_abcdef1', status: 'PAID' } })
    await gateway.simulatePayment('inv_abcdef1')
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: '/v2/invoices/pay', body: '{"id":"inv_abcdef1"}' })
    expect(calls.at(-1)!.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
    calls = []
    gateway.setCredentials('production', 'int-teste')
    await expect(gateway.simulatePayment('inv_abcdef1')).rejects.toThrow('ambiente de teste')
    expect(calls).toHaveLength(0)
  })

  it('registra o aviso só quando ainda não existe', async () => {
    const url = 'https://hub.exemplo.com/api/v1/webhooks/gateway/cora'
    route = c => (c.method === 'GET' ? { status: 200, body: [{ id: 'end_1', url, resource: 'invoice', trigger: 'paid', active: true }] } : { status: 500 })
    expect(await gateway.ensureWebhook(url)).toEqual({ id: 'end_1', alreadyRegistered: true })
    route = c => ({ status: 200, body: c.method === 'GET' ? [] : { id: 'end_2' } })
    expect(await gateway.ensureWebhook(url)).toEqual({ id: 'end_2', alreadyRegistered: false })
    expect(JSON.parse(calls.at(-1)!.body)).toEqual({ url, resource: 'invoice', trigger: 'paid' })
  })
})
