# Plano de Testes de Integração e Smoke Automatizados — InfraEnergia

> Escopo: cobrir as rotas do `server.ts` (~2.100 linhas, 0% de teste hoje) e os componentes principais do mapa (`SinMapView.tsx`, 2.240 linhas, e suas views irmãs), que hoje representam ~85% do código sem nenhum teste automatizado.
>
> Princípio (decisão do projeto): **zero mock de rede**. Os testes sobem os serviços reais — `energy-data-br` local (SQLite) e os upstreams oficiais (ONS S3/`apicarga`, ANEEL, ANP, Infra S.A., OpenInfraMap) — e validam contratos e invariantes reais. Mocks só são toleráveis em fronteiras que não existem no código atual (ex.: Firebase Auth externo), e mesmo assim devem ser registrados como dívida explícita.

---

## 1. Estado atual (linha de base)

| Camada | Arquivos | Teste hoje | Cobertura |
|---|---|---|---|
| Lógica pura (`src/utils`, `src/lib`, `src/shared`, `src/server/securityGuards`) | 8 módulos + 8 `.test.ts` | `tsx --test` (Node test runner) | 70–95% por módulo; 90,83% linhas no relatório oficial |
| `server.ts` (rotas HTTP) | 1 arquivo, ~2.100 linhas, 21 rotas `/api/*` | **nenhum** | 0% |
| `src/server/energyDataBrClient.ts` (rede) | 1 arquivo | só funções puras | 70% linhas / 82% branches |
| `src/server/smartSearchService.ts` | 384 linhas | **nenhum** | 0% |
| Front-end React (`App.tsx` + 9 componentes) | ~6.500 linhas | **nenhum** | 0% |
| `harness/openinframap_mcp_bridge.py` | bridge MCP Python | **nenhum** | 0% |

Comandos existentes: `npm test` (suíte pura), `npm run test:coverage`, `npm run lint` (`tsc --noEmit`), `npm run build` (Vite). CI atual: `.github/workflows/ci.yml`.

**Pré-requisito estrutural (bloqueante para a Fase 1):** o `server.ts` não exporta o app Express nem uma função `startServer()` — ele sobe o servidor num bloco top-level no fim do arquivo (`app.listen(PORT || 3000)`). Os testes de integração precisam importar o app sem abrir porta. Refatoração mínima, sem mudar comportamento:

```ts
// server.ts (padrão proposto)
export async function createApp(): Promise<Express> { /* todo o setup atual */ }
export async function startServer(port = Number(process.env.PORT || 3000)) {
  const app = await createApp();
  return app.listen(port, '0.0.0.0', ...);
}
if (process.env.RUN_SERVER !== 'false') { void startServer(); }
```

Os testes importam `createApp()`, sobem em porta efêmera (`app.listen(0)`) e encerram no teardown. Nenhuma rota muda de contrato com isso.

---

## 2. Arquitetura proposta (3 camadas)

```
┌─────────────────────────────────────────────────────────────────┐
│ CAMADA 3 — E2E/SMOKE DE PRODUÇÃO (Playwright, browser real)      │
│ build + NODE_ENV=production + edb real + upstreams reais         │
│ objetivo: a GUI carrega, o mapa monta, as abas respondem         │
├─────────────────────────────────────────────────────────────────┤
│ CAMADA 2 — INTEGRAÇÃO HTTP (node:test + fetch real)              │
│ sobe createApp() em porta efêmera; edb real em :8000 (SQLite tmp)│
│ objetivo: contrato/status/código de erro de cada rota            │
├─────────────────────────────────────────────────────────────────┤
│ CAMADA 1 — PURO (já existe)                                      │
│ parsers, guards, VUC, catálogos — sem rede                       │
└─────────────────────────────────────────────────────────────────┘
```

### 2.1 Ferramental

| Camada | Runner | Por quê |
|---|---|---|
| 2 — Integração | `node:test` + `tsx` (já instalados) + `fetch` nativo | zero dependência nova; mesmo padrão dos testes atuais |
| 2 — Setup/teardown | fixture própria em `tests/helpers/server.ts`: sobe edb (`python3 -m energy_data_br.cli serve --port 0` — ver §6) e o app em portas efêmeras, encerra ambos | isolamento sem mock |
| 3 — E2E | **Playwright** (`@playwright/test`, Chromium) | único que executa MapLibre/WebGL de verdade; roda contra o `dist/` de produção |
| 3 — Smoke rápido (sem browser) | script Node `scripts/smoke.mjs` com `fetch` | gate de 30s em CI antes do Playwright |

### 2.2 Ambientes e dados

- **SQLite temporário** por suíte (`energy-data-br.sqlite` em `mktemp -d`), populado pelo sync real do ONS na Fase 1 (uma vez, com cache do diretório entre execuções locais; no CI, sync fresco). Nunca o DB de produção do workspace.
- **Upstreams reais** (S3 ONS, `apicarga.ons.org.br`, CKAN, ANP WFS, Infra S.A., `openinframap.org`, Photon/Nominatim). Consequência: testes de integração são marcados `@integration` e **excluídos do gate rápido** (mesma convenção já usada no `energy-data-br` com `pytest -m "not integration"`).
- **Segredos:** nenhum. SINtegre/ArcGIS/Qwen/Firebase ficam **não configurados** nos testes — os casos cobrem o comportamento degradado oficial (401/503 tipados), que é o comportamento de produção sem credenciais.

### 2.3 Convenções

- Arquivos: `tests/integration/*.test.ts` (camada 2), `e2e/*.spec.ts` (camada 3), `scripts/smoke.mjs`.
- Scripts npm novos: `test:integration`, `test:smoke`, `test:e2e`, mantendo `npm test` como camada 1 pura e rápida.
- Todo teste de rota asserta **status + código de erro tipado + forma do payload** (campos obrigatórios), nunca valores exatos de upstream (dados vivos mudam).

---

## 3. Camada 2 — Matriz de integração HTTP (por rota)

21 rotas em `server.ts`. Para cada uma: caso feliz (contrato), caso de validação (400), caso de upstream (502 tipado ou degradação oficial).

### 3.1 Rotas sem upstream (determinísticas — gate rápido)

| Rota | Casos | Asserções |
|---|---|---|
| `GET /api/health` | feliz | `ok=true`; `energyDataBr.configured/mode`; `allowedHosts` contém `sig.ons.org.br`; `timestamp` ISO |
| `GET /api/assistant/status` | sem Qwen configurado | `configured=false`, `errorCode=QWEN_UPSTREAM_UNAVAILABLE`, `toolCount>0` |
| `GET /api/ons/apis` | feliz | 12 slugs do catálogo SINtegre presentes |
| `POST /api/ons/apis/:slug/probe` (slug inválido) | 400 `INVALID_API_SLUG`; slug desconhecido → 404 `API_NOT_FOUND` | sem chamar upstream |
| `GET /api/energy-data-br/status` | edb no ar → 200 `ok=true`; edb fora → 502 `ok=false` com `error` | cobre os dois estados (sobe/desliga o fixture) |
| `GET /api/energy-data-br/carga-serie?area=X` | `area` fora de `S/N/NE/SIN/SECO` → 400 `INVALID_QUERY` | validação antes do upstream |
| 404 genérico | `GET /api/inexistente` | 404 `API_ROUTE_NOT_FOUND` (JSON, não HTML) |
| Rate limit | rajada em `/api/health` | 429 após o limite da janela deslizante, com código tipado |
| `POST /api/assistant/qwen` (sem Qwen) | body válido → 503 `QWEN_UPSTREAM_UNAVAILABLE`; body inválido → 400 `INVALID_PROMPT` | degradação oficial, sem simulação |
| Auth (`REQUIRE_API_AUTH=true`) | `POST /api/mcp`, `POST /api/vuc/validate`, `POST /api/assistant/qwen`, probe — sem `Authorization` | 401 tipado nas 4 rotas protegidas |

### 3.2 Rotas ONS/ANEEL (rede real — suíte `@integration`)

| Rota | Casos | Asserções de contrato |
|---|---|---|
| `GET /api/ons/energia-agora` | edb no ar → `dataSource=energy-data-br`; edb fora → `dataSource=ons-live`, `fallbackUsed=true` | `series[]` com `OnsBalancePoint` completo; `latestSin.din_instante` presente; `sourceUrl` do S3 no fallback |
| `GET /api/ons/hidrologia` | idem (EAR) | `earSeries`, `latestEarBySubsystem` (4 subsistemas na data mais recente), `reservoirsGeoJson.features.length > 0` (162 no cadastro real) |
| `GET /api/ons/capacidade-solar` | edb no ar / fora | `ufvUnits>0`, `ufvMw>0`, `totalUnits>=ufvUnits`; no edb, `byState=[]` e `samplePlants=[]` (limitação conhecida asserida, não ignorada) |
| `GET /api/ons/carga?cod_areacarga&days` | áreas `SECO/S/NE/N`; inválida → 400; `days` fora de 1–30 → 400 | `verificada`/`programada` arrays; em `SECO`, sempre ONS ao vivo (384 registros/7d no smoke atual) |
| `GET /api/ons/ckan/packages?q&rows` | feliz; `rows` fora de 1–40 → 400 | `count>0`, pacotes com `name/title` |
| `GET /api/aneel/mmgd-status` | feliz | `ok` booleano, `status` numérico, `latencyMs>=0` |

### 3.3 Rotas geoespaciais e de busca (rede real — `@integration`)

| Rota | Casos | Asserções |
|---|---|---|
| `GET /api/oim/tilejson` | feliz + segunda chamada | `tilejson` presente; `cached=true` na 2ª chamada (TTL 1h) |
| `GET /api/oim/search?q` | `q<2` e `q>100` → 400; feliz | `results` array; `sourceUrl` do typeahead OIM |
| `GET /api/search/smart` | `q` curto → 400 `INVALID_QUERY`; `mode` inválido → 400; feliz com `lat/lon` | payload do `smartSearchService` (cobre o módulo 0% via HTTP) |
| `GET /api/sinmaps/summary` | feliz | `layers`/`tables` com contagens `>0` (SINDAT real) |
| `GET /api/sinmaps/geojson/:layerId` | id inválido → 400 `INVALID_LAYER_ID`; id válido | `FeatureCollection` com `features.length>0` |
| `GET /api/sinmaps/table/:tableId?limit&offset` | id inválido → 400; query inválida → 400 | linhas + total coerentes (`rows<=limit`) |
| `GET /api/etanoldutos/pipelines` | feliz | GeoJSON válido, `features>0` (corredores Infra S.A.) |
| `GET /api/etanoldutos/terminals` | feliz | GeoJSON válido filtrado (terminais de líquido ANP) |
| `GET /api/etanoldutos/plants` | feliz | GeoJSON válido (usinas de etanol ANP) |

### 3.4 Rotas POST pesadas (rede real — `@integration`, lentas)

| Rota | Casos | Asserções |
|---|---|---|
| `POST /api/mcp` | JSON-RPC válido (`tools/list`) → 200; método desconhecido → erro JSON-RPC tipado; body inválido → 400 | `result.tools` contém as ferramentas do grid; formato `-32700/-32600/-32601` conforme o caso |
| `POST /api/vuc/validate` | feliz | `verdict` ∈ {`VUC_PASS`, ...} com `checks[]` não-vazio; HTTP 200 ou 207 conforme o veredito (nunca 500 com upstream são) |

### 3.5 Fixture do edb para a camada 2

Ordem de subida por suíte (uma vez, não por teste):

1. `mktemp -d` → copia/cria SQLite → `sync-cobertura --dataset all` (rede real, ~10s) — ou reutiliza cache local se presente.
2. Sobe o edb em porta efêmera; sobe o app com `ENERGY_DATA_BR_BASE_URL` apontando para ela, `ENERGY_DATA_BR_MODE=hybrid`.
3. Casos de fallback desligam **só o edb** (matam o processo filho) e religam para os casos seguintes.
4. Teardown mata os dois processos; falha de subida = falha de suíte (nunca pular silenciosamente).

---

## 4. Camada 3 — E2E e componentes do mapa (Playwright)

Pré-requisitos: `npm run build` + servidor em `NODE_ENV=production` servindo `dist/` (o caminho real de produção — em dev o Vite middleware mascara erros de build). Porta efêmera via `PORT=0` não é suportada pelo `server.ts` atual (`Number(PORT || 3000)`); usar porta fixa de teste (ex.: 3100) liberada no fixture.

### 4.1 Smoke da aplicação (spec única, roda em todo PR)

| # | Caso | Evidência esperada |
|---|---|---|
| S1 | Carrega `/` | `<title>` e container do mapa presentes; **zero** `pageerror`/`console.error` de rede para `/api/*` |
| S2 | `GET /api/health` no browser | aba de status reflete `energyDataBr.configured=true` (edb do fixture no ar) |
| S3 | Abas principais (`App.tsx`: map, tables, energy, apis, vuc, harness, repos, sessions) | cada aba monta sem erro; `EnergyHydroView` exibe séries de balanço/EAR vindas de `/api/ons/*` |
| S4 | Erro de upstream não quebra a página | com edb desligado **antes** de subir o app, a home carrega e o mapa monta (fallback `ons-live`); o indicador de fonte mostra `ons-live` |

### 4.2 Mapa (`SinMapView.tsx` — 2.240 linhas)

O MapLibre precisa de WebGL: Playwright/Chromium headless suporta via SwiftShader. Asserções vão sobre o **estado observável**, nunca sobre pixels do canvas:

| # | Caso | Como asserir |
|---|---|---|
| M1 | Mapa monta com as fontes OIM | canvas presente; `map.getStyle()` exposto para teste via `window.__sinMap` (ver §6) contém sources `oim-power-src`, `oim-solar-src`, `oim-telecom-src`, `oim-petroleum-src`, `oim-water-src`, `oim-other-pipeline-src` |
| M2 | Camadas SINDAT ao vivo | sources `ons-ac`, `ons-hvdc`, `ons-substations`, `ons-plants`, `ons-reservoirs` registradas após `loadSinmaps()` resolver |
| M3 | Camadas etanol/dutos | sources `etanoldutos-pipelines-src`, `etanoldutos-terminals-src`, `etanoldutos-plants-src` registradas; sem `ethanolError` visível |
| M4 | Filtro de tensão | selecionar `>=220kV` → `map.getFilter('ons-ac-lines')` (ou layer equivalente) contém a expressão `voltage >= 220000` gerada por `buildAcVoltageFilter`; voltar para "todas" remove o filtro |
| M5 | Painéis | abrir/fechar painel de camadas, legenda e importação (`panelOpen`, `legendOpen`, `importOpen`) — visibilidade dos nós DOM |
| M6 | Busca no mapa | digitar `itaipu` → dropdown com resultados de `/api/search/smart`; selecionar → mapa centraliza (centro muda) |
| M7 | Importação CSV/GeoJSON | upload de fixture real pequeno (CSV pt-BR com lat/lon) → camada `user-custom` registrada, `customLayer` com contagem; CSV sem lat/lon → `importError` visível |
| M8 | Clique em feição | clicar num ponto de subestação (coordenada conhecida do SINDAT real) → painel de detalhes com propriedades da feição |
| M9 | Modo escuro/claro e responsivo | troca de tema não quebra o canvas; viewport mobile (390px) monta sem overflow horizontal |

### 4.3 Views secundárias (cobertura mínima de fumaça)

| Componente | Caso |
|---|---|
| `EnergyHydroView` | gráficos de balanço/EAR renderizam com dados reais; sem dados (edb+ONS fora) exibe estado vazio, não tela branca |
| `VucValidationView` | botão "validar" dispara `POST /api/vuc/validate` e exibe veredito + checks |
| `ApiExplorerView` | lista as 12 APIs SINtegre; probe de API pública retorna status |
| `SindatTablesView` | tabela paginada carrega linhas de `/api/sinmaps/table/:id` |
| `QwenHarnessView` | sem Qwen configurado exibe o aviso oficial de indisponibilidade (não simula resposta) |
| `SessionHistoryView` / `ReposView` | montam e listam sem erro de rede `/api/*` |

### 4.4 Acessibilidade e regressão visual (fase 2, opcional)

- `axe-core` via Playwright nas 3 abas principais (mapa, energia, APIs): zero violações `serious/critical`.
- Screenshot comparativo do mapa em zoom fixo (Brasília, z5) com tolerância — só depois que M1–M4 estiverem estáveis; tiles OSM ao vivo mudam, então a tolerância deve ser alta ou o caso fica como relatório, não como gate.

---

## 5. Smoke automatizado rápido (`scripts/smoke.mjs`)

Gate de ~30s, sem browser, executável localmente e no CI. Sobe edb + app (produção), executa a lista, imprime tabela `rota → status → dataSource → ms` e sai com código ≠ 0 na primeira falha.

```bash
node scripts/smoke.mjs            # sobe os dois serviços, testa, derruba
node scripts/smoke.mjs --keep-up  # deixa no ar para depuração (portas 8000/3100)
```

Sequência mínima:

1. `GET /api/health` → `ok` e `energyDataBr.configured`.
2. `GET /api/energy-data-br/status` → `ok=true`.
3. `GET /api/ons/energia-agora` → `dataSource=energy-data-br`, `series.length>0`.
4. `GET /api/ons/hidrologia` → `earSeries.length>0`, reservatórios `>0`.
5. `GET /api/ons/capacidade-solar` → `ufvUnits>0`.
6. `GET /api/ons/carga?cod_areacarga=SECO&days=2` → `verificada.length>0` (fallback ONS).
7. `GET /api/ons/ckan/packages?rows=5` → `count>0`.
8. `GET /api/sinmaps/summary` → camadas `>0`.
9. `GET /api/oim/tilejson` → `tilejson` presente.
10. Derruba o edb → repete 3 → `dataSource=ons-live` e `fallbackUsed=true`.
11. `GET /api/rota-que-nao-existe` → 404 `API_ROUTE_NOT_FOUND`.

---

## 6. Ajustes de código necessários (pré-requisitos)

| # | Ajuste | Motivo | Risco |
|---|---|---|---|
| A1 | Exportar `createApp()`/`startServer()` no `server.ts` (§1), sem mudar rotas | importar o app nos testes de integração | baixo — refactor mecânico, coberto pelo smoke atual |
| A2 | `ENERGY_DATA_BR` no edb aceitar porta `0` e reportar a porta efetiva (ou fixture escolhe porta livre via `socket` antes) | fixture em porta efêmera | baixo |
| A3 | Expor a instância do MapLibre em `window.__sinMap` **somente** com `import.meta.env.DEV` ou flag `?test=1` | asserções M1–M4/M8 no Playwright | baixo — guardado por ambiente, removível depois |
| A4 | `data-testid` nos nós-chave: canvas do mapa, botões de painel/legenda/importar, input de busca, dropdown, seletor de tensão, abas do `App.tsx` | seletores estáveis no E2E (sem depender de classe CSS) | baixo |
| A5 | Script `test:integration`/`test:smoke`/`test:e2e` no `package.json` + jobs no `.github/workflows/ci.yml` (camada 1 rápida em todo PR; integração diária/agendada; E2E em PR) | automação contínua | baixo |

Nenhum ajuste muda contrato HTTP ou comportamento visível ao usuário.

---

## 7. Ordem de implementação e critérios de aceite

| Fase | Entrega | Critério de aceite |
|---|---|---|
| **0** | A1 (`createApp`) + fixture `tests/helpers/server.ts` + `GET /api/health` e 404 de integração | `npm run test:integration` verde com 2 casos; `npm test` continua 50/50 |
| **1** | Matriz §3.1 (determinísticas) + §3.2/3.3 (rede real, marcadas `@integration`) | ✅ **CONCLUÍDA** — 49 testes de integração (24 rápidos + rede real) cobrindo as 21 rotas; `server.ts` 72,85% linhas / 90% funções no relatório de cobertura |
| **2** | `scripts/smoke.mjs` (§5) + job no CI | ✅ **CONCLUÍDA (antecipada)** — `npm run test:smoke` 11/11 em ~25s, com job no CI; falha se o fallback sumir (app novo sem cache após derrubar o edb) |
| **3** | Playwright: S1–S4 + M1–M8 + views §4.3 (A3/A4 incluídos) | E2E verde 2 execuções consecutivas (sem flakiness); zero `pageerror` |
| **4** | Axe (§4.4) + cobertura-alvo do `server.ts` ≥ 70% linhas nas rotas `/api/ons/*` e `/api/energy-data-br/*`; `smartSearchService.ts` ≥ 80% via rota | metas medidas pelo relatório, não declaradas |

### Fora de escopo deste plano

- Testes do `energy-data-br` além do fixture (o edb tem suíte própria: 28 rápidos + 6 de integração real).
- Teste de carga/performance (as rotas já têm rate limit; medir vazão é outro plano).
- Cobertura do front-end além do mapa e fumaça das views (componentes puros novos entram na camada 1 conforme surgirem).

### Riscos conhecidos

- **Upstreams ao vivo mudam** (dados, latência, indisponibilidade temporária): casos `@integration` asserem forma e invariantes, nunca valores exatos; uma falha de upstream vira `xfail` revisável, não gate quebrado permanente.
- **WebGL headless**: se o CI não tiver GPU/SwiftShader funcional, M1–M9 degradam para asserções de DOM/rede (sources registradas via `__sinMap` exigem o mapa montado — se o WebGL falhar, o caso deve falhar alto, não ser pulado).
- **Ordem de teardown**: edb e app são processos filhos; o fixture precisa matar a árvore inteira (grupo de processos) para não vazar portas entre execuções.
