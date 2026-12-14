-- Aplicativo autenticador no login do painel (13/12/2026).
-- Depois da senha, o painel pede os 6 números do Google Authenticator,
-- Microsoft Authenticator, Authy ou 1Password, em todo login.
-- Só colunas novas, todas com padrão: nada existente muda de comportamento.
-- Rollback = DROP das quatro colunas.
-- O segredo fica cifrado (AES-256-GCM, chave derivada do JWT_SECRET);
-- os códigos de recuperação ficam só como hash.

ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_secret          TEXT;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_activated_at    TIMESTAMPTZ;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_last_step       BIGINT NOT NULL DEFAULT 0;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_recovery_hashes TEXT[] NOT NULL DEFAULT '{}';
