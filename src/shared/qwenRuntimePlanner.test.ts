import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyQwenEnvironment,
  selectQwenInstallPlan,
} from './qwenRuntimePlanner.ts';

test('classifyQwenEnvironment detects CI runner, AI Studio sandbox, and local host', () => {
  assert.equal(classifyQwenEnvironment({ CI: 'true' }), 'ci-runner');
  assert.equal(classifyQwenEnvironment({ GITHUB_ACTIONS: 'true' }), 'ci-runner');
  assert.equal(
    classifyQwenEnvironment({ APP_URL: 'https://ais-dev-abc.run.app' }),
    'ai-studio'
  );
  assert.equal(classifyQwenEnvironment({ K_SERVICE: 'srv-1' }), 'ai-studio');
  assert.equal(classifyQwenEnvironment({}), 'local');
});

test('selectQwenInstallPlan picks Q4_K_M + cpu-avx512 for 4GB AI Studio container', () => {
  const plan = selectQwenInstallPlan({
    os: 'Linux',
    arch: 'x86_64',
    cpus: 4,
    totalRamMb: 4096,
    availableRamMb: 2800,
    freeDiskMb: 180000,
    cpuFlags: ['avx', 'avx2', 'avx512f', 'sse4_2'],
    hasNvidiaGpu: false,
    hasVulkan: false,
    environment: 'ai-studio',
  });
  assert.equal(plan.supported, true);
  assert.equal(plan.backend, 'cpu-avx512');
  assert.equal(plan.releaseAssetPattern, 'bin-ubuntu-x64.tar.gz');
  assert.equal(plan.quantization, 'Q4_K_M');
  assert.equal(plan.threads, 3);
  assert.equal(plan.contextSize, 4096);
  assert.equal(plan.gpuLayers, 0);
  assert.equal(plan.port, 11435);
});

test('selectQwenInstallPlan picks CUDA + Q8_0 for IBM System x with NVIDIA GPU and 16GB RAM', () => {
  const plan = selectQwenInstallPlan({
    os: 'Linux',
    arch: 'x86_64',
    cpus: 12,
    totalRamMb: 16384,
    availableRamMb: 12000,
    freeDiskMb: 250000,
    cpuFlags: ['sse4_2', 'avx'],
    hasNvidiaGpu: true,
    hasVulkan: false,
    environment: 'local',
  });
  assert.equal(plan.supported, true);
  assert.equal(plan.backend, 'cuda-12.8');
  assert.equal(plan.releaseAssetPattern, 'bin-ubuntu-cuda-12.8-x64.tar.gz');
  assert.equal(plan.quantization, 'Q8_0');
  assert.equal(plan.gpuLayers, 99);
  assert.equal(plan.contextSize, 8192);
});

test('selectQwenInstallPlan picks Metal on Apple Silicon macOS', () => {
  const plan = selectQwenInstallPlan({
    os: 'Darwin',
    arch: 'arm64',
    cpus: 8,
    totalRamMb: 16384,
    availableRamMb: 8000,
    freeDiskMb: 100000,
    cpuFlags: [],
    hasNvidiaGpu: false,
    hasVulkan: false,
    environment: 'local',
  });
  assert.equal(plan.supported, true);
  assert.equal(plan.backend, 'metal');
  assert.equal(plan.quantization, 'Q8_0');
  assert.equal(plan.gpuLayers, 99);
});

test('selectQwenInstallPlan warns on old CPU without AVX2 (IBM System x Xeon)', () => {
  const plan = selectQwenInstallPlan({
    os: 'Linux',
    arch: 'x86_64',
    cpus: 8,
    totalRamMb: 8192,
    availableRamMb: 5000,
    freeDiskMb: 50000,
    cpuFlags: ['sse4_2'],
    hasNvidiaGpu: false,
    hasVulkan: false,
    environment: 'local',
  });
  assert.equal(plan.supported, true);
  assert.equal(plan.backend, 'cpu-generic');
  assert.ok(plan.warnings.some((w) => w.includes('AVX2')));
});

test('selectQwenInstallPlan rejects cleanly when RAM or disk is insufficient', () => {
  const lowRam = selectQwenInstallPlan({
    os: 'Linux',
    arch: 'x86_64',
    cpus: 2,
    totalRamMb: 512,
    availableRamMb: 400,
    freeDiskMb: 10000,
    cpuFlags: ['avx2'],
    hasNvidiaGpu: false,
    hasVulkan: false,
    environment: 'local',
  });
  assert.equal(lowRam.supported, false);
  assert.match(lowRam.reason ?? '', /RAM disponível insuficiente/);

  const lowDisk = selectQwenInstallPlan({
    os: 'Linux',
    arch: 'x86_64',
    cpus: 2,
    totalRamMb: 4096,
    availableRamMb: 2500,
    freeDiskMb: 300,
    cpuFlags: ['avx2'],
    hasNvidiaGpu: false,
    hasVulkan: false,
    environment: 'local',
  });
  assert.equal(lowDisk.supported, false);
  assert.match(lowDisk.reason ?? '', /Disco livre insuficiente/);
});
