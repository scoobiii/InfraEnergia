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

## Comandos

```bash
npm install
npm run lint     # tsc --noEmit (strict: true)
npm test         # suíte node:test (parsers, sessão, busca, VUC e guards de segurança)
npm run build    # build Vite de produção
npm run dev      # servidor Express + Vite middleware na porta 3000
npm start        # servidor Node.js de produção
```

## Licenciamento e Uso Comercial

- Dados OpenStreetMap: **ODbL** (atribuição obrigatória).
- Estilo OpenInfraMap: **CC BY 4.0**. Para operação comercial de alto volume, configure um pipeline próprio de tiles vetoriais OSM (ex.: Tegola/Protomaps) e geocodificador próprio em vez de depender dos endpoints públicos comunitários.
- Código deste repositório: **MIT** (`LICENSE`).
