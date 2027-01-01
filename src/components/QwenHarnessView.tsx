import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Play,
  RefreshCw,
  Send,
  Server,
  Terminal,
  Wrench,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MCP_GRID_TOOLS } from '../server/mcpGridSchema';
import {
  computeWireComparisonStats,
  encodeCompactJsonWire,
  encodeStv1Wire,
  formatBytesMb,
  formatLatencyMs,
  formatUptimeCompact,
  resolveHarnessAxis,
  type HarnessUsageMetrics,
  type HarnessWireFormat,
  type RuntimeResourceSnapshot,
  type WireComparisonStats,
} from '../shared/stv1Wire';

interface AssistantStatus {
  configured: boolean;
  reachable: boolean | null;
  probeLatencyMs: number | null;
  probeError: string | null;
  availableModels: string[];
  endpointHost: string | null;
  model: string;
  mcpEndpoint: string;
  protocol: string;
  wireProtocol: string;
  toolCount: number;
  resources?: RuntimeResourceSnapshot;
  source?: 'env' | 'local-binary' | 'none';
  localInstall?: {
    binaryInstalled: boolean;
    modelInstalled: boolean;
    backend: string;
    quantization: string | null;
    modelFile: string | null;
    threads: number;
    contextSize: number;
  };
  errorCode: string | null;
  hint: string;
}

interface ExecutedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  stv1Wire: string;
  compactJson: string;
  latencyMs: number;
  ok: boolean;
  error?: string;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  ok?: boolean;
  code?: string;
  model?: string;
  wireFormat?: HarnessWireFormat;
  wirePayload?: string;
  wireStats?: WireComparisonStats;
  latencyMs?: number;
  usage?: HarnessUsageMetrics;
  resources?: RuntimeResourceSnapshot;
  toolCalls?: ExecutedToolCall[];
}

interface HarnessLogEntry {
  id: string;
  timestamp: string;
  kind: 'mcp' | 'qwen' | 'probe';
  label: string;
  axis: string;
  wire: string;
  latencyMs: number;
  ok: boolean;
  detail: string;
  tokens?: number | null;
  rssMb?: number | null;
}

type HarnessTab = 'chat' | 'inspector' | 'log';
type RuntimeProfileKey = 'ibm-local' | 'ci-runner' | 'aistudio-cloud';

function defaultArgsForTool(name: string): string {
  if (name === 'search_global_infra_and_places') {
    return '{\n  "query": "Av. Paulista, SP"\n}';
  }
  if (name === 'get_ons_realtime_balance') {
    return '{\n  "subsystem": "SIN"\n}';
  }
  return '{}';
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

const RUNTIME_PROFILES: Record<
  RuntimeProfileKey,
  { label: string; command: string; note: string }
> = {
  'ibm-local': {
    label: 'IBM Server System x / Local',
    note: 'Sem API externa: detecta CPU/RAM/GPU, baixa o binário e sobe em 127.0.0.1:11435.',
    command: `npm run qwen:plan
npm run qwen:install
npm run qwen:start
# Opcional: bridge Python MCP em paralelo
python3 harness/openinframap_mcp_bridge.py \\
  "Qual a capacidade solar UFV ativa no ONS?"`,
  },
  'ci-runner': {
    label: 'CI Runner',
    note: 'Auto-instala e valida o plano de hardware no Ubuntu 24.04 sem API.',
    command: `CI=true npm run qwen:plan
CI=true npm run qwen:install
CI=true npm run qwen:start
npm run qwen:status`,
  },
  'aistudio-cloud': {
    label: 'Google AI Studio',
    note: 'Instala llama-server (CPU AVX2/AVX-512) + Q4_K_M localmente no sandbox.',
    command: `npm run qwen:install
npm run qwen:start
# Ou clique em "Iniciar Qwen Local" ao lado (sem API externa).`,
  },
};

export function QwenHarnessView() {
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [probing, setProbing] = useState(false);
  const [activeTab, setActiveTab] = useState<HarnessTab>('chat');
  const [wireFormat, setWireFormat] = useState<HarnessWireFormat>('stv1');
  const [runtimeProfile, setRuntimeProfile] = useState<RuntimeProfileKey>('ibm-local');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [selectedTool, setSelectedTool] = useState<string>(MCP_GRID_TOOLS[0].name);
  const [toolArgsJson, setToolArgsJson] = useState<string>(defaultArgsForTool(MCP_GRID_TOOLS[0].name));
  const [mcpRunning, setMcpRunning] = useState(false);
  const [mcpResult, setMcpResult] = useState<string | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);

  const [prompt, setPrompt] = useState<string>(
    'Resumo da capacidade solar UFV ativa no ONS e status das 12 APIs SINtegre.'
  );
  const [useMcpTools, setUseMcpTools] = useState<boolean>(true);
  const [qwenRunning, setQwenRunning] = useState(false);
  const [startingLocal, setStartingLocal] = useState(false);
  const [localStartError, setLocalStartError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  const [logs, setLogs] = useState<HarnessLogEntry[]>([]);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [proofState, setProofState] = useState<'AGUARDANDO' | 'PASS' | 'ERRO'>('AGUARDANDO');
  const [sessionTokens, setSessionTokens] = useState<{
    prompt: number;
    completion: number;
    total: number;
    measuredCalls: number;
  }>({ prompt: 0, completion: 0, total: 0, measuredCalls: 0 });

  const appendLog = useCallback((entry: Omit<HarnessLogEntry, 'id' | 'timestamp'>) => {
    setLogs((prev) => [
      {
        ...entry,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: nowTimeLabel(),
      },
      ...prev.slice(0, 79),
    ]);
  }, []);

  const loadStatus = useCallback(
    async (probe = false) => {
      if (probe) setProbing(true);
      try {
        const resp = await fetch(probe ? '/api/assistant/status?probe=1' : '/api/assistant/status');
        if (resp.ok) {
          const data = (await resp.json()) as AssistantStatus;
          setStatus(data);
          if (probe) {
            appendLog({
              kind: 'probe',
              label: 'GET /api/assistant/status?probe=1',
              axis: 'SYS',
              wire: `STv1|sys|probe_models|host=${data.endpointHost ?? 'unset'}|p=active-workspace`,
              latencyMs: data.probeLatencyMs ?? 0,
              ok: Boolean(data.reachable),
              detail: data.reachable
                ? `Online (${data.availableModels.length} modelos)`
                : data.probeError ?? data.errorCode ?? 'Offline',
              rssMb: data.resources?.processRssMb ?? null,
            });
          }
        }
      } catch {
        // leave previous state intact
      } finally {
        if (probe) setProbing(false);
      }
    },
    [appendLog]
  );

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  const handleStartLocalQwen = useCallback(async () => {
    setStartingLocal(true);
    setLocalStartError(null);
    try {
      const resp = await fetch('/api/assistant/local/start', { method: 'POST' });
      const json = (await resp.json()) as { ok?: boolean; error?: string };
      if (!resp.ok || !json.ok) {
        setLocalStartError(json.error || `Falha ao iniciar Qwen local (HTTP ${resp.status}).`);
      } else {
        await loadStatus(true);
      }
    } catch (err) {
      setLocalStartError(err instanceof Error ? err.message : 'Erro de rede ao iniciar llama-server local.');
    } finally {
      setStartingLocal(false);
    }
  }, [loadStatus]);

  const parsedToolArgs = useMemo<{ ok: true; value: Record<string, unknown> } | { ok: false }>((
  ) => {
    try {
      const val = JSON.parse(toolArgsJson) as unknown;
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        return { ok: true, value: val as Record<string, unknown> };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }, [toolArgsJson]);

  const inspectorPreview = useMemo(() => {
    const args = parsedToolArgs.ok ? parsedToolArgs.value : {};
    const rpcPayload = {
      jsonrpc: '2.0' as const,
      id: 1,
      method: 'tools/call' as const,
      params: { name: selectedTool, arguments: args },
    };
    const prettyJson = JSON.stringify(rpcPayload, null, 2);
    const compactJson = encodeCompactJsonWire('tools/call', rpcPayload.params, 1);
    const stv1 = encodeStv1Wire(selectedTool, args);
    const stats = computeWireComparisonStats(stv1, compactJson);
    const axis = resolveHarnessAxis(selectedTool);
    return { prettyJson, compactJson, stv1, stats, axis };
  }, [parsedToolArgs, selectedTool]);

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      // clipboard blocked in headless/restricted iframe
    }
  }, []);

  function handleSelectTool(name: string) {
    setSelectedTool(name);
    setToolArgsJson(defaultArgsForTool(name));
    setMcpResult(null);
    setMcpError(null);
  }

  async function runMcpMethod(method: 'initialize' | 'tools/list' | 'tools/call') {
    setMcpRunning(true);
    setMcpError(null);
    setMcpResult(null);
    const started = performance.now();
    let wireLabel = encodeStv1Wire(method, {});
    let axis = resolveHarnessAxis(method);
    try {
      let params: Record<string, unknown> = {};
      if (method === 'initialize') {
        params = { protocolVersion: '2024-11-05' };
        wireLabel = encodeStv1Wire('initialize', { v: '2024-11-05' });
      } else if (method === 'tools/call') {
        if (!parsedToolArgs.ok) {
          throw new Error('JSON de argumentos inválido.');
        }
        params = { name: selectedTool, arguments: parsedToolArgs.value };
        wireLabel = encodeStv1Wire(selectedTool, parsedToolArgs.value);
        axis = resolveHarnessAxis(selectedTool);
      }

      const payload = {
        jsonrpc: '2.0',
        id: Date.now(),
        method,
        params,
      };

      const resp = await fetch('/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await resp.json()) as { error?: { code?: number; message?: string } };
      const latency = Math.round(performance.now() - started);
      setLastLatencyMs(latency);
      setMcpResult(JSON.stringify(json, null, 2));
      const ok = resp.ok && !json.error;
      setProofState(ok ? 'PASS' : 'ERRO');
      if (!ok) {
        setMcpError(`HTTP ${resp.status} retornado pelo endpoint JSON-RPC 2.0.`);
      }
      appendLog({
        kind: 'mcp',
        label: method === 'tools/call' ? `tools/call · ${selectedTool}` : method,
        axis,
        wire: wireFormat === 'stv1' ? wireLabel : encodeCompactJsonWire(method, params, payload.id),
        latencyMs: latency,
        ok,
        detail: ok ? 'JSON-RPC 2.0 OK' : json.error?.message ?? `HTTP ${resp.status}`,
        rssMb: status?.resources?.processRssMb ?? null,
      });
    } catch (err) {
      const latency = Math.round(performance.now() - started);
      const msg = err instanceof Error ? err.message : 'Erro ao executar chamada MCP.';
      setMcpError(msg);
      setProofState('ERRO');
      appendLog({
        kind: 'mcp',
        label: method,
        axis,
        wire: wireLabel,
        latencyMs: latency,
        ok: false,
        detail: msg,
      });
    } finally {
      setMcpRunning(false);
    }
  }

  async function sendToQwen(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || qwenRunning) return;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: trimmed,
      timestamp: nowTimeLabel(),
    };
    const history = messages
      .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.ok))
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));

    setMessages((prev) => [...prev, userMsg]);
    setPrompt('');
    setQwenRunning(true);
    const started = performance.now();

    try {
      const resp = await fetch('/api/assistant/qwen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: trimmed,
          useMcpTools,
          wireFormat,
          history,
        }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        code?: string;
        model?: string;
        reply?: string;
        error?: string;
        wireFormat?: HarnessWireFormat;
        wirePayload?: string;
        wireStats?: WireComparisonStats;
        latencyMs?: number;
        usage?: HarnessUsageMetrics;
        resources?: RuntimeResourceSnapshot;
        toolCalls?: ExecutedToolCall[];
      };
      const totalLatency = json.latencyMs ?? Math.round(performance.now() - started);
      setLastLatencyMs(totalLatency);
      if (json.resources) {
        setStatus((prev) => (prev ? { ...prev, resources: json.resources } : prev));
      }
      if (json.ok) {
        setProofState('PASS');
        if (json.usage?.totalTokens !== null && json.usage?.totalTokens !== undefined) {
          setSessionTokens((prev) => ({
            prompt: prev.prompt + (json.usage?.promptTokens ?? 0),
            completion: prev.completion + (json.usage?.completionTokens ?? 0),
            total: prev.total + (json.usage?.totalTokens ?? 0),
            measuredCalls: prev.measuredCalls + 1,
          }));
        }
      } else {
        setProofState('ERRO');
      }

      const assistantMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: json.ok ? json.reply || '(Resposta vazia)' : json.error || 'Erro no upstream Qwen.',
        timestamp: nowTimeLabel(),
        ok: json.ok,
        code: json.code,
        model: json.model ?? status?.model,
        wireFormat: json.wireFormat ?? wireFormat,
        wirePayload: json.wirePayload,
        wireStats: json.wireStats,
        latencyMs: totalLatency,
        usage: json.usage,
        resources: json.resources,
        toolCalls: json.toolCalls ?? [],
      };
      setMessages((prev) => [...prev, assistantMsg]);
      appendLog({
        kind: 'qwen',
        label: `chat · ${assistantMsg.model ?? 'Qwen'}`,
        axis: json.toolCalls?.length ? resolveHarnessAxis(json.toolCalls[0].name) : 'SYS',
        wire: json.wirePayload ?? '',
        latencyMs: totalLatency,
        ok: json.ok,
        detail: json.ok
          ? `${json.toolCalls?.length ?? 0} tool(s) MCP executada(s)`
          : json.code ?? 'QWEN_UPSTREAM_ERROR',
        tokens: json.usage?.totalTokens ?? null,
        rssMb: json.resources?.processRssMb ?? null,
      });
    } catch (err) {
      const totalLatency = Math.round(performance.now() - started);
      const errText = err instanceof Error ? err.message : 'Falha de rede ao chamar /api/assistant/qwen.';
      setProofState('ERRO');
      setLastLatencyMs(totalLatency);
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: errText,
          timestamp: nowTimeLabel(),
          ok: false,
          code: 'NETWORK_ERROR',
          latencyMs: totalLatency,
        },
      ]);
      appendLog({
        kind: 'qwen',
        label: 'chat · network error',
        axis: 'SYS',
        wire: '',
        latencyMs: totalLatency,
        ok: false,
        detail: errText,
      });
    } finally {
      setQwenRunning(false);
    }
  }

  const res = status?.resources;
  const proofColor =
    proofState === 'PASS'
      ? 'text-emerald-400'
      : proofState === 'ERRO'
        ? 'text-amber-400'
        : 'text-slate-300';

  return (
    <div className="max-w-[1440px] w-full mx-auto px-6 py-5 space-y-5">
      {/* Original DeepSeek Harness Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-2 text-lg font-semibold text-white">
              <Terminal className="w-5 h-5 text-sky-400" />
              <span>DeepSeek Harness · Qwen 0.5B Inspector</span>
            </div>
            <span className="px-2 py-0.5 text-[11px] font-mono rounded border border-emerald-700/60 bg-emerald-950/40 text-emerald-300">
              MCP JSON-RPC 2.0 → M2M
            </span>
          </div>
          <div className="text-xs text-slate-400">
            {res?.runtimeLabel ?? 'Detectando runtime...'} · Zod v4 · Python 3.11+ Bridge (Pydantic v2) · Sem inferência simulada
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Formato de transporte do Harness"
            className="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5"
          >
            <button
              type="button"
              onClick={() => setWireFormat('stv1')}
              className={`px-2.5 py-1 text-xs font-mono font-medium rounded transition-colors ${
                wireFormat === 'stv1'
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              STv1 Wire
            </button>
            <button
              type="button"
              onClick={() => setWireFormat('json')}
              className={`px-2.5 py-1 text-xs font-mono font-medium rounded transition-colors ${
                wireFormat === 'json'
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Compact JSON
            </button>
          </div>

          <button
            type="button"
            onClick={() => void loadStatus(Boolean(status?.configured))}
            disabled={probing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${probing ? 'animate-spin' : ''}`} />
            <span>{status?.configured ? 'Sondar /models' : 'Atualizar status'}</span>
          </button>
        </div>
      </div>

      {/* Live Usage & Resources Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="border border-slate-800 bg-[#0d1320] rounded-lg p-3.5 space-y-1">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide flex items-center gap-1.5">
            <Server className="w-3.5 h-3.5 text-sky-400" />
            <span>Upstream Qwen</span>
          </div>
          {status?.configured ? (
            <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-400 truncate">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {status.source === 'local-binary'
                  ? `Local (${status.endpointHost})`
                  : status.endpointHost ?? status.model}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-400">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {status?.localInstall?.binaryInstalled && status.localInstall.modelInstalled
                  ? 'Pronto p/ iniciar'
                  : 'QWEN_UPSTREAM_UNAVAILABLE'}
              </span>
            </div>
          )}
          <div className="text-[11px] font-mono text-slate-400 truncate">
            {status?.localInstall?.quantization
              ? `${status.localInstall.backend} · ${status.localInstall.quantization}`
              : status?.model ?? 'Qwen/Qwen2.5-Coder-0.5B-Instruct'}
          </div>
        </div>

        <div className="border border-slate-800 bg-[#0d1320] rounded-lg p-3.5 space-y-1">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide flex items-center gap-1.5">
            <Activity className="w-3.5 h-3.5 text-sky-400" />
            <span>Tokens / Economia STv1</span>
          </div>
          <div className="text-sm font-mono font-semibold text-white">
            {sessionTokens.measuredCalls > 0
              ? `${sessionTokens.total} tok`
              : `-${inspectorPreview.stats.reductionPct.toFixed(1).replace('.', ',')}%`}
          </div>
          <div className="text-[11px] font-mono text-slate-400 truncate">
            {sessionTokens.measuredCalls > 0
              ? `in ${sessionTokens.prompt} · out ${sessionTokens.completion}`
              : `${inspectorPreview.stats.stv1Bytes}B vs ${inspectorPreview.stats.jsonBytes}B JSON`}
          </div>
        </div>

        <div className="border border-slate-800 bg-[#0d1320] rounded-lg p-3.5 space-y-1">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide">Latência real</div>
          <div className="text-sm font-mono font-semibold text-white">
            {formatLatencyMs(lastLatencyMs ?? status?.probeLatencyMs)}
          </div>
          <div className="text-[11px] text-slate-400 truncate">
            {status?.toolCount ?? MCP_GRID_TOOLS.length} ferramentas MCP ativas
          </div>
        </div>

        <div className="border border-slate-800 bg-[#0d1320] rounded-lg p-3.5 space-y-1">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5 text-sky-400" />
            <span>Recursos do Host</span>
          </div>
          <div className="text-sm font-mono font-semibold text-white">
            {res ? `${res.cpuCount} vCPU · load ${res.loadAvg1m.toFixed(2)}` : '—'}
          </div>
          <div className="text-[11px] font-mono text-slate-400 truncate">
            {res
              ? `RAM ${formatBytesMb(res.usedMemMb)}/${formatBytesMb(res.totalMemMb)} · RSS ${formatBytesMb(res.processRssMb)}`
              : 'Lendo telemetria real...'}
          </div>
        </div>

        <div className="border border-slate-800 bg-[#0d1320] rounded-lg p-3.5 space-y-1">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide">Prova MCP</div>
          <div className={`text-sm font-mono font-semibold ${proofColor}`}>{proofState}</div>
          <div className="text-[11px] font-mono text-slate-400 truncate">
            {res ? `up ${formatUptimeCompact(res.uptimeSec)} · ${res.nodeVersion}` : 'JSON-RPC 2.0'}
          </div>
        </div>
      </div>

      {/* Harness Tabs */}
      <div className="flex items-center gap-1 border-b border-slate-800">
        {(
          [
            { id: 'chat', label: 'Chat & Uso' },
            { id: 'inspector', label: 'Inspector' },
            { id: 'log', label: `Log (${logs.length})` },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 text-xs font-semibold border-b-2 transition-colors ${
              activeTab === tab.id
                ? 'border-sky-400 text-white'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: Chat & Uso */}
      {activeTab === 'chat' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
          <section className="lg:col-span-2 border border-slate-800 bg-[#0d1320] rounded-lg flex flex-col min-h-[460px]">
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-800">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Bot className="w-4 h-4 text-sky-400" />
                <span>Chat DeepSeek Harness → Qwen + MCP</span>
              </div>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useMcpTools}
                  onChange={(e) => setUseMcpTools(e.target.checked)}
                  className="accent-sky-500"
                />
                <span>Ferramentas MCP (auto)</span>
              </label>
            </div>

            <div className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[460px]">
              {messages.length === 0 ? (
                <div className="border border-dashed border-slate-800 rounded-md p-5 text-xs text-slate-400 space-y-2">
                  <div className="text-slate-200 font-medium">
                    Conversa real com o servidor Qwen OpenAI-compatible ({status?.model ?? 'Qwen2.5-Coder-0.5B-Instruct'}).
                  </div>
                  <p>
                    Cada resposta exibe os recursos e o uso reais medidos nesta chamada: tokens (prompt/completion/total), latência real, protocolo{' '}
                    <code className="font-mono text-sky-300">{wireFormat === 'stv1' ? 'STv1 Wire' : 'Compact JSON'}</code>, ferramentas MCP acionadas e RAM/CPU do host.
                  </p>
                  <p className="text-amber-300/90">
                    {status?.configured
                      ? `Endpoint configurado: ${status.endpointHost}. Clique em "Sondar /models" ou envie uma pergunta.`
                      : 'Nenhum servidor Qwen em execução: inicie o binário local (sem API) ou configure QWEN_API_URL. Enquanto parado, o envio retorna explicitamente 503 QWEN_UPSTREAM_UNAVAILABLE (sem simulação).'}
                  </p>
                </div>
              ) : (
                messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`rounded-md border p-3.5 text-xs space-y-2 ${
                      msg.role === 'user'
                        ? 'ml-8 border-slate-700 bg-slate-900 text-slate-100'
                        : msg.ok
                          ? 'mr-4 border-emerald-800/60 bg-emerald-950/25 text-emerald-50'
                          : 'mr-4 border-amber-800/60 bg-amber-950/25 text-amber-100'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="font-semibold">
                        {msg.role === 'user'
                          ? 'Você'
                          : msg.ok
                            ? `OK · ${msg.model ?? 'Qwen'}`
                            : `ERRO · ${msg.code ?? 'UPSTREAM_ERROR'}`}
                      </span>
                      <span className="text-slate-400">
                        {msg.timestamp}
                        {msg.latencyMs !== undefined ? ` · ${formatLatencyMs(msg.latencyMs)}` : ''}
                      </span>
                    </div>

                    <p className="leading-relaxed whitespace-pre-wrap">{msg.content}</p>

                    {msg.role === 'assistant' && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-2 border-t border-slate-800/80 text-[10px] font-mono text-slate-300">
                        <span>
                          wire: <strong className="text-sky-300">{msg.wireFormat === 'json' ? 'JSON' : 'STv1'}</strong>
                          {msg.wireStats ? ` (-${msg.wireStats.reductionPct.toFixed(1)}%)` : ''}
                        </span>
                        <span>
                          tokens:{' '}
                          {msg.usage?.totalTokens !== null && msg.usage?.totalTokens !== undefined
                            ? `${msg.usage.promptTokens ?? 0}/${msg.usage.completionTokens ?? 0}/${msg.usage.totalTokens}`
                            : 'n/d'}
                        </span>
                        <span>mcp tools: {msg.toolCalls?.length ?? 0}</span>
                        {msg.resources && (
                          <span>
                            host: {msg.resources.runtimeLabel} · load {msg.resources.loadAvg1m.toFixed(2)} · RSS{' '}
                            {formatBytesMb(msg.resources.processRssMb)}
                          </span>
                        )}
                      </div>
                    )}

                    {msg.wirePayload && (
                      <pre className="bg-slate-950/90 border border-slate-800 rounded p-2 text-[10px] font-mono text-sky-200 overflow-x-auto">
                        {msg.wirePayload}
                      </pre>
                    )}

                    {msg.toolCalls && msg.toolCalls.length > 0 && (
                      <div className="space-y-1">
                        {msg.toolCalls.map((tc, idx) => (
                          <div
                            key={`${msg.id}-tc-${idx}`}
                            className="bg-slate-950/80 border border-slate-800 rounded px-2.5 py-1.5 text-[10px] font-mono text-emerald-300"
                          >
                            {tc.ok ? 'OK' : 'ERRO'} {tc.stv1Wire} ({formatLatencyMs(tc.latencyMs)})
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            <form
              onSubmit={(e) => void sendToQwen(e)}
              className="p-3.5 border-t border-slate-800 flex flex-col sm:flex-row gap-2"
            >
              <input
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Pergunte sobre ONS SIN, Solar UFV, EtanolDutos ou OpenInfraMap..."
                className="flex-1 px-3 py-2 text-xs bg-slate-950 border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500"
              />
              <button
                type="submit"
                disabled={qwenRunning || !prompt.trim()}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-sky-600 text-white hover:bg-sky-500 disabled:opacity-60 whitespace-nowrap"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{qwenRunning ? 'Executando...' : 'Enviar'}</span>
              </button>
            </form>
          </section>

          {/* Right Column: Adaptive Local Binary Installer & Environment Profiles */}
          <aside className="border border-slate-800 bg-[#0d1320] rounded-lg p-4 space-y-4">
            <div className="border border-slate-800 bg-slate-950/60 rounded-md p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-white uppercase tracking-wide">
                  Binário Local (Sem API)
                </h3>
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                    status?.configured
                      ? 'border-emerald-700/60 bg-emerald-950/40 text-emerald-300'
                      : status?.localInstall?.binaryInstalled && status.localInstall.modelInstalled
                        ? 'border-sky-700/60 bg-sky-950/40 text-sky-300'
                        : 'border-amber-700/60 bg-amber-950/40 text-amber-300'
                  }`}
                >
                  {status?.configured
                    ? 'ATIVO'
                    : status?.localInstall?.binaryInstalled && status.localInstall.modelInstalled
                      ? 'INSTALADO'
                      : 'PENDENTE'}
                </span>
              </div>
              {status?.localInstall && (
                <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px] font-mono text-slate-300">
                  <dt className="text-slate-400">Backend:</dt>
                  <dd className="text-right">{status.localInstall.backend}</dd>
                  <dt className="text-slate-400">Quant:</dt>
                  <dd className="text-right">{status.localInstall.quantization ?? '—'}</dd>
                  <dt className="text-slate-400">Threads/Ctx:</dt>
                  <dd className="text-right">
                    {status.localInstall.threads}t / {status.localInstall.contextSize}
                  </dd>
                  <dt className="text-slate-400">Binário/GGUF:</dt>
                  <dd className="text-right">
                    {status.localInstall.binaryInstalled ? 'OK' : '—'} /{' '}
                    {status.localInstall.modelInstalled ? 'OK' : '—'}
                  </dd>
                </dl>
              )}
              {!status?.configured &&
                status?.localInstall?.binaryInstalled &&
                status.localInstall.modelInstalled && (
                  <button
                    type="button"
                    onClick={() => void handleStartLocalQwen()}
                    disabled={startingLocal}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-60 transition-colors"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>{startingLocal ? 'Iniciando llama-server...' : 'Iniciar Qwen Local'}</span>
                  </button>
                )}
              {localStartError && (
                <p className="text-[11px] text-rose-300 leading-snug">{localStartError}</p>
              )}
            </div>

            <div className="space-y-1">
              <h3 className="text-xs font-semibold text-white uppercase tracking-wide">
                Perfis de Instalação &amp; Execução
              </h3>
              <p className="text-[11px] text-slate-400">
                Detecta CPU, RAM, disco, AVX2/AVX-512 e GPU (CUDA/Vulkan/Metal) automaticamente.
              </p>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(RUNTIME_PROFILES) as RuntimeProfileKey[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setRuntimeProfile(key)}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded border transition-colors ${
                    runtimeProfile === key
                      ? 'border-sky-500 bg-sky-950/60 text-sky-200'
                      : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {RUNTIME_PROFILES[key].label}
                </button>
              ))}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>{RUNTIME_PROFILES[runtimeProfile].note}</span>
                <button
                  type="button"
                  onClick={() => void handleCopy('profile-cmd', RUNTIME_PROFILES[runtimeProfile].command)}
                  className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 shrink-0 ml-2"
                >
                  {copiedKey === 'profile-cmd' ? (
                    <>
                      <Check className="w-3 h-3" />
                      <span>Copiado</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copiar</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="bg-slate-950 border border-slate-800 rounded-md p-3 text-[11px] font-mono text-slate-200 overflow-x-auto leading-relaxed">
                {RUNTIME_PROFILES[runtimeProfile].command}
              </pre>
            </div>

            {res && (
              <div className="border-t border-slate-800 pt-3 space-y-1.5 text-[11px] font-mono text-slate-300">
                <div className="text-[10px] uppercase tracking-wide text-slate-400 font-sans font-semibold">
                  Snapshot atual do servidor
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Ambiente:</span>
                  <span>{res.runtimeLabel}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Plataforma:</span>
                  <span>
                    {res.platform} / {res.arch}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">RAM host:</span>
                  <span>
                    {formatBytesMb(res.usedMemMb)} / {formatBytesMb(res.totalMemMb)} ({res.usedMemPct}%)
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Heap / RSS Node:</span>
                  <span>
                    {formatBytesMb(res.processHeapUsedMb)} / {formatBytesMb(res.processRssMb)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Load avg (1/5/15m):</span>
                  <span>
                    {res.loadAvg1m} / {res.loadAvg5m} / {res.loadAvg15m}
                  </span>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* TAB 2: Original 2-Stage Wire Inspector + Live MCP Tool Runner */}
      {activeTab === 'inspector' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
          {/* Left: Interactive MCP JSON-RPC 2.0 Runner */}
          <section className="border border-slate-800 bg-[#0d1320] rounded-lg p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <Wrench className="w-4 h-4 text-sky-400" />
                <span>Executor MCP (JSON-RPC 2.0 ao vivo)</span>
              </h3>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void runMcpMethod('initialize')}
                  disabled={mcpRunning}
                  className="px-2 py-1 text-[11px] font-mono rounded border border-slate-700 text-slate-200 hover:bg-slate-800"
                >
                  initialize
                </button>
                <button
                  type="button"
                  onClick={() => void runMcpMethod('tools/list')}
                  disabled={mcpRunning}
                  className="px-2 py-1 text-[11px] font-mono rounded border border-slate-700 text-slate-200 hover:bg-slate-800"
                >
                  tools/list
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="mcp-tool" className="block text-[11px] text-slate-400">
                Ferramenta MCP (<code className="font-mono text-slate-300">tools/call</code>)
              </label>
              <select
                id="mcp-tool"
                value={selectedTool}
                onChange={(e) => handleSelectTool(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-slate-900 border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-500"
              >
                {MCP_GRID_TOOLS.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                {MCP_GRID_TOOLS.find((t) => t.name === selectedTool)?.description}
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="mcp-args" className="block text-[11px] text-slate-400">
                Argumentos (JSON)
              </label>
              <textarea
                id="mcp-args"
                rows={4}
                value={toolArgsJson}
                onChange={(e) => setToolArgsJson(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-slate-950 border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-500"
              />
            </div>

            <button
              type="button"
              onClick={() => void runMcpMethod('tools/call')}
              disabled={mcpRunning}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-sky-600 text-white hover:bg-sky-500 disabled:opacity-60"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{mcpRunning ? 'Executando MCP...' : 'Executar tools/call'}</span>
            </button>

            {mcpError && (
              <div className="text-xs text-rose-300 bg-rose-950/50 border border-rose-800/60 rounded px-3 py-2">
                {mcpError}
              </div>
            )}

            {mcpResult && (
              <pre className="max-h-[340px] overflow-auto bg-slate-950 border border-slate-800 rounded-md p-3 text-[11px] font-mono text-emerald-200 whitespace-pre-wrap break-words">
                {mcpResult}
              </pre>
            )}
          </section>

          {/* Right: 2-Stage Wire Cards matching original DeepSeek Harness Inspector */}
          <section className="space-y-4">
            <div className="border border-slate-800 bg-[#0d1320] rounded-lg overflow-hidden">
              <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-800 text-[11px] font-mono uppercase tracking-wide text-slate-300">
                <span>1. MCP JSON-RPC 2.0</span>
                <button
                  type="button"
                  onClick={() => void handleCopy('rpc', inspectorPreview.prettyJson)}
                  className="inline-flex items-center gap-1 normal-case text-slate-400 hover:text-white"
                >
                  {copiedKey === 'rpc' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedKey === 'rpc' ? 'Copiado' : 'Copiar'}</span>
                </button>
              </div>
              <pre className="p-4 text-[11px] font-mono text-slate-200 overflow-x-auto bg-slate-950/60">
                {inspectorPreview.prettyJson}
              </pre>
            </div>

            <div className="border border-sky-800/60 bg-[#0d1320] rounded-lg overflow-hidden">
              <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-800 text-[11px] font-mono uppercase tracking-wide text-sky-300">
                <span>
                  2. HARNESS → QWEN 0.5B ({wireFormat === 'stv1' ? 'STv1 WIRE' : 'COMPACT JSON'})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void handleCopy(
                      'wire',
                      wireFormat === 'stv1' ? inspectorPreview.stv1 : inspectorPreview.compactJson
                    )
                  }
                  className="inline-flex items-center gap-1 normal-case text-slate-400 hover:text-white"
                >
                  {copiedKey === 'wire' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedKey === 'wire' ? 'Copiado' : 'Copiar'}</span>
                </button>
              </div>
              <div className="p-4 bg-slate-950/80 space-y-3">
                <pre className="text-xs font-mono text-sky-200 whitespace-pre-wrap break-all">
                  {wireFormat === 'stv1' ? inspectorPreview.stv1 : inspectorPreview.compactJson}
                </pre>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800 text-[11px] font-mono text-slate-400">
                  <span>fn: {selectedTool}</span>
                  <span>
                    {inspectorPreview.stats.stv1Bytes}B STv1 vs {inspectorPreview.stats.jsonBytes}B JSON (-
                    {inspectorPreview.stats.reductionPct.toFixed(1)}%)
                  </span>
                  <span>eixo: {inspectorPreview.axis}</span>
                </div>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: Real Session Log */}
      {activeTab === 'log' && (
        <section className="border border-slate-800 bg-[#0d1320] rounded-lg overflow-hidden">
          {logs.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              Nenhuma chamada registrada nesta sessão ainda. Execute uma ferramenta MCP, sonde /models ou envie uma mensagem no chat.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-950/80 border-b border-slate-800 text-[11px] text-slate-400">
                  <tr>
                    <th className="px-4 py-2.5">Hora</th>
                    <th className="px-4 py-2.5">Canal</th>
                    <th className="px-4 py-2.5">Eixo</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5">Latência</th>
                    <th className="px-4 py-2.5">Tokens</th>
                    <th className="px-4 py-2.5">RSS</th>
                    <th className="px-4 py-2.5">Detalhe / Wire</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {logs.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-900/50">
                      <td className="px-4 py-2 text-slate-400 whitespace-nowrap">{entry.timestamp}</td>
                      <td className="px-4 py-2 text-slate-100 whitespace-nowrap">{entry.label}</td>
                      <td className="px-4 py-2 text-sky-300 whitespace-nowrap">{entry.axis}</td>
                      <td
                        className={`px-4 py-2 whitespace-nowrap font-semibold ${
                          entry.ok ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {entry.ok ? 'OK' : 'ERRO'}
                      </td>
                      <td className="px-4 py-2 text-slate-200 whitespace-nowrap">
                        {formatLatencyMs(entry.latencyMs)}
                      </td>
                      <td className="px-4 py-2 text-slate-300 whitespace-nowrap">
                        {entry.tokens ?? '—'}
                      </td>
                      <td className="px-4 py-2 text-slate-300 whitespace-nowrap">
                        {entry.rssMb ? formatBytesMb(entry.rssMb) : '—'}
                      </td>
                      <td className="px-4 py-2 text-slate-400 max-w-[360px] truncate" title={entry.wire}>
                        {entry.detail} {entry.wire ? `· ${entry.wire}` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
