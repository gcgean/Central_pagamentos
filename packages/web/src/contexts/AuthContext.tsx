'use client'
import { createContext, useContext, useState, useEffect, ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { api } from '@/lib/api'

interface Admin { id: string; name: string; email: string; role: string; mustChangePassword?: boolean }
interface AuthContextType {
  admin: Admin | null
  token: string | null
  /** Devolve o desafio do segundo passo: aplicativo autenticador ou, se ainda não cadastrado, código por e-mail. */
  login: (email: string, password: string) => Promise<LoginChallenge | null>
  /** Código do e-mail certo: devolve os dados para cadastrar o aplicativo autenticador. */
  confirmLoginCode: (challengeId: string, code: string) => Promise<TotpSetup | null>
  confirmTotp: (challengeId: string, code: string) => Promise<void>
  /** Primeiro código do app certo: liga o autenticador e devolve o login + códigos de recuperação. */
  setupTotp: (setupToken: string, code: string) => Promise<LoginData & { recoveryCodes: string[] }>
  completeLogin: (data: LoginData) => void
  logout: () => void
  isLoading: boolean
  setAdmin: (admin: Admin) => void
}

export interface LoginChallenge { method: 'email' | 'totp'; challengeId: string; emailMasked?: string; previewCode?: string }
export interface TotpSetup { setupToken: string; secret: string; otpauthUrl: string }
export interface LoginData { accessToken: string; admin: Admin }

// "Confiar neste aparelho" deixou de existir com o aplicativo autenticador
// (13/12/2026): o token antigo, se houver, é apagado no próximo login.
const DEVICE_KEY = 'hub_trusted_device'

const AuthContext = createContext<AuthContextType | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [admin, setAdmin] = useState<Admin | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const router = useRouter()

  useEffect(() => {
    const storedToken = localStorage.getItem('hub_token')
    const storedAdmin = localStorage.getItem('hub_admin')
    if (storedToken && storedAdmin) {
      try {
        const parsedAdmin = JSON.parse(storedAdmin)
        setToken(storedToken)
        setAdmin(parsedAdmin)
      } catch {
        localStorage.removeItem('hub_token')
        localStorage.removeItem('hub_admin')
        setToken(null)
        setAdmin(null)
      }
    }
    setIsLoading(false)
  }, [])

  const entrar = (data: LoginData) => {
    localStorage.setItem('hub_token', data.accessToken)
    localStorage.setItem('hub_admin', JSON.stringify(data.admin))
    localStorage.removeItem(DEVICE_KEY)
    setToken(data.accessToken)
    setAdmin(data.admin)

    if (data.admin.mustChangePassword) {
      router.push('/change-password')
    } else {
      router.push('/dashboard')
    }
  }

  const login = async (email: string, password: string): Promise<LoginChallenge | null> => {
    const { data } = await api.post('/auth/login', { email, password })
    if (data.requires2fa) {
      return {
        method: data.method === 'totp' ? 'totp' : 'email',
        challengeId: data.challengeId,
        emailMasked: data.emailMasked,
        previewCode: data.previewCode,
      }
    }
    entrar(data)
    return null
  }

  const confirmLoginCode = async (challengeId: string, code: string): Promise<TotpSetup | null> => {
    const { data } = await api.post('/auth/login/2fa', { challengeId, code })
    if (data.requiresTotpSetup) return { setupToken: data.setupToken, secret: data.secret, otpauthUrl: data.otpauthUrl }
    entrar(data)
    return null
  }

  const confirmTotp = async (challengeId: string, code: string) => {
    const { data } = await api.post('/auth/login/totp', { challengeId, code })
    entrar(data)
  }

  const setupTotp = async (setupToken: string, code: string) => {
    const { data } = await api.post('/auth/login/totp-setup', { setupToken, code })
    return data as LoginData & { recoveryCodes: string[] }
  }

  const logout = () => {
    localStorage.removeItem('hub_token')
    localStorage.removeItem('hub_admin')
    setToken(null)
    setAdmin(null)
    router.push('/login')
  }

  return (
    <AuthContext.Provider value={{ admin, token, login, confirmLoginCode, confirmTotp, setupTotp, completeLogin: entrar, logout, isLoading, setAdmin }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
