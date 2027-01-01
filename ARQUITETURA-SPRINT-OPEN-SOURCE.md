# Arquitetura do sprint — SQLite + CR-SQLite, sem Firebase obrigatório

> Decisão fixada para o sprint do InfraEnergia. Este documento é o registro
> da decisão e o inventário do estado atual; a migração em si roda em
> branch própria (`feat/full-open-source-infrastructure`), via PR, sem
> apagar funcionalidade nem dados antes da validação.

## Decisão (escolha única)

- **Banco:** SQLite.
- **Distribuição/sync:** CR-SQLite (CRDT), local-first / offline-first.
- **Topologia:** mobile, desktop e servidor com bancos locais independentes;
  sincronização bidirecional com reconciliação de alterações.
- **Autenticação:** Better Auth (autohospedado, e-mail/senha como modo
  principal; Google OAuth apenas opcional, nunca obrigatório).
- **Eliminados da arquitetura obrigatória:** PostgreSQL, Firebase e qualquer
  SaaS proprietário (incl. envio de e-mail pago).
- **Não adotar** libSQL, Electric SQL ou PostgreSQL como segunda camada de
  banco neste sprint.

Pré-condição obrigatória antes de implementar o sync: validar a
compatibilidade do CR-SQLite com a versão/runtime SQLite escolhidos em cada
plataforma (servidor Node, desktop e mobile), incluindo disponibilidade de
builds e comportamento de migração de schema sob CRDT. Sem essa prova, o
sync bidirecional não entra.

## Inventário Firebase — uso real hoje (auditado no código)

| Serviço | Onde | Uso real | Destino no sprint |
|---|---|---|---|
| Firebase Auth (Google) | `src/lib/firebase.ts`, `src/App.tsx`, tipos `User` em views | Login Google no front; sessão do usuário | Better Auth (e-mail/senha principal; Google opcional) |
| Firestore | `src/lib/firebase.ts` (`getFirestore`), `src/lib/userSessionStore.ts`, `firestore.rules` | Persistência de sessão/preferências do usuário por `uid` | SQLite local-first (+ CR-SQLite quando validado); regras viram validação no servidor |
| Verificação de ID token | `src/server/firebaseTokenVerifier.ts`, `server.ts` (`REQUIRE_API_AUTH`) | RS256 com certs públicos do Google; protege `/api/mcp`, `/api/vuc/validate`, `/api/assistant/qwen`, probe | Better Auth (sessão/JWT próprio); `REQUIRE_API_AUTH` preservado |
| Config/applet | `firebase-applet-config.json`, `firebase-blueprint.json`, `Dockerfile` (cópia do config) | Credenciais públicas do projeto geradas (AI Studio) | Remover após migração validada; segredos só por env |
| ESLint rules | `eslint.config.mjs`, dep `@firebase/eslint-plugin-security-rules` | Lint de `firestore.rules` no CI | Remover junto com as rules |
| Storage / Functions / Hosting / Analytics / Messaging / Remote Config / App Check / Realtime DB | — | **Nenhum uso no código** (só aparecem como subdeps do pacote `firebase`) | Nada a migrar |

Dependências atuais: `firebase@^13.5.1` e `@firebase/eslint-plugin-security-rules`
em `package.json`. Nenhum banco SQL é usado hoje pelo InfraEnergia (o SQLite
existente é o do `energy-data-br`, serviço separado).

## Consequências práticas para o sprint

1. **Não remover funcionalidades:** login, sessão persistente, isolamento por
   usuário e proteção de APIs continuam existindo — só muda o provedor.
2. **Dados:** preferências/sessões hoje no Firestore precisam de inventário,
   backup e migração com verificação de integridade antes de desativar o
   Firebase. Hashes de senha do Firebase Auth não são presumidos
   compatíveis: exigir redefinição segura de credenciais.
3. **E-mail:** verificação/recuperação via SMTP próprio (Postfix no desenho
   do GOS3), com SPF/DKIM/DMARC; nenhum SaaS de e-mail obrigatório.
4. **Testes reais, sem mock como evidência:** cadastro, login/logout,
   recuperação, verificação de e-mail, sessão/expiração, isolamento,
   funcionamento sem Google e sem Firebase, restart e backup/restore.
5. **Aceite:** nenhum Firebase/SaaS obrigatório, licenças inventariadas e
   compatíveis, build + testes verdes, evidências de execução anexadas.

## Fora de escopo deste registro

A implementação completa do GOS3 (Better Auth, SMTP, migração de dados,
remoção das dependências) é trabalho do sprint seguinte, em branch
`feat/full-open-source-infrastructure` com PR próprio. Este documento não
altera comportamento em runtime.
