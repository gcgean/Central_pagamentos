import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import axios from 'axios'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InterGateway } from './inter.gateway'

type Reply = { status: number; body?: unknown }
type Call = { method: string; url: string; headers: IncomingMessage['headers']; body: string }

const TXID = 'a'.repeat(32)
const creds = { clientId: 'id', clientSecret: 'segredo', pixKey: 'chave-1' }

describe('InterGateway', () => {
  let server: Server
  let base = ''
  let dir = ''
  let calls: Call[] = []
  let route: (call: Call) => Reply
  let token: () => Reply
  let gateway: InterGateway

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'inter-'))
    server = createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const call = { method: req.method!, url: req.url!, headers: req.headers, body }
        calls.push(call)
        const reply = req.url === '/oauth/v2/token' ? token() : route(call)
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
    token = () => ({ status: 200, body: { access_token: 't1', expires_in: 3600 } })
    gateway = new InterGateway({ get: () => dir } as any)
    gateway.setCredentials(creds)
    ;(gateway as any).client = axios.create({ baseURL: base })
  })

  it('pede o token no formato do Inter e cria a cobrança sem nenhum dado do pagador', async () => {
    route = c => ({ status: 201, body: { txid: c.url.split('/').pop(), status: 'ATIVA' } })
    const charge = await gateway.createCharge({ amount: 990, expiresInSeconds: 86400 })
    await gateway.getCharge(charge.txid)

    expect(calls.map(c => c.method)).toEqual(['POST', 'PUT', 'GET'])
    expect(calls[0].headers['content-type']).toContain('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      client_id: 'id', client_secret: 'segredo', grant_type: 'client_credentials', scope: 'cob.write cob.read webhook.write',
    })
    expect(calls[1].url).toMatch(/^\/pix\/v2\/cob\/[a-f0-9]{32}$/)
    expect(calls[1].headers.authorization).toBe('Bearer t1')
    expect(JSON.parse(calls[1].body)).toEqual({ calendario: { expiracao: 86400 }, valor: { original: '9.90' }, chave: 'chave-1' })
  })

  it('login recusado não martela o banco; credencial nova tenta na hora', async () => {
    token = () => ({ status: 401, body: { error_description: 'cliente inválido' } })
    await expect(gateway.getCharge(TXID)).rejects.toThrow('cliente inválido')
    await expect(gateway.getCharge(TXID)).rejects.toThrow('cliente inválido')
    expect(calls).toHaveLength(1)
    gateway.setCredentials({ ...creds, clientSecret: 'novo' })
    ;(gateway as any).client = axios.create({ baseURL: base })
    await expect(gateway.getCharge(TXID)).rejects.toThrow('cliente inválido')
    expect(calls).toHaveLength(2)
  })

  it('mostra o motivo da recusa e, se a repetição também não valeu, mantém o erro original', async () => {
    route = c => (c.method === 'GET'
      ? { status: 404, body: { title: 'Não encontrado' } }
      : calls.length === 2 ? { status: 503 } : { status: 400, body: { title: 'Inválida', violacoes: [{ razao: 'Chave não pertence à conta' }] } })
    await expect(gateway.createCharge({ amount: 990, expiresInSeconds: 60 })).rejects.toThrow('Chave não pertence à conta')
  })

  it('desenha o QR Code a partir do copia e cola', async () => {
    const charge = { txid: TXID, status: 'ATIVA', valor: { original: '9.90' } }
    expect(await gateway.getQrCodeImage({ ...charge, pixCopiaECola: '00020101021226br.gov.bcb.pix' })).toMatch(/^data:image\/png;base64,/)
    expect(await gateway.getQrCodeImage(charge)).toBeNull()
  })

  it('registra o aviso na chave que recebe', async () => {
    route = () => ({ status: 204 })
    await gateway.registerWebhook('https://hub.exemplo.com/api/v1/webhooks/gateway/inter')
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', url: '/pix/v2/webhook/chave-1' })
    expect(JSON.parse(calls.at(-1)!.body)).toEqual({ webhookUrl: 'https://hub.exemplo.com/api/v1/webhooks/gateway/inter' })
  })

  it('certificado ausente ou ilegível para antes de chamar o Inter', async () => {
    ;(gateway as any).client = undefined
    await expect(gateway.getCharge(TXID)).rejects.toThrow('não encontrado')
    writeFileSync(join(dir, 'certificado.crt'), 'x')
    writeFileSync(join(dir, 'chave.key'), 'x')
    await expect(gateway.getCharge(TXID)).rejects.toThrow('Não foi possível ler')
    expect(calls).toHaveLength(0)
  })
})
