# OpenInfraMap ONS SIN

Plataforma geoespacial e técnica integrando **vector tiles do OpenInfraMap**, camadas ao vivo do **ONS SINmaps / SINDAT**, séries oficiais de **Carga, Energia e Hidrologia** (ONS AWS Open Data / `apicarga.ons.org.br`), **Solar FV centralizada vs. ANEEL MMGD**, validação auditável **VUC (SHA-256 canônico)**, protocolo **MCP JSON-RPC 2.0** (`POST /api/mcp`) e **Harness Python 3.11+**.

## Principais Recursos

- **Mapa 3D SIN & Infraestrutura Global:** MapLibre GL JS com 6 fontes vetoriais PBF OpenInfraMap, NASA Black Marble 2024, camadas SINDAT (`MAP_FT/{0..3}`), filtro por nível de tensão, inspetor de atributos e importação local CSV/GeoJSON (até 10.000 feições).
- **Busca Inteligente Global em conformidade com OSMF:**
  - *Autocomplete* em tempo real via **OpenInfraMap Typeahead + Photon (Komoot) + SINmaps local** (sem disparar Nominatim enquanto o usuário digita).
  - *Submit explícito* (`Enter` ou `+ Nominatim`) consulta **Nominatim OSM** via fila serial global de **1 req/s** com cache LRU de 30 minutos e `User-Agent` descritivo.
- **Equipamentos SINDAT, Carga & Hidro e Explorer das 12 APIs ONS-SINtegre:** 3 APIs públicas ao vivo e 9 protegidas via JWT (retornam `401 SINTEGRE_CREDENTIALS_REQUIRED` quando ausentes, sem simulação).
- **Validação VUC Auditável:** digest **SHA-256 canônico** com botão de cópia e exportação **JSON** e **CSV** (com sanitização contra injeção de fórmula).
- **Segurança & Confiabilidade no Servidor:**
  - Allowlist HTTPS estrita (`ALLOWED_UPSTREAM_HOSTS`), bloqueio de IPs privados/loopback/metadados e revalidação manual de redirecionamentos.
  - Cache **LRU + TTL** limitado (`256` entradas).
  - **Rate limiting** por IP em janela deslizante para `/api/*`, buscas e probes pesados.
  - Verificação opcional de **Firebase Auth ID Token (RS256)** no backend via `REQUIRE_API_AUTH=true`.
  - Regras **Cloud Firestore** isoladas por `uid` (`firestore.rules`).

## Variáveis de Ambiente

Copie `.env.example` para `.env` e configure apenas o necessário:

- `ONS_SINTEGRE_USERNAME` / `ONS_SINTEGRE_PASSWORD` *(opcional)*: habilita as 9 APIs protegidas de `integra.ons.org.br`.
- `ONS_ARCGIS_TOKEN` *(opcional)*: pastas ArcGIS restritas.
- `QWEN_API_URL` / `QWEN_MODEL` / `QWEN_API_KEY` *(opcional)*: servidor OpenAI-compatible para o assistente técnico.
- `NOMINATIM_USER_AGENT` *(opcional)*: identificador customizado para consultas explícitas no Nominatim.
- `REQUIRE_API_AUTH` *(opcional, default `false`)*: quando `true`, exige token `Authorization: Bearer <Firebase ID Token>` em `/api/mcp`, `/api/vuc/validate`, `/api/assistant/qwen` e `/api/ons/apis/:slug/probe`.
- `ENERGY_DATA_BR_BASE_URL` / `ENERGY_DATA_BR_MODE` / `ENERGY_DATA_BR_TOKEN` / `ENERGY_DATA_BR_TIMEOUT_MS` *(opcionais)*: fonte híbrida energy-data-br (histórico/cobertura) com fallback ONS ao vivo — ver seção abaixo.

## Fonte de dados híbrida: energy-data-br + ONS ao vivo

O servidor tenta primeiro o serviço local **energy-data-br** (ETL Python/SQLite, histórico e cobertura) e, em caso de falha, resposta vazia ou modo `direct`, cai automaticamente para as fontes **ONS ao vivo** atuais (S3 Open Data e `apicarga.ons.org.br`), sem mudar os contratos JSON existentes. Cada resposta de `/api/ons/carga`, `/api/ons/energia-agora`, `/api/ons/hidrologia` e `/api/ons/capacidade-solar` traz `dataSource` (`energy-data-br` ou `ons-live`), `asOf`, `sourceUrl`/`earSourceUrl` e `fallbackUsed` (com `fallbackReason` quando aplicável).

Variáveis (ver `.env.example`):

- `ENERGY_DATA_BR_BASE_URL` *(default `http://127.0.0.1:8000`)*: HTTP só é aceito em loopback; fora dele exige HTTPS, sem credenciais na URL.
- `ENERGY_DATA_BR_MODE`: `hybrid` (default, tenta o energy-data-br e cai para o ONS), `energy-data-br` (nunca cai para o ONS) ou `direct` (só ONS ao vivo).
- `ENERGY_DATA_BR_TOKEN` *(opcional)*: Bearer enviado ao upstream.
- `ENERGY_DATA_BR_TIMEOUT_MS` *(default `8000`)*.

Rotas novas: `GET /api/energy-data-br/status` (saúde/latência do upstream; o bloco `energyDataBr` também aparece em `/api/health`), `GET /api/energy-data-br/carga-serie?area=S&inicio=AAAA-MM-DD&fim=AAAA-MM-DD` e `GET /api/energy-data-br/capacidade`.

Limitações atuais do upstream: a série de carga histórica (`ons_carga`) pode estar vazia em instalações novas — nesse caso `/api/ons/carga` usa o ONS ao vivo; os reservatórios GeoJSON continuam vindo do ONS (o energy-data-br guarda apenas agregados por subsistema); `byState`/`samplePlants` da capacidade solar ficam vazios na fonte energy-data-br (cobertura sem UF/usina individual).

## Comandos

```bash
npm install
npm run lint     # tsc --noEmit (strict: true)
npm test         # suíte node:test (parsers, sessão, busca, VUC e guards de segurança)
npm run build    # build Vite de produção
npm run dev      # servidor Express + Vite middleware na porta 3000
npm start        # servidor Node.js de produção
```

## Testes

```bash
npm test                          # camada 1: lógica pura (50 testes)
npm run test:integration:fast     # camada 2 rápida: rotas determinísticas + auth (24 testes)
npm run test:integration          # camada 2 completa: + ONS/ANEEL/geo ao vivo (49 testes, rede real)
npm run test:smoke                # smoke pós-deploy: edb real + fallback ons-live (11 verificações, ~25s)
```

Zero mock de rede: os testes de integração sobem o app real (`createApp()` em porta efêmera) e o `energy-data-br` real (cópia temporária do SQLite em porta efêmera) e exercitam os upstreams oficiais ao vivo — ONS (S3, apicarga, CKAN), ANEEL, SINDAT/ArcGIS, Infra S.A., ANP e OpenInfraMap. Asserções de contrato/invariantes (status, código tipado, forma), nunca valores exatos de upstream. Ver `PLANO-DE-TESTES-INTEGRACAO-SMOKE.md`.

## Licenciamento e Uso Comercial

- Dados OpenStreetMap: **ODbL** (atribuição obrigatória).
- Estilo OpenInfraMap: **CC BY 4.0**. Para operação comercial de alto volume, configure um pipeline próprio de tiles vetoriais OSM (ex.: Tegola/Protomaps) e geocodificador próprio em vez de depender dos endpoints públicos comunitários.
- Código deste repositório: **MIT** (`LICENSE`).
