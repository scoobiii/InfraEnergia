import type { Feature, FeatureCollection, Geometry, LineString, MultiLineString, Point } from 'geojson';

export type EthanolPipelineRole =
  | 'corredor_logum_osbra'
  | 'integracao_transpetro'
  | 'ramal_metropolitano_sp';

export type EthanolTerminalRole =
  | 'logum_terminal'
  | 'transpetro_maritimo'
  | 'transpetro_terrestre';

export interface LogumAcquisitionInstallment {
  label: string;
  amountMillionBrl: number;
}

/**
 * Fatos públicos divulgados pela Petrobras na celebração do acordo de aquisição
 * dos 70% restantes da Logum Logística S.A. (sujeito à aprovação do CADE).
 */
export const LOGUM_DEAL_FACTS = {
  company: 'Logum Logística S.A.',
  headquarters: 'Rio de Janeiro (RJ)',
  acquirer: 'Petrobras',
  currentPetrobrasStakePct: 30,
  acquiredStakePct: 70,
  sellers: [
    { name: 'Raízen Energia S.A.', stakePct: 30 },
    { name: 'Copersucar S.A.', stakePct: 30 },
    { name: 'Uniduto Logística S.A.', stakePct: 10 },
  ],
  totalPriceMillionBrl: 620,
  installments: [
    { label: 'Fechamento (closing)', amountMillionBrl: 300 },
    { label: 'Após 12 meses', amountMillionBrl: 160 },
    { label: 'Após 24 meses', amountMillionBrl: 160 },
  ] as readonly LogumAcquisitionInstallment[],
  declaredNetworkLengthKmMin: 1000,
  harvest2025_2026VolumeMillionM3: 5,
  trucksRemovedPerMillionM3PerYear: 80,
  statusLabel: 'Sujeito a condições precedentes e aprovação do CADE',
} as const;

export const ETHANOL_COLORS = {
  corridorLogum: '#10b981',
  transpetroIntegration: '#14b8a6',
  urbanBranch: '#a3e635',
  terminalLogum: '#059669',
  terminalTranspetro: '#06b6d4',
  terminalMaritime: '#38bdf8',
  ethanolPlant: '#f59e0b',
} as const;

/**
 * IDs oficiais em geo.infrasa.gov.br/server/rest/services/Oleoduto/FeatureServer/0
 * que compõem a faixa dutoviária integrada Logum / Sistema Petrobras (Transpetro)
 * entre Uberaba (MG), Ribeirão Preto (SP), Paulínia (SP), Grande SP, Vale do Paraíba,
 * Duque de Caxias (RJ) e Ilha D'Água (RJ).
 *
 * Nota de proveniência: o traçado proprietário interno da Logum não é publicado
 * separadamente em dados abertos federais; usamos exclusivamente geometria oficial
 * pública da Infra S.A./ONTL e terminais/usinas oficiais da ANP.
 */
export const LOGUM_CORRIDOR_PIPELINE_IDS: readonly number[] = [
  60, // OSBRA — Uberaba (MG) <-> Ribeirão Preto (SP)
  59, // OSBRA — Ribeirão Preto (SP) <-> Paulínia (SP)
  65, // OPASA — Paulínia (SP) <-> Barueri (SP)
  5,  // Ramal metropolitano — Barueri <-> São Caetano do Sul (SP)
  76, // Ramal metropolitano — São Caetano do Sul <-> Guarulhos (SP)
  22, // OSPLAN — Paulínia (SP) <-> Guararema (SP)
  6,  // OSVAT 16 — Guarulhos <-> Suzano (SP)
  69, // OSVAT GG22 — Suzano <-> Guararema (SP)
  70, // OSRIO — Guararema <-> São José dos Campos (SP)
  77, // OSRIO — São José dos Campos (SP) <-> Resende (RJ)
  67, // OSRIO — Resende <-> Volta Redonda / Piraí (RJ)
  68, // OSVOL — Volta Redonda <-> Japeri / Duque de Caxias (RJ)
  74, // Orbig — Itaguaí <-> Duque de Caxias (TECAM/REDUC)
  15, // ORBEL 2 — Conexão Duque de Caxias / REDUC (RJ)
];

export const LOGUM_CORRIDOR_MUNICIPALITIES: readonly string[] = [
  'UBERABA',
  'RIBEIRÃO PRETO',
  'RIBEIRAO PRETO',
  'PAULÍNIA',
  'PAULINIA',
  'BARUERI',
  'GUARULHOS',
  'SÃO CAETANO DO SUL',
  'SAO CAETANO DO SUL',
  'SÃO JOSÉ DOS CAMPOS',
  'SAO JOSE DOS CAMPOS',
  'DUQUE DE CAXIAS',
  'RIO DE JANEIRO',
];

export const INFRASA_OLEODUTO_QUERY_URL =
  'https://geo.infrasa.gov.br/server/rest/services/Oleoduto/FeatureServer/0/query';

export const ANP_WFS_URL = 'https://gishub.anp.gov.br/geoserver/wfs';

export function buildInfrasaCorridorQueryUrl(): string {
  const params = new URLSearchParams({
    where: `objectid_1 IN (${LOGUM_CORRIDOR_PIPELINE_IDS.join(',')})`,
    outFields: 'objectid_1,nmoleoduto,nmpropriet,shape_leng',
    outSR: '4326',
    maxAllowableOffset: '0.0005',
    geometryPrecision: '5',
    returnGeometry: 'true',
    f: 'geojson',
  });
  return `${INFRASA_OLEODUTO_QUERY_URL}?${params.toString()}`;
}

export function buildAnpWfsFeatureUrl(
  typeName: 'BD_ANP:TERMINAISLIQ' | 'BD_ANP:USINAS_DE_ETANOL',
  maxCount = 1000
): string {
  const params = new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeName,
    outputFormat: 'application/json',
    count: String(maxCount),
    srsName: 'EPSG:4326',
  });
  return `${ANP_WFS_URL}?${params.toString()}`;
}

export function classifyCorridorPipeline(
  objectId: number,
  rawName: string | null | undefined
): EthanolPipelineRole {
  if (objectId === 5 || objectId === 76) {
    return 'ramal_metropolitano_sp';
  }
  const normalized = (rawName ?? '').trim().toUpperCase();
  if (objectId === 59 || objectId === 60 || normalized.includes('OSBRA')) {
    return 'corredor_logum_osbra';
  }
  return 'integracao_transpetro';
}

export function isCorridorTerminal(properties: Record<string, unknown>): boolean {
  const company = String(properties.EMPRESA ?? '').toUpperCase();
  const state = String(properties.ESTADO ?? '').toUpperCase();
  const municipality = String(properties.MUNICIPIO ?? '').toUpperCase();
  if (company.includes('LOGUM')) {
    return true;
  }
  if (company.includes('TRANSPETRO') && ['SP', 'MG', 'RJ'].includes(state)) {
    return LOGUM_CORRIDOR_MUNICIPALITIES.some((m) => municipality.includes(m));
  }
  return false;
}

export function classifyEthanolTerminalRole(
  company: string | null | undefined,
  terminalType: string | null | undefined
): EthanolTerminalRole {
  if ((company ?? '').toUpperCase().includes('LOGUM')) {
    return 'logum_terminal';
  }
  if ((terminalType ?? '').trim().toUpperCase() === 'M') {
    return 'transpetro_maritimo';
  }
  return 'transpetro_terrestre';
}

export function computeEthanolTrucksAvoidedPerDay(volumeMillionM3PerYear: number): number {
  if (!Number.isFinite(volumeMillionM3PerYear) || volumeMillionM3PerYear <= 0) {
    return 0;
  }
  return Math.round(volumeMillionM3PerYear * LOGUM_DEAL_FACTS.trucksRemovedPerMillionM3PerYear);
}

export function computeAcquisitionPaymentTotal(
  installments: readonly LogumAcquisitionInstallment[]
): number {
  return installments.reduce((sum, item) => sum + item.amountMillionBrl, 0);
}

function haversineKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateGeometryLengthKm(geometry: Geometry | null | undefined): number {
  if (!geometry) return 0;
  const sumCoords = (coords: number[][]): number => {
    let total = 0;
    for (let i = 1; i < coords.length; i += 1) {
      const prev = coords[i - 1];
      const curr = coords[i];
      total += haversineKm(prev[0], prev[1], curr[0], curr[1]);
    }
    return total;
  };
  if (geometry.type === 'LineString') {
    return sumCoords((geometry as LineString).coordinates);
  }
  if (geometry.type === 'MultiLineString') {
    return (geometry as MultiLineString).coordinates.reduce(
      (sum, part) => sum + sumCoords(part),
      0
    );
  }
  return 0;
}

export interface EthanolNetworkSummary {
  pipelineSegments: number;
  pipelineLengthKm: number;
  terminalCount: number;
  logumTerminalCount: number;
  totalTerminalCapacityM3: number;
  ethanolPlantCount: number;
  totalHydratedM3PerDay: number;
  totalAnhydrousM3PerDay: number;
}

export function computeEthanolNetworkSummary(
  pipelines: FeatureCollection | null,
  terminals: FeatureCollection<Point> | null,
  plants: FeatureCollection<Point> | null
): EthanolNetworkSummary {
  const pipelineFeatures = pipelines?.features ?? [];
  const terminalFeatures = terminals?.features ?? [];
  const plantFeatures = plants?.features ?? [];

  const pipelineLengthKm = pipelineFeatures.reduce(
    (sum, feat) => sum + estimateGeometryLengthKm(feat.geometry),
    0
  );

  let logumTerminalCount = 0;
  let totalTerminalCapacityM3 = 0;
  for (const feat of terminalFeatures) {
    const props = (feat.properties ?? {}) as Record<string, unknown>;
    if (String(props.EMPRESA ?? '').toUpperCase().includes('LOGUM')) {
      logumTerminalCount += 1;
    }
    const cap = Number(props.CAP_M3 ?? 0);
    if (Number.isFinite(cap) && cap > 0) {
      totalTerminalCapacityM3 += cap;
    }
  }

  let totalHydratedM3PerDay = 0;
  let totalAnhydrousM3PerDay = 0;
  for (const feat of plantFeatures) {
    const props = (feat.properties ?? {}) as Record<string, unknown>;
    const cph = Number(props.CPH_M3_DIA ?? 0);
    const cpa = Number(props.CPA_M3_DIA ?? 0);
    if (Number.isFinite(cph) && cph > 0) totalHydratedM3PerDay += cph;
    if (Number.isFinite(cpa) && cpa > 0) totalAnhydrousM3PerDay += cpa;
  }

  return {
    pipelineSegments: pipelineFeatures.length,
    pipelineLengthKm: Math.round(pipelineLengthKm * 10) / 10,
    terminalCount: terminalFeatures.length,
    logumTerminalCount,
    totalTerminalCapacityM3: Math.round(totalTerminalCapacityM3),
    ethanolPlantCount: plantFeatures.length,
    totalHydratedM3PerDay: Math.round(totalHydratedM3PerDay),
    totalAnhydrousM3PerDay: Math.round(totalAnhydrousM3PerDay),
  };
}

export function enrichCorridorPipelineFeature(feature: Feature): Feature {
  const props = { ...(feature.properties ?? {}) } as Record<string, unknown>;
  const objectId = Number(props.objectid_1 ?? 0);
  const rawName = String(props.nmoleoduto ?? '').trim() || 'Ramal Integrado SP';
  const role = classifyCorridorPipeline(objectId, rawName);
  const lengthKm = Math.round(estimateGeometryLengthKm(feature.geometry) * 10) / 10;
  return {
    ...feature,
    properties: {
      ...props,
      nmoleoduto: rawName,
      corridor_role: role,
      length_km: lengthKm,
      data_source: 'Infra S.A. / ONTL — Oleoduto (faixa integrada Logum/Transpetro)',
    },
  };
}

export function enrichEthanolTerminalFeature(feature: Feature<Point>): Feature<Point> {
  const props = { ...(feature.properties ?? {}) } as Record<string, unknown>;
  const role = classifyEthanolTerminalRole(
    String(props.EMPRESA ?? ''),
    String(props.TIPO ?? '')
  );
  return {
    ...feature,
    properties: {
      ...props,
      terminal_role: role,
      data_source: 'ANP GeoServer WFS — BD_ANP:TERMINAISLIQ',
    },
  };
}
