export type QwenBackendFlavor =
  | 'metal'
  | 'cuda-12.8'
  | 'vulkan'
  | 'cpu-avx512'
  | 'cpu-avx2'
  | 'cpu-generic'
  | 'unsupported';

export type QwenQuantization = 'Q2_K' | 'Q3_K_M' | 'Q4_K_M' | 'Q6_K' | 'Q8_0';

export type QwenEnvironmentKind = 'ai-studio' | 'ci-runner' | 'local';

export interface HostHardwareProfile {
  os: string;
  arch: string;
  cpus: number;
  totalRamMb: number;
  availableRamMb: number;
  freeDiskMb: number;
  cpuFlags: string[];
  hasNvidiaGpu: boolean;
  hasVulkan: boolean;
  environment: QwenEnvironmentKind;
}

export interface QwenInstallPlan {
  supported: boolean;
  reason: string | null;
  environment: QwenEnvironmentKind;
  backend: QwenBackendFlavor;
  releaseAssetPattern: string | null;
  quantization: QwenQuantization | null;
  modelRepo: string;
  modelFilename: string | null;
  estimatedModelMb: number;
  estimatedPeakRamMb: number;
  threads: number;
  contextSize: number;
  gpuLayers: number;
  host: string;
  port: number;
  llamaArgs: string[];
  warnings: string[];
}

export const QWEN_GGUF_REPO = 'Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF';

export const QWEN_QUANT_CATALOG: Readonly<
  Record<
    QwenQuantization,
    { filename: string; fileMb: number; peakRamMb: number; minAvailRamMb: number }
  >
> = {
  Q2_K: {
    filename: 'qwen2.5-coder-0.5b-instruct-q2_k.gguf',
    fileMb: 410,
    peakRamMb: 680,
    minAvailRamMb: 750,
  },
  Q3_K_M: {
    filename: 'qwen2.5-coder-0.5b-instruct-q3_k_m.gguf',
    fileMb: 455,
    peakRamMb: 790,
    minAvailRamMb: 1050,
  },
  Q4_K_M: {
    filename: 'qwen2.5-coder-0.5b-instruct-q4_k_m.gguf',
    fileMb: 491,
    peakRamMb: 980,
    minAvailRamMb: 1500,
  },
  Q6_K: {
    filename: 'qwen2.5-coder-0.5b-instruct-q6_k.gguf',
    fileMb: 590,
    peakRamMb: 1180,
    minAvailRamMb: 2100,
  },
  Q8_0: {
    filename: 'qwen2.5-coder-0.5b-instruct-q8_0.gguf',
    fileMb: 675,
    peakRamMb: 1380,
    minAvailRamMb: 3000,
  },
};

export function classifyQwenEnvironment(
  env: Record<string, string | undefined>
): QwenEnvironmentKind {
  if (env.CI === 'true' || env.GITHUB_ACTIONS === 'true') {
    return 'ci-runner';
  }
  const appUrl = (env.APP_URL || '').toLowerCase();
  if (
    env.PARAMETRIX_SANDBOX === '1' ||
    env.K_SERVICE ||
    appUrl.includes('ais-dev-') ||
    appUrl.includes('ais-pre-')
  ) {
    return 'ai-studio';
  }
  return 'local';
}

export function selectQwenInstallPlan(
  profile: HostHardwareProfile,
  opts?: { host?: string; port?: number }
): QwenInstallPlan {
  const host = opts?.host || '127.0.0.1';
  const port = opts?.port || 11435;
  const warnings: string[] = [];

  const osNorm = profile.os.toLowerCase();
  const archNorm = profile.arch.toLowerCase();
  const flags = new Set(profile.cpuFlags.map((f) => f.toLowerCase()));
  const cpus = Math.max(1, Math.floor(profile.cpus || 1));

  const isX64 = archNorm === 'x86_64' || archNorm === 'amd64';
  const isArm64 = archNorm === 'arm64' || archNorm === 'aarch64';

  let backend: QwenBackendFlavor = 'unsupported';
  let releaseAssetPattern: string | null = null;
  let gpuLayers = 0;

  if (osNorm === 'darwin' && isArm64) {
    backend = 'metal';
    releaseAssetPattern = 'bin-macos-arm64.tar.gz';
    gpuLayers = 99;
  } else if (osNorm === 'linux' && isX64) {
    if (profile.hasNvidiaGpu) {
      backend = 'cuda-12.8';
      releaseAssetPattern = 'bin-ubuntu-cuda-12.8-x64.tar.gz';
      gpuLayers = 99;
    } else if (profile.hasVulkan) {
      backend = 'vulkan';
      releaseAssetPattern = 'bin-ubuntu-vulkan-x64.tar.gz';
      gpuLayers = 99;
    } else if (flags.has('avx512f')) {
      backend = 'cpu-avx512';
      releaseAssetPattern = 'bin-ubuntu-x64.tar.gz';
    } else if (flags.has('avx2')) {
      backend = 'cpu-avx2';
      releaseAssetPattern = 'bin-ubuntu-x64.tar.gz';
    } else {
      backend = 'cpu-generic';
      releaseAssetPattern = 'bin-ubuntu-x64.tar.gz';
      warnings.push(
        'CPU sem AVX2 detectada (ex.: Xeon antigo / IBM System x): o binário genérico pode exigir compilação local via cmake caso ocorra SIGILL.'
      );
    }
  } else if (osNorm === 'linux' && isArm64) {
    if (profile.hasVulkan) {
      backend = 'vulkan';
      releaseAssetPattern = 'bin-ubuntu-vulkan-arm64.tar.gz';
      gpuLayers = 99;
    } else {
      backend = 'cpu-generic';
      releaseAssetPattern = 'bin-ubuntu-arm64.tar.gz';
    }
  } else {
    return {
      supported: false,
      reason: `Plataforma não suportada automaticamente: ${profile.os}/${profile.arch}.`,
      environment: profile.environment,
      backend: 'unsupported',
      releaseAssetPattern: null,
      quantization: null,
      modelRepo: QWEN_GGUF_REPO,
      modelFilename: null,
      estimatedModelMb: 0,
      estimatedPeakRamMb: 0,
      threads: 1,
      contextSize: 2048,
      gpuLayers: 0,
      host,
      port,
      llamaArgs: [],
      warnings,
    };
  }

  // Reserve headroom for OS + Node/Express + browser checks
  const usableRamMb = Math.max(0, Math.floor(profile.availableRamMb));
  let quantization: QwenQuantization | null = null;

  if (usableRamMb >= 3000) {
    quantization = 'Q8_0';
  } else if (usableRamMb >= 2100) {
    quantization = 'Q6_K';
  } else if (usableRamMb >= 1500) {
    quantization = 'Q4_K_M';
  } else if (usableRamMb >= 1050) {
    quantization = 'Q3_K_M';
  } else if (usableRamMb >= 750) {
    quantization = 'Q2_K';
    warnings.push(
      'RAM disponível baixa (< 1050 MB): selecionada quantização compacta Q2_K e contexto reduzido (2048).'
    );
  } else {
    return {
      supported: false,
      reason: `RAM disponível insuficiente (${usableRamMb} MB). Mínimo recomendado: 750 MB para Qwen2.5-Coder-0.5B Q2_K.`,
      environment: profile.environment,
      backend,
      releaseAssetPattern,
      quantization: null,
      modelRepo: QWEN_GGUF_REPO,
      modelFilename: null,
      estimatedModelMb: 0,
      estimatedPeakRamMb: 0,
      threads: 1,
      contextSize: 2048,
      gpuLayers,
      host,
      port,
      llamaArgs: [],
      warnings,
    };
  }

  // Keep sandbox/CI snappy with Q4_K_M if total RAM <= 4200 MB
  if (
    (profile.environment === 'ai-studio' || profile.environment === 'ci-runner') &&
    profile.totalRamMb <= 4200 &&
    (quantization === 'Q8_0' || quantization === 'Q6_K')
  ) {
    quantization = 'Q4_K_M';
  }

  const quantMeta = QWEN_QUANT_CATALOG[quantization];
  const minDiskMb = quantMeta.fileMb + 450;
  if (profile.freeDiskMb < minDiskMb) {
    return {
      supported: false,
      reason: `Disco livre insuficiente (${profile.freeDiskMb} MB). Necessário pelo menos ${minDiskMb} MB.`,
      environment: profile.environment,
      backend,
      releaseAssetPattern,
      quantization,
      modelRepo: QWEN_GGUF_REPO,
      modelFilename: quantMeta.filename,
      estimatedModelMb: quantMeta.fileMb,
      estimatedPeakRamMb: quantMeta.peakRamMb,
      threads: 1,
      contextSize: 2048,
      gpuLayers,
      host,
      port,
      llamaArgs: [],
      warnings,
    };
  }

  const threads = cpus <= 2 ? cpus : Math.max(2, cpus - 1);
  const contextSize =
    usableRamMb >= 4096 ? 8192 : usableRamMb >= 2048 ? 4096 : 2048;

  const llamaArgs = [
    '-m',
    `.local-qwen/models/${quantMeta.filename}`,
    '--host',
    host,
    '--port',
    String(port),
    '-t',
    String(threads),
    '-c',
    String(contextSize),
    '-ngl',
    String(gpuLayers),
    '--jinja',
    '--alias',
    'Qwen/Qwen2.5-Coder-0.5B-Instruct',
  ];

  return {
    supported: true,
    reason: null,
    environment: profile.environment,
    backend,
    releaseAssetPattern,
    quantization,
    modelRepo: QWEN_GGUF_REPO,
    modelFilename: quantMeta.filename,
    estimatedModelMb: quantMeta.fileMb,
    estimatedPeakRamMb: quantMeta.peakRamMb,
    threads,
    contextSize,
    gpuLayers,
    host,
    port,
    llamaArgs,
    warnings,
  };
}
