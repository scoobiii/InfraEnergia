import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeWireComparisonStats,
  detectRuntimeEnvironmentLabel,
  encodeCompactJsonWire,
  encodeStv1Wire,
  estimateTokenCount,
  formatBytesMb,
  formatLatencyMs,
  formatUptimeCompact,
  normalizeUsageFromUpstream,
  resolveHarnessAxis,
} from './stv1Wire.ts';

test('resolveHarnessAxis maps known MCP tools and protocol methods accurately', () => {
  assert.equal(resolveHarnessAxis('search_global_infra_and_places'), 'OIM');
  assert.equal(resolveHarnessAxis('get_ons_realtime_balance'), 'SIN');
  assert.equal(resolveHarnessAxis('get_ons_solar_capacity'), 'SIN');
  assert.equal(resolveHarnessAxis('get_sinmaps_counts'), 'GRID');
  assert.equal(resolveHarnessAxis('get_sintegre_api_status'), 'GRID');
  assert.equal(resolveHarnessAxis('run_vuc_validation'), 'VUC');
  assert.equal(resolveHarnessAxis('initialize'), 'SYS');
  assert.equal(resolveHarnessAxis('tools/list'), 'SYS');
  assert.equal(resolveHarnessAxis('custom_tool'), 'GRID');
});

test('encodeStv1Wire encodes sorted arguments, sanitizes delimiters, and handles empty args', () => {
  assert.equal(
    encodeStv1Wire('search_global_infra_and_places', { limit: 5, query: 'Av. Paulista|SP;\nCentro' }),
    'STv1|oim|search_global_infra_and_places|limit=5;query=Av. Paulista SP Centro|p=active-workspace'
  );
  assert.equal(
    encodeStv1Wire('get_ons_solar_capacity', {}),
    'STv1|sin|get_ons_solar_capacity|_|p=active-workspace'
  );
  assert.equal(
    encodeStv1Wire('get_ons_realtime_balance', { subsystem: 'SECO', empty: null, blank: '   ', ok: true }, 'ibm-x'),
    'STv1|sin|get_ons_realtime_balance|ok=true;subsystem=SECO|p=ibm-x'
  );
  assert.equal(
    encodeStv1Wire('get_sinmaps_counts', { meta: { a: 1 } }),
    'STv1|grid|get_sinmaps_counts|meta={"a":1}|p=active-workspace'
  );
});

test('encodeCompactJsonWire and computeWireComparisonStats quantify byte and token savings', () => {
  const stv1 = encodeStv1Wire('search_global_infra_and_places', { query: 'Av. Paulista, SP' });
  const json = encodeCompactJsonWire(
    'tools/call',
    { name: 'search_global_infra_and_places', arguments: { query: 'Av. Paulista, SP' } },
    42
  );
  const stats = computeWireComparisonStats(stv1, json);
  assert.ok(stats.stv1Bytes < stats.jsonBytes);
  assert.ok(stats.reductionPct > 0);
  assert.ok(stats.stv1EstTokens <= stats.jsonEstTokens);
  assert.equal(computeWireComparisonStats('', '').reductionPct, 0);
  assert.equal(estimateTokenCount('   '), 0);
  assert.ok(estimateTokenCount('STv1|sin|get_ons_solar_capacity|_|p=active-workspace') > 0);
});

test('format helpers handle normal and boundary inputs cleanly', () => {
  assert.equal(formatBytesMb(512), '512 MB');
  assert.equal(formatBytesMb(2048), '2,0 GB');
  assert.equal(formatBytesMb(-1), '—');
  assert.equal(formatUptimeCompact(45), '45s');
  assert.equal(formatUptimeCompact(125), '2m 5s');
  assert.equal(formatUptimeCompact(3720), '1h 2m');
  assert.equal(formatUptimeCompact(-5), '—');
  assert.equal(formatLatencyMs(null), '—');
  assert.equal(formatLatencyMs(84.4), '84 ms');
  assert.equal(formatLatencyMs(1420), '1,42 s');
});

test('normalizeUsageFromUpstream returns real token counts or nulls without fabrication', () => {
  assert.deepEqual(
    normalizeUsageFromUpstream({ prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 }),
    { promptTokens: 120, completionTokens: 45, totalTokens: 165, estimated: false }
  );
  assert.deepEqual(
    normalizeUsageFromUpstream({ prompt_tokens: 100, completion_tokens: 20 }),
    { promptTokens: 100, completionTokens: 20, totalTokens: 120, estimated: false }
  );
  assert.deepEqual(normalizeUsageFromUpstream(null), {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    estimated: false,
  });
  assert.deepEqual(normalizeUsageFromUpstream({ prompt_tokens: 'bad', completion_tokens: -3 }), {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    estimated: false,
  });
});

test('detectRuntimeEnvironmentLabel classifies CI runner, cloud, local, and explicit override', () => {
  assert.deepEqual(detectRuntimeEnvironmentLabel({ GITHUB_ACTIONS: 'true' }), {
    detectedEnv: 'ci-runner',
    runtimeLabel: 'CI Runner',
  });
  assert.deepEqual(detectRuntimeEnvironmentLabel({ K_SERVICE: 'openinframap' }), {
    detectedEnv: 'cloud',
    runtimeLabel: 'Google AI Studio / Cloud',
  });
  assert.deepEqual(detectRuntimeEnvironmentLabel({}), {
    detectedEnv: 'local',
    runtimeLabel: 'Local / IBM Server System x',
  });
  assert.deepEqual(
    detectRuntimeEnvironmentLabel({ CI: 'true', QWEN_RUNTIME_LABEL: 'IBM System x3650' }),
    {
      detectedEnv: 'ci-runner',
      runtimeLabel: 'IBM System x3650',
    }
  );
});
