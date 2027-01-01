#!/usr/bin/env bash
set -euo pipefail

# Instalador adaptativo open source (sem API externa) para llama-server + Qwen2.5-Coder-0.5B-Instruct GGUF.
# Detecta CPU, RAM, disco, flags SIMD (AVX2/AVX-512), GPU (CUDA/Vulkan/Metal) e ambiente (AI Studio / CI Runner / Local).
#
# Uso:
#   bash scripts/install-qwen-local.sh --plan     # Apenas exibe plano JSON medido do host
#   bash scripts/install-qwen-local.sh --install  # Baixa binário llama-server + modelo GGUF adequado
#   bash scripts/install-qwen-local.sh --start    # Inicia llama-server em 127.0.0.1:11435
#   bash scripts/install-qwen-local.sh --status   # Consulta estado real do binário, modelo e servidor
#   bash scripts/install-qwen-local.sh --stop     # Encerra llama-server local iniciado por este script

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${QWEN_INSTALL_DIR:-$ROOT_DIR/.local-qwen}"
BIN_DIR="$INSTALL_DIR/bin"
MODEL_DIR="$INSTALL_DIR/models"
PID_FILE="$INSTALL_DIR/llama-server.pid"
LOG_FILE="$INSTALL_DIR/llama-server.log"
HOST="${QWEN_HOST:-127.0.0.1}"
PORT="${QWEN_PORT:-11435}"
MODEL_REPO="Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF"
MODEL_ALIAS="Qwen/Qwen2.5-Coder-0.5B-Instruct"

MODE="${1:---install}"

detect_os() { uname -s; }
detect_arch() { uname -m; }

detect_cpus() {
  if command -v nproc >/dev/null 2>&1; then
    nproc
  elif command -v sysctl >/dev/null 2>&1; then
    sysctl -n hw.ncpu
  else
    echo 1
  fi
}

detect_mem_mb() {
  local field="$1"
  if [[ -r /proc/meminfo ]]; then
    awk -v key="$field:" '$1 == key { printf "%d\n", $2 / 1024 }' /proc/meminfo
  elif command -v sysctl >/dev/null 2>&1 && [[ "$field" == "MemTotal" ]]; then
    sysctl -n hw.memsize | awk '{ printf "%d\n", $1 / 1024 / 1024 }'
  else
    echo 2048
  fi
}

detect_free_disk_mb() {
  mkdir -p "$ROOT_DIR"
  df -Pm "$ROOT_DIR" | awk 'NR==2 { print $4 }'
}

detect_cpu_flags() {
  if [[ -r /proc/cpuinfo ]]; then
    grep -m1 '^flags' /proc/cpuinfo | cut -d: -f2 | tr ' ' '\n' | grep -E '^(avx512f|avx2|avx|sse4_2)$' | sort -u | tr '\n' ',' | sed 's/,$//'
  else
    echo ""
  fi
}

has_nvidia_gpu() {
  command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1 && echo "true" || echo "false"
}

has_vulkan() {
  command -v vulkaninfo >/dev/null 2>&1 && vulkaninfo --summary >/dev/null 2>&1 && echo "true" || echo "false"
}

detect_env_kind() {
  if [[ "${CI:-}" == "true" || "${GITHUB_ACTIONS:-}" == "true" ]]; then
    echo "ci-runner"
  elif [[ "${PARAMETRIX_SANDBOX:-}" == "1" || -n "${K_SERVICE:-}" || "${APP_URL:-}" == *"ais-dev-"* || "${APP_URL:-}" == *"ais-pre-"* ]]; then
    echo "ai-studio"
  else
    echo "local"
  fi
}

compute_plan() {
  OS="$(detect_os)"
  ARCH="$(detect_arch)"
  CPUS="$(detect_cpus)"
  TOTAL_RAM_MB="$(detect_mem_mb MemTotal)"
  AVAIL_RAM_MB="$(detect_mem_mb MemAvailable)"
  [[ -z "$AVAIL_RAM_MB" || "$AVAIL_RAM_MB" == "0" ]] && AVAIL_RAM_MB="$TOTAL_RAM_MB"
  FREE_DISK_MB="$(detect_free_disk_mb)"
  CPU_FLAGS="$(detect_cpu_flags)"
  NVIDIA="$(has_nvidia_gpu)"
  VULKAN="$(has_vulkan)"
  ENV_KIND="$(detect_env_kind)"

  BACKEND="unsupported"
  ASSET_SUFFIX=""
  GPU_LAYERS=0

  if [[ "$OS" == "Darwin" && "$ARCH" == "arm64" ]]; then
    BACKEND="metal"
    ASSET_SUFFIX="bin-macos-arm64.tar.gz"
    GPU_LAYERS=99
  elif [[ "$OS" == "Linux" && ( "$ARCH" == "x86_64" || "$ARCH" == "amd64" ) ]]; then
    if [[ "$NVIDIA" == "true" ]]; then
      BACKEND="cuda-12.8"
      ASSET_SUFFIX="bin-ubuntu-cuda-12.8-x64.tar.gz"
      GPU_LAYERS=99
    elif [[ "$VULKAN" == "true" ]]; then
      BACKEND="vulkan"
      ASSET_SUFFIX="bin-ubuntu-vulkan-x64.tar.gz"
      GPU_LAYERS=99
    elif [[ "$CPU_FLAGS" == *"avx512f"* ]]; then
      BACKEND="cpu-avx512"
      ASSET_SUFFIX="bin-ubuntu-x64.tar.gz"
    elif [[ "$CPU_FLAGS" == *"avx2"* ]]; then
      BACKEND="cpu-avx2"
      ASSET_SUFFIX="bin-ubuntu-x64.tar.gz"
    else
      BACKEND="cpu-generic"
      ASSET_SUFFIX="bin-ubuntu-x64.tar.gz"
    fi
  elif [[ "$OS" == "Linux" && ( "$ARCH" == "aarch64" || "$ARCH" == "arm64" ) ]]; then
    if [[ "$VULKAN" == "true" ]]; then
      BACKEND="vulkan"
      ASSET_SUFFIX="bin-ubuntu-vulkan-arm64.tar.gz"
      GPU_LAYERS=99
    else
      BACKEND="cpu-generic"
      ASSET_SUFFIX="bin-ubuntu-arm64.tar.gz"
    fi
  fi

  # Escolha adaptativa da quantização conforme RAM disponível
  if [[ "$AVAIL_RAM_MB" -ge 3000 ]]; then
    QUANT="Q8_0"
    MODEL_FILE="qwen2.5-coder-0.5b-instruct-q8_0.gguf"
    MODEL_MB=675
  elif [[ "$AVAIL_RAM_MB" -ge 2100 ]]; then
    QUANT="Q6_K"
    MODEL_FILE="qwen2.5-coder-0.5b-instruct-q6_k.gguf"
    MODEL_MB=590
  elif [[ "$AVAIL_RAM_MB" -ge 1500 ]]; then
    QUANT="Q4_K_M"
    MODEL_FILE="qwen2.5-coder-0.5b-instruct-q4_k_m.gguf"
    MODEL_MB=491
  elif [[ "$AVAIL_RAM_MB" -ge 1050 ]]; then
    QUANT="Q3_K_M"
    MODEL_FILE="qwen2.5-coder-0.5b-instruct-q3_k_m.gguf"
    MODEL_MB=455
  elif [[ "$AVAIL_RAM_MB" -ge 750 ]]; then
    QUANT="Q2_K"
    MODEL_FILE="qwen2.5-coder-0.5b-instruct-q2_k.gguf"
    MODEL_MB=410
  else
    echo "ERRO: RAM disponível insuficiente (${AVAIL_RAM_MB} MB < 750 MB)." >&2
    exit 1
  fi

  if [[ ( "$ENV_KIND" == "ai-studio" || "$ENV_KIND" == "ci-runner" ) && "$TOTAL_RAM_MB" -le 4200 && ( "$QUANT" == "Q8_0" || "$QUANT" == "Q6_K" ) ]]; then
    QUANT="Q4_K_M"
    MODEL_FILE="qwen2.5-coder-0.5b-instruct-q4_k_m.gguf"
    MODEL_MB=491
  fi

  if [[ -n "${QWEN_QUANT:-}" ]]; then
    case "${QWEN_QUANT}" in
      Q2_K)   QUANT="Q2_K";   MODEL_FILE="qwen2.5-coder-0.5b-instruct-q2_k.gguf";   MODEL_MB=410 ;;
      Q3_K_M) QUANT="Q3_K_M"; MODEL_FILE="qwen2.5-coder-0.5b-instruct-q3_k_m.gguf"; MODEL_MB=455 ;;
      Q4_K_M) QUANT="Q4_K_M"; MODEL_FILE="qwen2.5-coder-0.5b-instruct-q4_k_m.gguf"; MODEL_MB=491 ;;
      Q6_K)   QUANT="Q6_K";   MODEL_FILE="qwen2.5-coder-0.5b-instruct-q6_k.gguf";   MODEL_MB=590 ;;
      Q8_0)   QUANT="Q8_0";   MODEL_FILE="qwen2.5-coder-0.5b-instruct-q8_0.gguf";   MODEL_MB=675 ;;
      *) echo "ERRO: QWEN_QUANT inválido: ${QWEN_QUANT}" >&2; exit 1 ;;
    esac
  fi

  if [[ "$CPUS" -le 2 ]]; then
    THREADS="$CPUS"
  else
    THREADS="$((CPUS - 1))"
  fi

  if [[ "$AVAIL_RAM_MB" -ge 4096 ]]; then
    CTX=8192
  elif [[ "$AVAIL_RAM_MB" -ge 2048 ]]; then
    CTX=4096
  else
    CTX=2048
  fi

  MODEL_PATH="$MODEL_DIR/$MODEL_FILE"
  MIN_DISK_MB="$((MODEL_MB + 450))"
  if [[ "$BACKEND" == "unsupported" ]]; then
    echo "ERRO: plataforma não suportada automaticamente ($OS/$ARCH)." >&2
    exit 1
  fi
  if [[ "$FREE_DISK_MB" -lt "$MIN_DISK_MB" ]]; then
    echo "ERRO: disco livre insuficiente (${FREE_DISK_MB} MB < ${MIN_DISK_MB} MB)." >&2
    exit 1
  fi
}

find_llama_bin() {
  if [[ -x "$BIN_DIR/llama-server" ]]; then
    echo "$BIN_DIR/llama-server"
    return 0
  fi
  local found
  found="$(find "$BIN_DIR" -maxdepth 3 -type f -name 'llama-server' -perm -111 2>/dev/null | head -n 1 || true)"
  if [[ -n "$found" ]]; then
    echo "$found"
    return 0
  fi
  return 1
}

resolve_llama_release_url() {
  local suffix="$1"
  local tag="${LLAMA_CPP_TAG:-}"
  local json
  json="$(curl -fsSL --retry 2 --max-time 20 "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5")"
  node --input-type=module -e '
    import fs from "node:fs";
    const suffix = process.argv[1];
    const requestedTag = process.argv[2] || "";
    const releases = JSON.parse(fs.readFileSync(0, "utf8"));
    for (const rel of releases) {
      if (requestedTag && rel.tag_name !== requestedTag) continue;
      const asset = (rel.assets || []).find(a => a.name.startsWith("llama-") && a.name.endsWith(suffix));
      if (asset) {
        console.log(`${rel.tag_name}\t${asset.name}\t${asset.browser_download_url}`);
        process.exit(0);
      }
    }
    process.exit(2);
  ' "$suffix" "$tag" <<< "$json"
}

find_installed_model() {
  if [[ -s "$MODEL_PATH" ]]; then
    echo "$MODEL_PATH"
    return 0
  fi
  local found
  found="$(find "$MODEL_DIR" -maxdepth 1 -type f -name '*.gguf' -size +1M 2>/dev/null | sort | head -n 1 || true)"
  if [[ -n "$found" ]]; then
    echo "$found"
    return 0
  fi
  return 1
}

print_plan_json() {
  compute_plan
  local bin_path=""
  bin_path="$(find_llama_bin || true)"
  local installed_model=""
  installed_model="$(find_installed_model || true)"
  local model_exists="false"
  local effective_model_path="$MODEL_PATH"
  local effective_model_file="$MODEL_FILE"
  local effective_quant="$QUANT"
  if [[ -n "$installed_model" ]]; then
    model_exists="true"
    effective_model_path="$installed_model"
    effective_model_file="$(basename "$installed_model")"
    local qmatch
    qmatch="$(echo "$effective_model_file" | sed -nE 's/.*instruct-(q[0-9]+_[a-z0-9_]+)\.gguf$/\1/Ip' | tr '[:lower:]' '[:upper:]')"
    [[ -n "$qmatch" ]] && effective_quant="$qmatch"
  fi
  cat <<EOF
{
  "environment": "$ENV_KIND",
  "os": "$OS",
  "arch": "$ARCH",
  "cpus": $CPUS,
  "totalRamMb": $TOTAL_RAM_MB,
  "availableRamMb": $AVAIL_RAM_MB,
  "freeDiskMb": $FREE_DISK_MB,
  "cpuFlags": "$CPU_FLAGS",
  "hasNvidiaGpu": $NVIDIA,
  "hasVulkan": $VULKAN,
  "backend": "$BACKEND",
  "assetSuffix": "$ASSET_SUFFIX",
  "quantization": "$effective_quant",
  "modelRepo": "$MODEL_REPO",
  "modelFile": "$effective_model_file",
  "estimatedModelMb": $MODEL_MB,
  "threads": $THREADS,
  "contextSize": $CTX,
  "gpuLayers": $GPU_LAYERS,
  "host": "$HOST",
  "port": $PORT,
  "binaryInstalled": $( [[ -n "$bin_path" ]] && echo true || echo false ),
  "binaryPath": $( [[ -n "$bin_path" ]] && echo "\"$bin_path\"" || echo null ),
  "modelInstalled": $model_exists,
  "modelPath": "$effective_model_path"
}
EOF
}

do_install() {
  compute_plan
  mkdir -p "$BIN_DIR" "$MODEL_DIR"

  echo "[QWEN-INSTALL] Ambiente=$ENV_KIND OS=$OS/$ARCH CPUs=$CPUS RAM_avail=${AVAIL_RAM_MB}MB Disco=${FREE_DISK_MB}MB"
  echo "[QWEN-INSTALL] Plano selecionado: backend=$BACKEND quant=$QUANT threads=$THREADS ctx=$CTX ngl=$GPU_LAYERS"

  local existing_bin=""
  existing_bin="$(find_llama_bin || true)"
  if [[ -n "$existing_bin" ]]; then
    echo "[QWEN-INSTALL] Binário já instalado: $existing_bin"
  else
    local rel_info
    rel_info="$(resolve_llama_release_url "$ASSET_SUFFIX")" || {
      echo "ERRO: nenhum asset llama.cpp encontrado para sufixo '$ASSET_SUFFIX'." >&2
      exit 1
    }
    local rel_tag asset_name asset_url
    IFS=$'\t' read -r rel_tag asset_name asset_url <<< "$rel_info"
    echo "[QWEN-INSTALL] Baixando $asset_name ($rel_tag)..."
    local archive_path="$INSTALL_DIR/$asset_name"
    curl -fL --retry 3 --progress-bar -o "$archive_path" "$asset_url"
    tar -xzf "$archive_path" -C "$BIN_DIR"
    rm -f "$archive_path"

    existing_bin="$(find_llama_bin || true)"
    if [[ -z "$existing_bin" ]]; then
      echo "ERRO: arquivo extraído não contém executável llama-server em $BIN_DIR." >&2
      exit 1
    fi
    ln -sf "$existing_bin" "$BIN_DIR/llama-server" 2>/dev/null || true
    echo "[QWEN-INSTALL] Binário instalado com sucesso: $existing_bin"
  fi

  local bin_dir_libs
  bin_dir_libs="$(dirname "$existing_bin")"
  LD_LIBRARY_PATH="${bin_dir_libs}:${LD_LIBRARY_PATH:-}" "$existing_bin" --version | head -n 3 || true

  if [[ -s "$MODEL_PATH" ]]; then
    echo "[QWEN-INSTALL] Modelo GGUF já instalado: $MODEL_PATH"
  else
    local model_url="https://huggingface.co/$MODEL_REPO/resolve/main/$MODEL_FILE"
    echo "[QWEN-INSTALL] Baixando $MODEL_FILE (~${MODEL_MB} MB) de Hugging Face..."
    local tmp_model="$MODEL_PATH.part"
    curl -fL --retry 3 --progress-bar -o "$tmp_model" "$model_url"
    mv "$tmp_model" "$MODEL_PATH"
    echo "[QWEN-INSTALL] Modelo salvo em: $MODEL_PATH"
  fi

  echo "[QWEN-INSTALL] Concluído. Execute: bash scripts/install-qwen-local.sh --start"
}

is_llama_healthy() {
  local body
  body="$(curl -sf --max-time 2 -H 'Accept: application/json' "http://$HOST:$PORT/health" 2>/dev/null || true)"
  [[ "$body" == *'"status":"ok"'* || "$body" == *'"status": "ok"'* ]]
}

do_start() {
  compute_plan
  local bin_path
  bin_path="$(find_llama_bin)" || {
    echo "ERRO: llama-server não instalado. Execute --install primeiro." >&2
    exit 1
  }
  local effective_model_path
  effective_model_path="$(find_installed_model || true)"
  if [[ -z "$effective_model_path" ]]; then
    echo "ERRO: modelo GGUF não encontrado em $MODEL_PATH. Execute --install primeiro." >&2
    exit 1
  fi

  if is_llama_healthy; then
    echo "[QWEN-START] llama-server já está ativo em http://$HOST:$PORT"
    exit 0
  fi

  local bin_dir_libs
  bin_dir_libs="$(dirname "$bin_path")"
  mkdir -p "$INSTALL_DIR"
  echo "[QWEN-START] Iniciando $bin_path em http://$HOST:$PORT (model=$(basename "$effective_model_path") t=$THREADS c=$CTX ngl=$GPU_LAYERS)..."
  LD_LIBRARY_PATH="${bin_dir_libs}:${LD_LIBRARY_PATH:-}" \
    nohup "$bin_path" \
      -m "$effective_model_path" \
      --host "$HOST" \
      --port "$PORT" \
      -t "$THREADS" \
      -c "$CTX" \
      -ngl "$GPU_LAYERS" \
      --jinja \
      --alias "$MODEL_ALIAS" \
      > "$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PID_FILE"

  for i in $(seq 1 60); do
    if is_llama_healthy; then
      echo "[QWEN-START] Pronto (PID=$pid) em http://$HOST:$PORT/v1"
      exit 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "ERRO: llama-server encerrou inesperadamente. Log:" >&2
      tail -n 40 "$LOG_FILE" >&2 || true
      exit 1
    fi
    sleep 1
  done

  echo "ERRO: timeout aguardando /health em http://$HOST:$PORT." >&2
  tail -n 40 "$LOG_FILE" >&2 || true
  exit 1
}

do_stop() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      sleep 1
      kill -9 "$pid" 2>/dev/null || true
      echo "[QWEN-STOP] Processo $pid encerrado."
    fi
    rm -f "$PID_FILE"
  else
    echo "[QWEN-STOP] Nenhum PID registrado em $PID_FILE."
  fi
}

do_status() {
  print_plan_json
  if is_llama_healthy; then
    echo "SERVER_HEALTH=OK (http://$HOST:$PORT)"
  else
    echo "SERVER_HEALTH=DOWN (http://$HOST:$PORT)"
  fi
}

case "$MODE" in
  --plan) print_plan_json ;;
  --install) do_install ;;
  --start) do_start ;;
  --stop) do_stop ;;
  --status) do_status ;;
  *)
    echo "Uso: $0 [--plan|--install|--start|--stop|--status]" >&2
    exit 1
    ;;
esac
