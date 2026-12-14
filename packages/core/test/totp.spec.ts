import { describe, it, expect } from '@jest/globals'
import {
  base32Decode, base32Encode, cifrarSegredo, conferirCodigo, codigoDoPasso, decifrarSegredo,
  enderecoOtpauth, hashRecuperacao, novoSegredo, novosCodigosDeRecuperacao, passoAtual,
} from '../src/modules/admin/totp'

// Segredo do apêndice B da RFC 6238 (SHA1): "12345678901234567890".
const RFC = base32Encode(Buffer.from('12345678901234567890'))

describe('totp (aplicativo autenticador do painel)', () => {
  it('bate com os vetores da RFC 6238 (6 últimos dígitos)', () => {
    expect(RFC).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(codigoDoPasso(RFC, passoAtual(59_000))).toBe('287082')
    expect(codigoDoPasso(RFC, passoAtual(1_111_111_109_000))).toBe('081804')
    expect(codigoDoPasso(RFC, passoAtual(1_234_567_890_000))).toBe('005924')
    expect(codigoDoPasso(RFC, passoAtual(2_000_000_000_000))).toBe('279037')
  })

  it('base32 vai e volta', () => {
    const s = novoSegredo()
    expect(s).toMatch(/^[A-Z2-7]{32}$/)
    expect(base32Encode(base32Decode(s))).toBe(s)
  })

  it('aceita um passo de folga para cada lado e recusa o resto', () => {
    const agora = 1_700_000_000_000
    const p = passoAtual(agora)
    expect(conferirCodigo(RFC, codigoDoPasso(RFC, p), agora)).toBe(p)
    expect(conferirCodigo(RFC, codigoDoPasso(RFC, p - 1), agora)).toBe(p - 1)
    expect(conferirCodigo(RFC, codigoDoPasso(RFC, p + 1), agora)).toBe(p + 1)
    expect(conferirCodigo(RFC, codigoDoPasso(RFC, p - 2), agora)).toBeNull()
    expect(conferirCodigo(RFC, '12345', agora)).toBeNull()
    expect(conferirCodigo(RFC, '', agora)).toBeNull()
  })

  it('cifra o segredo e só decifra com o mesmo JWT_SECRET', () => {
    const s = novoSegredo()
    const guardado = cifrarSegredo(s, 'segredo-a')
    expect(guardado).not.toContain(s)
    expect(decifrarSegredo(guardado, 'segredo-a')).toBe(s)
    expect(decifrarSegredo(guardado, 'segredo-b')).toBeNull()
    expect(decifrarSegredo('lixo', 'segredo-a')).toBeNull()
  })

  it('códigos de recuperação: 8, únicos, hash ignora traço e maiúsculas', () => {
    const cods = novosCodigosDeRecuperacao()
    expect(cods).toHaveLength(8)
    expect(new Set(cods).size).toBe(8)
    expect(cods[0]).toMatch(/^[0-9a-f]{5}-[0-9a-f]{5}$/)
    expect(hashRecuperacao(cods[0].toUpperCase().replace('-', ' '))).toBe(hashRecuperacao(cods[0]))
  })

  it('endereço otpauth com o nome Hub Billing', () => {
    const url = enderecoOtpauth('ABC', 'dono@exemplo.com')
    expect(url).toBe('otpauth://totp/Hub%20Billing%3Adono%40exemplo.com?secret=ABC&issuer=Hub%20Billing&algorithm=SHA1&digits=6&period=30')
  })
})
