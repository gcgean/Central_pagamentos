// Código do aplicativo autenticador (TOTP, RFC 6238): o mesmo que Google
// Authenticator, Authy, 1Password e Microsoft Authenticator geram. Seis
// números que mudam a cada 30 segundos, calculados a partir de um segredo que
// só o Hub e o celular do admin conhecem. Mesma implementação do NoSigilo.
//
// O segredo fica cifrado no banco (AES-256-GCM, chave derivada do JWT_SECRET):
// quem levar uma cópia do banco sem o .env não consegue gerar os códigos.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'

const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const PASSO_SEGUNDOS = 30

export function base32Encode(buf: Buffer): string {
  let bits = 0
  let valor = 0
  let saida = ''
  for (const byte of buf) {
    valor = (valor << 8) | byte
    bits += 8
    while (bits >= 5) {
      saida += ALFABETO[(valor >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) saida += ALFABETO[(valor << (5 - bits)) & 31]
  return saida
}

export function base32Decode(texto: string): Buffer {
  const limpo = texto.toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let valor = 0
  const bytes: number[] = []
  for (const c of limpo) {
    valor = (valor << 5) | ALFABETO.indexOf(c)
    bits += 5
    if (bits >= 8) {
      bytes.push((valor >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

/** Segredo novo, em base32 (o formato que o app autenticador entende). */
export function novoSegredo(): string {
  return base32Encode(randomBytes(20))
}

export function codigoDoPasso(segredoBase32: string, passo: number): string {
  const contador = Buffer.alloc(8)
  contador.writeBigUInt64BE(BigInt(passo))
  const hmac = createHmac('sha1', base32Decode(segredoBase32)).update(contador).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const numero = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(numero).padStart(6, '0')
}

export function passoAtual(agoraMs = Date.now()): number {
  return Math.floor(agoraMs / 1000 / PASSO_SEGUNDOS)
}

/**
 * Confere o código aceitando um passo de folga para cada lado (relógio do
 * celular um pouco adiantado ou atrasado). Devolve o passo que bateu, para o
 * chamador recusar o mesmo código duas vezes, ou null.
 */
export function conferirCodigo(segredoBase32: string, codigo: string, agoraMs = Date.now()): number | null {
  const limpo = String(codigo || '').replace(/\D/g, '')
  if (limpo.length !== 6) return null
  const atual = passoAtual(agoraMs)
  for (const passo of [atual - 1, atual, atual + 1]) {
    const esperado = codigoDoPasso(segredoBase32, passo)
    if (timingSafeEqual(Buffer.from(esperado), Buffer.from(limpo))) return passo
  }
  return null
}

export function enderecoOtpauth(segredoBase32: string, conta: string, emissor = 'Hub Billing'): string {
  const rotulo = encodeURIComponent(`${emissor}:${conta}`)
  return `otpauth://totp/${rotulo}?secret=${segredoBase32}&issuer=${encodeURIComponent(emissor)}&algorithm=SHA1&digits=6&period=${PASSO_SEGUNDOS}`
}

function chave(jwtSecret: string): Buffer {
  return createHash('sha256').update(`hub-billing-totp:${jwtSecret}`).digest()
}

export function cifrarSegredo(segredoBase32: string, jwtSecret: string): string {
  const iv = randomBytes(12)
  const cifra = createCipheriv('aes-256-gcm', chave(jwtSecret), iv)
  const corpo = Buffer.concat([cifra.update(segredoBase32, 'utf8'), cifra.final()])
  return [iv, cifra.getAuthTag(), corpo].map((b) => b.toString('base64url')).join('.')
}

export function decifrarSegredo(guardado: string, jwtSecret: string): string | null {
  try {
    const [iv, tag, corpo] = String(guardado || '').split('.').map((p) => Buffer.from(p, 'base64url'))
    if (!iv?.length || !tag?.length || !corpo?.length) return null
    const decifra = createDecipheriv('aes-256-gcm', chave(jwtSecret), iv)
    decifra.setAuthTag(tag)
    return Buffer.concat([decifra.update(corpo), decifra.final()]).toString('utf8')
  } catch {
    return null
  }
}

// ─── Códigos de recuperação ──────────────────────────────────────────────────
// Para quando o celular some. Cada um vale uma vez; no banco fica só o hash.
export function novosCodigosDeRecuperacao(qtd = 8): string[] {
  return Array.from({ length: qtd }, () => {
    const h = randomBytes(5).toString('hex')
    return `${h.slice(0, 5)}-${h.slice(5)}`
  })
}

export function normalizarRecuperacao(codigo: string): string {
  return String(codigo || '').toLowerCase().replace(/[^0-9a-f]/g, '')
}

export function hashRecuperacao(codigo: string): string {
  return createHash('sha256').update(normalizarRecuperacao(codigo)).digest('hex')
}
