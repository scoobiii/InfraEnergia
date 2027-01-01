import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCanonicalSha256Hex,
  computeOnsSolarCapacity,
  computeOnsUfvModalidadeReport,
  computeVucSummary,
  parseUserAssetCsvToGeoJson,
  validateOimCatalogCompleteness,
} from './vucValidator.ts';

test('validateOimCatalogCompleteness covers all 6 sources and required OIM infrastructure layers', () => {
  const result = validateOimCatalogCompleteness();
  assert.equal(result.ok, true);
  assert.equal(result.sourceCount, 6);
  assert.ok(result.declaredLayerCount >= 25);
  assert.equal(result.missingSources.length, 0);
});

test('computeOnsSolarCapacity separates active UFV units from deactivated and non-solar units', () => {
  const sampleCsv = [
    'id_subsistema;id_estado;nom_usina;nom_modalidadeoperacao;nom_tipousina;nom_combustivel;val_potenciaefetiva;dat_desativacao;nom_municipio',
    'NE;BA;UFV BOM JESUS;TIPO II-C;FOTOVOLTAICA;SOL;120,5;;Bom Jesus da Lapa',
    'SE;MG;UFV PIRAPORA;TIPO II-B;UFV;SOL;85,3;;Pirapora',
    'NE;CE;UFV ANTIGA;TIPO II-C;FOTOVOLTAICA;SOL;40,0;2023-05-01;Fortaleza',
    'SE;SP;UHE ILHA SOLTEIRA;TIPO I;HIDROELETRICA;HIDRAULICA;3444,0;;Ilha Solteira',
  ].join('\n');

  const report = computeOnsSolarCapacity(sampleCsv);
  assert.equal(report.totalUnits, 3);
  assert.equal(report.ufvUnits, 2);
  assert.equal(report.ufvMw, 205.8);
  assert.equal(report.byState[0]?.uf, 'BA');
  assert.equal(report.bySubsystem.length, 2);
  assert.equal(report.ufvByModalidade?.length, 2);
  assert.equal(report.ufvByModalidade?.[0]?.dispatchClass, 'UFV (D)');
});

test('computeOnsUfvModalidadeReport separates UFV (D) from UFV (NONS) Tipo III plants', () => {
  const sampleCsv = [
    'nom_usina;ceg;nom_modalidadeoperacao;val_potenciaautorizada;sgl_centrooperacao;nom_pontoconexao;id_estado;nom_estado;sts_aneel;id_ons',
    'UFV CENTRAL A;UFV.RS.BA.001.01;TIPO II-C;100.0;COSR-NE;SE 230 kV;BA;BAHIA;A;BAUFA1',
    'UFV DISP B;UFV.RS.CE.002.01;TIPO II-B;30.0;COSR-NE;SE 69 kV;CE;CEARA;A;',
    'APE DALLA COSTA;UFV.RS.RS.003.01;TIPO III;1.9;COSR-S;Rede de Distribuição 13,8 kV;RS;RIO GRANDE DO SUL;A;',
    'UFV DIT C;UFV.RS.SP.004.01;TIPO III (EM DIT);15.5;COSR-SE;DIT 138 kV;SP;SAO PAULO;A;SPUFD1',
    'UFV INATIVA;UFV.RS.MG.005.01;TIPO III;5.0;COSR-SE;Rede;MG;MINAS GERAIS;I;',
    'EOL EXEMPLO;EOL.CV.RN.006.01;TIPO II-C;40.0;COSR-NE;SE 230 kV;RN;RIO GRANDE DO NORTE;A;',
  ].join('\n');

  const report = computeOnsUfvModalidadeReport(sampleCsv);
  assert.equal(report.totalUfvPlants, 5);
  assert.equal(report.activeUfvPlants, 4);
  assert.equal(report.dispatchable.plants, 2);
  assert.equal(report.dispatchable.mw, 130);
  assert.equal(report.nonDispatchable.plants, 2);
  assert.equal(report.nonDispatchable.mw, 17.4);
  assert.equal(report.nonDispatchable.withoutIdOns, 1);
  assert.equal(report.nonDispatchableSamples[0]?.nome, 'APE DALLA COSTA');
});

test('parseUserAssetCsvToGeoJson parses semicolon PT-BR CSV and rejects invalid coordinates', () => {
  const csv = [
    'Nome;Potencia_kW;Latitude;Longitude',
    'Usina Telhado A;15,5;-23,5505;-46,6333',
    'Coordenada Zero;5,0;0;0',
    'Fora da Faixa;10,0;190,0;-45,0',
    'Usina Telhado B;25,0;-19,9167;-43,9345',
  ].join('\n');

  const parsed = parseUserAssetCsvToGeoJson(csv);
  assert.equal(parsed.importedCount, 2);
  assert.equal(parsed.skippedCount, 2);
  assert.equal(parsed.truncated, false);
  assert.deepEqual(parsed.featureCollection.features[0]?.geometry.coordinates, [-46.6333, -23.5505]);
});

test('parseUserAssetCsvToGeoJson throws explicitly if lat/lon columns are missing', () => {
  assert.throws(
    () => parseUserAssetCsvToGeoJson('Nome;Potencia\nSolar A;100'),
    /latitude\/longitude/i
  );
});

test('computeVucSummary returns VUC_PASS only when every single check passes', () => {
  const passAll = computeVucSummary([
    {
      id: 'a',
      group: 'openinframap',
      label: 'Power',
      endpoint: 'https://openinframap.org',
      status: 'PASS',
      httpStatus: 200,
      measuredValue: 'OK',
      latencyMs: 10,
      detail: 'ok',
    },
  ]);
  assert.equal(passAll.verdict, 'VUC_PASS');
  assert.equal(passAll.coveragePct, 100);

  const blocked = computeVucSummary([
    {
      id: 'a',
      group: 'openinframap',
      label: 'Power',
      endpoint: 'https://openinframap.org',
      status: 'PASS',
      httpStatus: 200,
      measuredValue: 'OK',
      latencyMs: 10,
      detail: 'ok',
    },
    {
      id: 'b',
      group: 'ons_apis',
      label: 'SINtegre',
      endpoint: 'https://integra.ons.org.br',
      status: 'BLOCKED_CREDENTIAL',
      httpStatus: 401,
      measuredValue: '0/9',
      latencyMs: null,
      detail: 'cred',
    },
  ]);
  assert.equal(blocked.verdict, 'VUC_REJECT');
  assert.equal(blocked.blockedCredentialChecks, 1);
  assert.equal(blocked.coveragePct, 50);
});

test('computeCanonicalSha256Hex produces identical hash regardless of key order', async () => {
  const h1 = await computeCanonicalSha256Hex({ b: 2, a: 1, nested: { z: true, x: 'ok' } });
  const h2 = await computeCanonicalSha256Hex({ nested: { x: 'ok', z: true }, a: 1, b: 2 });
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
});
