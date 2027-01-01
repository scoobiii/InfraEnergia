# GOS3 — Auditoria de Eliminação Total do Firebase (InfraEnergia / OpenInfraMap ONS SIN)

Data: 2027-01-01  
Fase: `GRID_GIS_ONLY`  
Diretriz: **100% open source, gratuito, autohospedado e sem dependência obrigatória de SaaS proprietário.**

---

## 1. Inventário de Remoção do Firebase

Todos os arquivos, dependências e verificações obrigatórias de Firebase foram removidos:

| Item removido | Tipo | Substituição |
| --- | --- | --- |
| `firebase` (`npm`) | Dependência cliente | `better-auth` (`1.7.32`, MIT) via `src/lib/authClient.ts` |
| `@firebase/eslint-plugin-security-rules` (`npm`) | Dependência dev | Gate de CI com `grep` zero-Firebase (`.github/workflows/ci.yml`) |
| `src/lib/firebase.ts` | SDK Auth + Firestore cliente | `src/lib/authClient.ts` + `src/lib/userSessionStore.ts` |
| `src/server/firebaseTokenVerifier.ts` | Verificador JWT RS256 Google | `getAuth().api.getSession()` em `src/server/auth.ts` + `server.ts` |
| `firebase-applet-config.json` | Configuração SaaS Firebase | Variáveis de ambiente (`.env.example`) |
| `firebase-blueprint.json` | Esquema Firestore | `migrations/001_initial_auth_and_session.sql` + `runDomainMigrations()` |
| `firestore.rules` | Regras proprietárias Firestore | Middleware `requireAuthenticatedSession` + consultas filtradas por `owner_id` |
| `eslint.config.mjs` | Lint exclusivo de `firestore.rules` | Removido junto às regras |

Verificação estática executada em `src/`, `server.ts`, `Dockerfile`, `docker-compose.yml`, `.github/` e `package.json`: nenhuma importação ou referência funcional ao Firebase permaneceu no projeto. (Apenas o próprio comando `grep` de bloqueio em `.github/workflows/ci.yml` lista os padrões proibidos.)

---

## 2. Matriz de Substituição e Licenças

| Camada | Antes (proprietário) | Depois (open source, autohospedado) | Licença |
| --- | --- | --- | --- |
| Autenticação & sessões | Firebase Authentication | **Better Auth** (`1.7.32`) | MIT |
| Banco de dados (produção) | Cloud Firestore | **PostgreSQL 17** (`pg 8.23.1`) | PostgreSQL License / MIT |
| Banco de dados (dev / sandbox) | Cloud Firestore | **SQLite WAL** (`node:sqlite` nativo do Node 22+) | Domínio público / MIT |
| E-mail transacional | Firebase Auth Emails | **Postfix SMTP** + **Nodemailer** (`11.4.1`) | IPL 1.0 / MIT-0 |
| Proxy reverso HTTPS | Firebase Hosting / Google Edge | **Caddy** (`deploy/Caddyfile`) | Apache-2.0 |
| Runtime & orquestração | Nuvem proprietária | **Docker Engine + Docker Compose** em Debian | Apache-2.0 |
| OAuth Google | Obrigatório / padrão | **Opcional** (desativado salvo `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`) | Protocolo OAuth 2.0 aberto (provedor externo opcional) |

---

## 3. Decisão Arquitetural: Login Google vs. Conta SINtegre

1. **Autenticação principal:** e-mail e senha via **Better Auth** com hash de senha server-side, cookies `HttpOnly` e banco próprio (funciona **100% sem Google e sem Firebase**).
2. **Google OAuth é estritamente opcional:** o botão de login Google nem aparece na interface enquanto `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` não estiverem definidos no servidor.
3. **Importante — Login Google ≠ Acesso automático ao ONS SINtegre:** autenticar um usuário com uma conta Google que tenha o mesmo e-mail do SINtegre **não** libera as 9 APIs protegidas de `integra.ons.org.br`. O servidor ONS exige autenticação própria (`POST /api/autenticar`) com `ONS_SINTEGRE_USERNAME` e `ONS_SINTEGRE_PASSWORD` configurados exclusivamente no backend.

---

## 4. E-mail Próprio (Postfix SMTP), SPF, DKIM e DMARC

O arquivo `src/server/mailer.ts` usa `nodemailer` diretamente contra o servidor SMTP definido por `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` e `SMTP_FROM`. Sem `SMTP_HOST`, o envio falha explicitamente com `SmtpNotConfiguredError` (nunca simula entrega em log).

Configuração base em `deploy/postfix/main.cf`:
- Restrição contra open relay: `smtpd_relay_restrictions = permit_mynetworks, reject_unauth_destination`.
- TLS oportunista habilitado (`smtp_tls_security_level = may`).
- Em produção com SMTP ativo, `requireEmailVerification` é ligado automaticamente no Better Auth e rotas de escrita (`/api/session/*`) exigem `emailVerified == true`.

Registros DNS recomendados (substitua `SEU_IP` e `SEU_DOMINIO`):

```dns
; SPF — autoriza apenas o IP do seu servidor SMTP
@       IN TXT "v=spf1 ip4:SEU_IP -all"

; DKIM — chave pública gerada pelo OpenDKIM (selector: mail)
mail._domainkey IN TXT "v=DKIM1; k=rsa; p=SUA_CHAVE_PUBLICA_OPENDKIM"

; DMARC — política inicial de quarentena com relatórios
_dmarc  IN TXT "v=DMARC1; p=quarantine; rua=mailto:postmaster@SEU_DOMINIO"

; PTR (rDNS) — configurado no provedor de VPS/IP fixo
; SEU_IP -> mail.SEU_DOMINIO
```

---

## 5. Migrações, Backup e Restauração

### PostgreSQL (produção via `docker-compose.yml`)

```bash
# Aplicar migração versionada
psql "$DATABASE_URL" -f migrations/001_initial_auth_and_session.sql

# Backup consistente
pg_dump --format=custom --file="backup_infraenergia_$(date +%F).dump" "$DATABASE_URL"

# Restauração
pg_restore --clean --if-exists --dbname="$DATABASE_URL" backup_infraenergia_YYYY-MM-DD.dump
```

### SQLite WAL (desenvolvimento local / container único)

```bash
# Backup online seguro (sem interromper WAL)
sqlite3 data/infraenergia.sqlite ".backup 'backup_infraenergia.sqlite'"

# Restauração (com o servidor parado)
cp backup_infraenergia.sqlite data/infraenergia.sqlite
```

### Migração de usuários legados do Firebase

Hashes de senha do Firebase Auth usam `scrypt` customizado com parâmetros do projeto Google Cloud. Ao migrar usuários legados:
1. Exporte lista de e-mails e nomes verificados (sem depender do Firebase em runtime).
2. Importe registros na tabela `"user"` (com `emailVerified` preservado quando aplicável).
3. Dispare fluxo de redefinição de senha via Postfix SMTP (`POST /api/auth/request-password-reset`) para que cada usuário defina sua senha nativa no Better Auth.

---

## 6. Checklist de Segurança Aplicado

- Segredo de sessão (`BETTER_AUTH_SECRET`): mínimo 32 caracteres obrigatório em `NODE_ENV=production` (falha no boot se ausente).
- Queries 100% parametrizadas (`$1, $2...` no PostgreSQL e `?` no SQLite `DatabaseSync`).
- Isolamento estrito por `owner_id`: todas as operações de `user_preferences`, `api_history`, `saved_assets` e `search_history` filtram por `req.verifiedUser.id` obtido da sessão Better Auth.
- Validação de origem (`isSameOriginRequest`) em todas as mutações (`POST`/`PATCH`/`DELETE`) autenticadas por cookie.
- Validação de esquema de URL (`http:`/`https:`) antes de embutir links em e-mails HTML de verificação e redefinição de senha, além de escape HTML completo.
- Cookies `HttpOnly`; em HTTPS (`APP_URL=https://...`), `Secure` e `SameSite=None` para compatibilidade com iframe de preview.
- Proteção contra open relay no Postfix (`reject_unauth_destination`).
- Nenhum segredo em variáveis `VITE_*` nem em código cliente.
- Custos residuais reais de infraestrutura própria: domínio próprio, servidor/VPS Debian com IP fixo (ou IBM Server System x com IP/túnel) e energia/link — zero cobrança por usuário ou dependência de SaaS proprietário.
