import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeatureCollection, Point } from 'geojson';
import {
  ETHANOL_COLORS,
  LOGUM_CORRIDOR_PIPELINE_IDS,
  LOGUM_DEAL_FACTS,
  buildAnpWfsFeatureUrl,
  buildInfrasaCorridorQueryUrl,
  classifyCorridorPipeline,
  classifyEthanolTerminalRole,
  computeAcquisitionPaymentTotal,
  computeEthanolNetworkSummary,
  computeEthanolTrucksAvoidedPerDay,
  enrichCorridorPipelineFeature,
  enrichEthanolTerminalFeature,
  estimateGeometryLengthKm,
  isCorridorTerminal,
} from './etanolDutosCatalog';

test('LOGUM_DEAL_FACTS installment sum equals R$ 620 million and seller stakes equal 70%', () => {
  assert.equal(computeAcquisitionPaymentTotal(LOGUM_DEAL_FACTS.installments), 620);
  const sellerTotal = LOGUM_DEAL_FACTS.sellers.reduce((s, item) => s + item.stakePct, 0);
  assert.equal(sellerTotal, LOGUM_DEAL_FACTS.acquiredStakePct);
  assert.equal(
    LOGUM_DEAL_FACTS.currentPetrobrasStakePct + sellerTotal,
    100
  );
  assert.ok(ETHANOL_COLORS.corridorLogum.startsWith('#'));
});

test('computeEthanolTrucksAvoidedPerDay handles valid, zero, negative, and NaN inputs', () => {
  assert.equal(computeEthanolTrucksAvoidedPerDay(1), 80);
  assert.equal(computeEthanolTrucksAvoidedPerDay(5), 400);
  assert.equal(computeEthanolTrucksAvoidedPerDay(0), 0);
  assert.equal(computeEthanolTrucksAvoidedPerDay(-3), 0);
  assert.equal(computeEthanolTrucksAvoidedPerDay(Number.NaN), 0);
});

test('buildInfrasaCorridorQueryUrl and buildAnpWfsFeatureUrl build HTTPS URLs with exact params', () => {
  const infrasa = new URL(buildInfrasaCorridorQueryUrl());
  assert.equal(infrasa.hostname, 'geo.infrasa.gov.br');
  assert.equal(infrasa.searchParams.get('f'), 'geojson');
  assert.equal(infrasa.searchParams.get('outSR'), '4326');
  assert.ok(
    infrasa.searchParams.get('where')?.includes(String(LOGUM_CORRIDOR_PIPELINE_IDS[0]))
  );

  const termUrl = new URL(buildAnpWfsFeatureUrl('BD_ANP:TERMINAISLIQ'));
  assert.equal(termUrl.hostname, 'gishub.anp.gov.br');
  assert.equal(termUrl.searchParams.get('typeName'), 'BD_ANP:TERMINAISLIQ');
  assert.equal(termUrl.searchParams.get('count'), '1000');

  const plantUrl = new URL(buildAnpWfsFeatureUrl('BD_ANP:USINAS_DE_ETANOL', 500));
  assert.equal(plantUrl.searchParams.get('count'), '500');
});

test('classifyCorridorPipeline separates OSBRA trunk, SP urban branches, and Transpetro links', () => {
  assert.equal(classifyCorridorPipeline(5, 'Sem denominação'), 'ramal_metropolitano_sp');
  assert.equal(classifyCorridorPipeline(76, null), 'ramal_metropolitano_sp');
  assert.equal(classifyCorridorPipeline(60, 'OSBRA'), 'corredor_logum_osbra');
  assert.equal(classifyCorridorPipeline(999, 'osbra trecho'), 'corredor_logum_osbra');
  assert.equal(classifyCorridorPipeline(65, 'OPASA'), 'integracao_transpetro');
  assert.equal(classifyCorridorPipeline(15, undefined), 'integracao_transpetro');
});

test('isCorridorTerminal and classifyEthanolTerminalRole cover Logum, maritime, and terrestrial hubs', () => {
  assert.equal(isCorridorTerminal({ EMPRESA: 'LOGUM LOGÍSTICA S.A.' }), true);
  assert.equal(
    isCorridorTerminal({
      EMPRESA: 'PETROBRAS TRANSPORTE S.A. - TRANSPETRO',
      ESTADO: 'RJ',
      MUNICIPIO: 'DUQUE DE CAXIAS',
    }),
    true
  );
  assert.equal(
    isCorridorTerminal({
      EMPRESA: 'PETROBRAS TRANSPORTE S.A. - TRANSPETRO',
      ESTADO: 'RS',
      MUNICIPIO: 'CANOAS',
    }),
    false
  );
  assert.equal(isCorridorTerminal({ EMPRESA: 'OUTRA DISTRIBUIDORA' }), false);

  assert.equal(classifyEthanolTerminalRole('LOGUM LOGÍSTICA S.A.', 'T'), 'logum_terminal');
  assert.equal(classifyEthanolTerminalRole('TRANSPETRO', 'M'), 'transpetro_maritimo');
  assert.equal(classifyEthanolTerminalRole('TRANSPETRO', 'T'), 'transpetro_terrestre');
  assert.equal(classifyEthanolTerminalRole(null, undefined), 'transpetro_terrestre');
});

test('estimateGeometryLengthKm computes Haversine distances for LineString, MultiLineString, and empty/point', () => {
  assert.equal(estimateGeometryLengthKm(null), 0);
  assert.equal(
    estimateGeometryLengthKm({ type: 'Point', coordinates: [-47.88, -21.14] }),
    0
  );
  // Roughly 1 degree latitude ~= 111.19 km
  const single = estimateGeometryLengthKm({
    type: 'LineString',
    coordinates: [
      [-47.88, -21.0],
      [-47.88, -22.0],
    ],
  });
  assert.ok(single > 110 && single < 112.5);

  const multi = estimateGeometryLengthKm({
    type: 'MultiLineString',
    coordinates: [
      [
        [-47.88, -21.0],
        [-47.88, -22.0],
      ],
      [
        [-47.88, -22.0],
        [-47.88, -23.0],
      ],
    ],
  });
  assert.ok(multi > 220 && multi < 225);
});

test('enrich helpers and computeEthanolNetworkSummary aggregate pipelines, terminals, and plants', () => {
  const enrichedLine = enrichCorridorPipelineFeature({
    type: 'Feature',
    properties: { objectid_1: 60, nmoleoduto: 'OSBRA' },
    geometry: {
      type: 'LineString',
      coordinates: [
        [-47.9, -20.0],
        [-47.9, -21.0],
      ],
    },
  });
  assert.equal(enrichedLine.properties?.corridor_role, 'corredor_logum_osbra');
  assert.ok(Number(enrichedLine.properties?.length_km) > 110);

  const fallbackNamedLine = enrichCorridorPipelineFeature({
    type: 'Feature',
    properties: undefined as unknown as Record<string, unknown>,
    geometry: {
      type: 'LineString',
      coordinates: [[-46.5, -23.5]],
    },
  });
  assert.equal(fallbackNamedLine.properties?.nmoleoduto, 'Ramal Integrado SP');

  const enrichedTerminal = enrichEthanolTerminalFeature({
    type: 'Feature',
    properties: { EMPRESA: 'LOGUM LOGÍSTICA S.A.', TIPO: 'T', CAP_M3: 60577 },
    geometry: { type: 'Point', coordinates: [-47.88, -21.14] },
  });
  assert.equal(enrichedTerminal.properties?.terminal_role, 'logum_terminal');

  const fallbackTerminal = enrichEthanolTerminalFeature({
    type: 'Feature',
    properties: undefined as unknown as Record<string, unknown>,
    geometry: { type: 'Point', coordinates: [-46.5, -23.5] },
  });
  assert.equal(fallbackTerminal.properties?.terminal_role, 'transpetro_terrestre');

  const pipelines: FeatureCollection = { type: 'FeatureCollection', features: [enrichedLine] };
  const terminals: FeatureCollection<Point> = {
    type: 'FeatureCollection',
    features: [
      enrichedTerminal,
      {
        type: 'Feature',
        properties: { EMPRESA: 'TRANSPETRO', CAP_M3: 165066 },
        geometry: { type: 'Point', coordinates: [-43.16, -22.81] },
      },
      {
        type: 'Feature',
        properties: undefined as unknown as Record<string, unknown>,
        geometry: { type: 'Point', coordinates: [-46.5, -23.5] },
      },
    ],
  };
  const plants: FeatureCollection<Point> = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { CPH_M3_DIA: 500, CPA_M3_DIA: 250 },
        geometry: { type: 'Point', coordinates: [-48.0, -21.0] },
      },
      {
        type: 'Feature',
        properties: undefined as unknown as Record<string, unknown>,
        geometry: { type: 'Point', coordinates: [-48.1, -21.2] },
      },
    ],
  };

  const summary = computeEthanolNetworkSummary(pipelines, terminals, plants);
  assert.equal(summary.pipelineSegments, 1);
  assert.ok(summary.pipelineLengthKm > 110);
  assert.equal(summary.terminalCount, 3);
  assert.equal(summary.logumTerminalCount, 1);
  assert.equal(summary.totalTerminalCapacityM3, 225643);
  assert.equal(summary.ethanolPlantCount, 2);
  assert.equal(summary.totalHydratedM3PerDay, 500);
  assert.equal(summary.totalAnhydrousM3PerDay, 250);

  const empty = computeEthanolNetworkSummary(null, null, null);
  assert.deepEqual(empty, {
    pipelineSegments: 0,
    pipelineLengthKm: 0,
    terminalCount: 0,
    logumTerminalCount: 0,
    totalTerminalCapacityM3: 0,
    ethanolPlantCount: 0,
    totalHydratedM3PerDay: 0,
    totalAnhydrousM3PerDay: 0,
  });
});
