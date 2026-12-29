import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import axios from 'axios'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EfiGateway } from './efi.gateway'

type Reply = { status: number; body?: unknown }
type Call = { method: string; url: string; headers: IncomingMessage['headers']; body: string }

const TXID = 'a'.repeat(32)
const creds = { environment: 'stage' as const, clientId: 'id', clientSecret: 'segredo', pixKey: 'chave-1' }

describe('EfiGateway', () => {
  let server: Server
  let base = ''
  let dir = ''
  let calls: Call[] = []
  let route: (call: Call) => Reply
  let gateway: EfiGateway

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'efi-'))
    mkdirSync(join(dir, 'stage'))
    writeFileSync(join(dir, 'stage', 'certificado.p12'), 'isto não é um certificado')
    server = createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const call = { method: req.method!, url: req.url!, headers: req.headers, body }
        calls.push(call)
        const reply = req.url === '/oauth/token' ? { status: 200, body: { access_token: `t${calls.length}`, expires_in: 3600 } } : route(call)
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
    gateway = new EfiGateway({ get: () => dir } as any)
    gateway.setCredentials(creds)
    ;(gateway as any).client = axios.create({ baseURL: base })
  })

  it('cria a cobrança em reais, sem nenhum dado do pagador, e reaproveita o token', async () => {
    route = c => ({ status: 201, body: { txid: c.url.split('/').pop(), status: 'ATIVA' } })
    const charge = await gateway.createCharge({ amount: 990, expiresInSeconds: 86400 })
    await gateway.getCharge(charge.txid)

    expect(calls.map(c => c.method)).toEqual(['POST', 'PUT', 'GET'])
    expect(calls[0].headers.authorization).toBe(`Basic ${Buffer.from('id:segredo').toString('base64')}`)
    expect(calls[1].url).toMatch(/^\/v2\/cob\/[a-f0-9]{32}$/)
    expect(JSON.parse(calls[1].body)).toEqual({ calendario: { expiracao: 86400 }, valor: { original: '9.90' }, chave: 'chave-1' })
  })

  it('repete falha temporária no MESMO txid e aceita que a primeira já tinha valido', async () => {
    let n = 0
    route = c => {
      if (c.method === 'GET') return { status: 200, body: { txid: TXID, status: 'ATIVA' } }
      return ++n === 1 ? { status: 503 } : { status: 409, body: { nome: 'txid_duplicado', mensagem: 'já existe' } }
    }
    expect(await gateway.createCharge({ amount: 990, expiresInSeconds: 60 })).toMatchObject({ status: 'ATIVA' })
    const [first, second, read] = calls.filter(c => c.url.startsWith('/v2'))
    expect(second.url).toBe(first.url)
    expect(read.url).toBe(first.url)
  })

  it('soma só os Pix desta cobrança, sem erro de centavos', () => {
    const pix = (txid: string, valor: string) => ({ txid, valor, endToEndId: 'E1', horario: '' })
    const charge = (...list: any[]) => ({ txid: TXID, status: 'CONCLUIDA', valor: { original: '9.90' }, pix: list })
    expect(gateway.paidAmount(charge(pix(TXID, '19.99')))).toBe(1999)
    expect(gateway.paidAmount(charge(pix('outro', '9.90')))).toBe(0)
    expect(gateway.paidAmount({ txid: TXID, status: 'ATIVA', valor: { original: '9.90' } })).toBe(0)
  })

  it('chave aleatória: usa a existente; ao criar, não repete para não criar duas', async () => {
    route = () => ({ status: 200, body: { chaves: ['k1'] } })
    expect(await gateway.ensureRandomKey()).toEqual({ key: 'k1', created: false })
    calls = []
    route = c => (c.method === 'GET' ? { status: 200, body: { chaves: [] } } : { status: 503 })
    await expect(gateway.ensureRandomKey()).rejects.toThrow('Efí')
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
  })

  it('registra o aviso sem mTLS e sem o /pix que a Efí acrescentaria', async () => {
    route = () => ({ status: 201, body: {} })
    await gateway.registerWebhook('https://hub.exemplo.com/api/v1/webhooks/gateway/efi')
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', url: '/v2/webhook/chave-1' })
    expect(calls.at(-1)!.headers['x-skip-mtls-checking']).toBe('true')
    expect(JSON.parse(calls.at(-1)!.body).webhookUrl).toBe('https://hub.exemplo.com/api/v1/webhooks/gateway/efi?ignorar=')
  })

  it('identificador malformado, certificado ausente ou ilegível param antes de chamar a Efí', async () => {
    await expect(gateway.getCharge('../webhook')).rejects.toThrow('inválido')
    ;(gateway as any).client = undefined
    await expect(gateway.getCharge(TXID)).rejects.toThrow('Não foi possível ler o certificado')
    gateway.setCredentials({ ...creds, environment: 'production' })
    await expect(gateway.getCharge(TXID)).rejects.toThrow('produção) não encontrado')
    expect(calls).toHaveLength(0)
  })
})
