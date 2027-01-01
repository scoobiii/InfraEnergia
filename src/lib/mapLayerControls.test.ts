import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GLOBAL_MAP_REGIONS,
  OIM_BASEMAP_OPTIONS,
  OIM_CAMADAS_HEATMAPS,
  OIM_CAMADAS_INFRASTRUCTURE,
  OIM_CAMADAS_OVERLAYS,
  OIM_CAMADAS_VALIDATION,
  buildAcVoltageFilter,
  buildOsmFeatureUrl,
  formatEthanolInspectorCard,
  resolveActiveBasemap,
  toggleRightDrawer,
} from './mapLayerControls';

test('Camadas drawer sections expose all commercial OpenInfraMap and EtanolDutos entries', () => {
  assert.deepEqual(
    OIM_CAMADAS_OVERLAYS.map((i) => i.key),
    ['oimLabels', 'oimBoundaries']
  );
  assert.deepEqual(
    OIM_CAMADAS_HEATMAPS.map((i) => i.key),
    ['oimSolar']
  );
  assert.ok(OIM_CAMADAS_INFRASTRUCTURE.some((i) => i.key === 'oimEthanolPipelines'));
  assert.ok(OIM_CAMADAS_INFRASTRUCTURE.some((i) => i.key === 'oimEthanolPlants'));
  assert.ok(OIM_CAMADAS_INFRASTRUCTURE.some((i) => i.key === 'oimPower'));
  assert.ok(OIM_CAMADAS_VALIDATION.some((i) => i.key === 'oimOsmosePower'));
});

test('toggleRightDrawer enforces mutual exclusion between Camadas and Legenda', () => {
  assert.equal(toggleRightDrawer('none', 'camadas'), 'camadas');
  assert.equal(toggleRightDrawer('camadas', 'camadas'), 'none');
  assert.equal(toggleRightDrawer('camadas', 'legenda'), 'legenda');
  assert.equal(toggleRightDrawer('legenda', 'camadas'), 'camadas');
});

test('buildAcVoltageFilter returns exact MapLibre filter specifications for every mode', () => {
  assert.deepEqual(buildAcVoltageFilter('all', false), ['==', ['get', 'OBJECTID'], -1]);
  assert.deepEqual(buildAcVoltageFilter('hvdc', true), ['==', ['get', 'OBJECTID'], -1]);
  assert.deepEqual(buildAcVoltageFilter('500', true), [
    '>=',
    ['coalesce', ['to-number', ['get', 'VN']], 0],
    500,
  ]);
  assert.deepEqual(buildAcVoltageFilter('230', true), [
    'all',
    ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 230],
    ['<', ['coalesce', ['to-number', ['get', 'VN']], 0], 500],
  ]);
  assert.deepEqual(buildAcVoltageFilter('low', true), [
    '<',
    ['coalesce', ['to-number', ['get', 'VN']], 0],
    230,
  ]);
  assert.deepEqual(buildAcVoltageFilter('all', true), ['all']);
});

test('buildOsmFeatureUrl generates node/way URLs and rejects invalid IDs', () => {
  assert.equal(buildOsmFeatureUrl(null, 'Point'), undefined);
  assert.equal(buildOsmFeatureUrl('', 'LineString'), undefined);
  assert.equal(buildOsmFeatureUrl(0, 'Point'), undefined);
  assert.equal(buildOsmFeatureUrl('abc', 'Point'), undefined);
  assert.equal(buildOsmFeatureUrl(-12345.9, 'Point'), 'https://www.openstreetmap.org/node/12345');
  assert.equal(buildOsmFeatureUrl(98765, 'LineString'), 'https://www.openstreetmap.org/way/98765');
});

test('formatEthanolInspectorCard formats pipelines, terminals, and plants with all fallbacks', () => {
  const trunk = formatEthanolInspectorCard('etanoldutos-lines', {
    corridor_role: 'corredor_logum_osbra',
    nmoleoduto: 'OSBRA',
    nmpropriet: 'Transpetro',
    length_km: 125.4,
  });
  assert.equal(trunk.sourceLabel, 'Etanoldutos · Corredor Logum / OSBRA');
  assert.equal(trunk.title, 'OSBRA');
  assert.ok(trunk.subtitle.includes('Transpetro'));

  const branch = formatEthanolInspectorCard('etanoldutos-lines', {
    corridor_role: 'ramal_metropolitano_sp',
  });
  assert.equal(branch.sourceLabel, 'Etanoldutos · Ramal Metropolitano SP');
  assert.equal(branch.title, 'Duto Integrado');
  assert.ok(branch.subtitle.includes('Infra S.A. / ONTL'));

  const integration = formatEthanolInspectorCard('etanoldutos-lines', {});
  assert.equal(integration.sourceLabel, 'Etanoldutos · Integração Transpetro');

  const logumTerm = formatEthanolInspectorCard('etanoldutos-terminals', {
    terminal_role: 'logum_terminal',
    TERMINAL: 'LOGUM TTRP',
    MUNICIPIO: 'RIBEIRÃO PRETO',
    ESTADO: 'SP',
    CAP_M3: 60577,
  });
  assert.equal(logumTerm.sourceLabel, 'Terminal Logum (ANP)');
  assert.ok(logumTerm.subtitle.includes('RIBEIRÃO PRETO (SP)'));
  assert.ok(logumTerm.subtitle.includes('60.577 m³'));

  const marTerm = formatEthanolInspectorCard('etanoldutos-terminals', {
    terminal_role: 'transpetro_maritimo',
    MUNICIPIO: 'RIO DE JANEIRO',
  });
  assert.equal(marTerm.sourceLabel, 'Terminal Marítimo (ANP)');
  assert.equal(marTerm.subtitle, 'RIO DE JANEIRO');

  const terrTerm = formatEthanolInspectorCard('etanoldutos-terminals', {
    ESTADO: 'SP',
  });
  assert.equal(terrTerm.sourceLabel, 'Terminal Terrestre (ANP)');
  assert.equal(terrTerm.title, 'Terminal de Combustíveis Líquidos');
  assert.equal(terrTerm.subtitle, 'SP');

  const plantFull = formatEthanolInspectorCard('etanoldutos-plants', {
    NOME_USINA: 'USINA EXEMPLO',
    MUNICIPIO: 'UBERABA',
    UF: 'MG',
    MAT_PRIMA: 'CANA-DE-AÇÚCAR',
    CPH_M3_DIA: 800,
    CPA_M3_DIA: 300,
  });
  assert.equal(plantFull.sourceLabel, 'Usina de Etanol (ANP)');
  assert.ok(plantFull.subtitle.includes('Hidr. 800 m³/d'));
  assert.ok(plantFull.subtitle.includes('Anidro 300 m³/d'));

  const plantMin = formatEthanolInspectorCard('etanoldutos-plants', {
    UF: 'GO',
  });
  assert.equal(plantMin.title, 'Usina de Etanol');
  assert.equal(plantMin.subtitle, 'GO');
});

test('resolveActiveBasemap defaults to daylight osm and switches cleanly between satellite and dark', () => {
  assert.equal(resolveActiveBasemap({}), 'osm');
  assert.equal(resolveActiveBasemap({ basemapOsm: true, basemapSatellite: false }), 'osm');
  assert.equal(resolveActiveBasemap({ basemapOsm: false, basemapSatellite: true }), 'satellite');
  assert.equal(resolveActiveBasemap({ basemapOsm: true, basemapSatellite: true }), 'satellite');
  assert.equal(resolveActiveBasemap({ basemapOsm: false, basemapSatellite: false }), 'dark');
  assert.deepEqual(
    OIM_BASEMAP_OPTIONS.map((o) => o.id),
    ['osm', 'satellite', 'dark']
  );
  assert.ok(GLOBAL_MAP_REGIONS.some((r) => r.id === 'world'));
  assert.ok(GLOBAL_MAP_REGIONS.some((r) => r.id === 'europe'));
  assert.ok(GLOBAL_MAP_REGIONS.some((r) => r.id === 'brazil'));
});
