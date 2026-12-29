# Deploy em Produção — pagamentos.baselider.com.br

Este guia prepara o Hub Billing para rodar em servidor Linux com Nginx já utilizado por outros sistemas.

## 1) Pré-requisitos do servidor

- Docker e Docker Compose instalados
- Nginx instalado
- Certbot (Let's Encrypt) instalado
- DNS `pagamentos.baselider.com.br` apontando para o IP do servidor
- Portas 80 e 443 liberadas no firewall

## 2) Publicar o projeto

No servidor:

```bash
cd /opt
git clone <repo> central_pagamentos
cd central_pagamentos
cp .env.production.example .env.production
```

Edite `.env.production` com segredos reais.

Obrigatórios:
- `DATABASE_URL` (PostgreSQL externo recomendado)
- `JWT_SECRET`
- `MERCADOPAGO_ACCESS_TOKEN` ou `ASAAS_API_KEY` (conforme gateway ativo)

Exemplo de `DATABASE_URL`:

```text
postgresql://hub_billing:SENHA_FORTE@154.53.48.79:5436/hub_billing
```

Se quiser usar Postgres local no mesmo compose, suba com profile:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production --profile localdb up -d --build
```

## 3) Subir containers de produção

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

Verificação:

```bash
docker ps
curl -sS http://127.0.0.1:3005/api/health
curl -I http://127.0.0.1:3004
```

## 4) Configurar Nginx no domínio

Copie o arquivo de referência:

```bash
sudo cp deploy/nginx/pagamentos.baselider.com.br.conf /etc/nginx/sites-available/pagamentos.baselider.com.br.conf
sudo ln -s /etc/nginx/sites-available/pagamentos.baselider.com.br.conf /etc/nginx/sites-enabled/pagamentos.baselider.com.br.conf
```

Teste e recarregue:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

## 5) Emitir SSL

```bash
sudo certbot --nginx -d pagamentos.baselider.com.br
```

Teste:

```bash
curl -I https://pagamentos.baselider.com.br
```

## 6) Configurações críticas pós-deploy

No painel do Hub Billing:
- Configurar gateway (Access Token e Public Key do Mercado Pago)
- Configurar webhook secret do gateway
- Validar conectividade no menu Configurações

No painel do gateway:
- Webhook Mercado Pago:
  - `https://pagamentos.baselider.com.br/api/v1/webhooks/gateway/mercadopago`
- Webhook Asaas:
  - `https://pagamentos.baselider.com.br/api/v1/webhooks/gateway/asaas`

## 7) Regras para cartão em produção

Tokenização de cartão exige HTTPS. O domínio já precisa estar com SSL válido.

Sem HTTPS, o MercadoPago.js bloqueia com erro de conexão segura.

## Cora (PIX)

A Cora só entra em uso quando um produto tem **Cora** escolhida no método PIX. Certificado e chave privada nunca vão para o painel, o banco ou o git.

1. Na pasta do projeto no servidor, crie as pastas (a API roda como o usuário 100:101):

```bash
mkdir -p secrets/cora/stage secrets/cora/production
```

2. Coloque em cada pasta os arquivos daquele ambiente, com estes nomes: `certificate.pem` e `private-key.key`.

3. Restrinja a leitura à API:

```bash
chown -R 100:101 secrets/cora && chmod -R u=rX,go= secrets/cora
```

4. Recrie só a API para ela enxergar a pasta. Se trocar os arquivos depois, use "Testar conexão", que os relê.
5. No painel, em Configurações → Cora: escolha o ambiente, informe o Client ID, salve, teste a conexão e registre o aviso de pagamento.
6. No mesmo cartão, use "Testar um Pix de R$ 5,00". Ele vai direto à Cora, sem criar pedido no Hub; no ambiente de teste, "Simular pagamento" faz o papel do pagador.
7. Repita os passos 2, 3, 5 e 6 ao passar de teste para produção: cada ambiente tem Client ID, certificado e chave próprios.

O aviso da Cora não tem assinatura; por isso ele nunca libera nada sozinho. O Hub consulta a cobrança na Cora e confere o valor. Uma varredura por minuto cobre avisos perdidos (`CORA_PENDING_SYNC_ENABLED=false` desliga).

## Efí (PIX, sem CPF)

Só entra em uso quando um produto tem **Efí** escolhida no método PIX. O certificado nunca vai para o painel, o banco ou o git.

1. Na Efí: API → Criar aplicação → API Pix, com os escopos `cob.write`, `cob.read`, `payloadlocation.read`, `webhook.write`, `webhook.read`, `gn.pix.evp.write` e `gn.pix.evp.read`.
2. Na Efí: API → Meus Certificados → Novo Certificado. O arquivo `.p12` só pode ser baixado uma vez.
3. No servidor, coloque o arquivo como `secrets/efi/stage/certificado.p12` (teste) ou `secrets/efi/production/certificado.p12` e rode `chown -R 100:101 secrets/efi && chmod -R u=rX,go= secrets/efi`.
4. No painel, em Configurações → Efí: escolha o ambiente, informe Client ID e Client Secret, salve, teste a conexão, escolha a chave Pix, faça o Pix de teste e registre o aviso de pagamento.

No ambiente de teste a Efí paga sozinha as cobranças de até R$ 10,00. O aviso dela nunca libera nada sozinho: o Hub consulta a cobrança e confere o valor. Uma varredura por minuto cobre avisos perdidos (`EFI_PENDING_SYNC_ENABLED=false` desliga).

## Banco Inter (PIX, sem CPF)

Só entra em uso quando um produto tem **Banco Inter** escolhido no método PIX. Existe só em produção: o ambiente de teste do Inter está fora do ar.

1. No Internet Banking PJ: Integrar → Nova integração → API Pix, com os escopos `cob.write`, `cob.read` e `webhook.write`. O Inter analisa o pedido e responde por e-mail.
2. Depois de aprovado: Integrar → Minhas integrações → Ações → Download chave e certificado. O Client ID e o Client Secret aparecem **uma única vez** nessa hora.
3. No servidor, coloque os arquivos como `secrets/inter/certificado.crt` e `secrets/inter/chave.key` e rode `chown -R 100:101 secrets/inter && chmod -R u=rX,go= secrets/inter`.
4. No painel, em Configurações → Banco Inter: informe Client ID, Client Secret e chave Pix, salve, teste a conexão, faça o Pix de teste e registre o aviso de pagamento.

O certificado vale por 1 ano e o "Testar conexão" mostra até quando. Para renovar: Minhas integrações → Renovar, troque os dois arquivos e reinicie a api. O aviso do Inter nunca libera nada sozinho: o Hub consulta a cobrança e confere o valor. Uma varredura por minuto cobre avisos perdidos (`INTER_PENDING_SYNC_ENABLED=false` desliga).

## 8) Rotina de atualização

```bash
cd /opt/central_pagamentos
git pull
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

## 9) Checklist final de go-live

- Healthcheck da API retorna `status: ok`
- Login admin funcionando
- Criação de pedido e checkout PIX funcionando
- Checkout cartão funcionando em HTTPS
- Webhooks chegando no Hub
- Webhooks de saída chegando no sistema satélite
- Logs sem erro crítico (`docker logs`)
