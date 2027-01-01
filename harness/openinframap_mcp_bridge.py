#!/usr/bin/env python3
"""
OpenInfraMap ONS SIN — DeepSeek Harness · Python 3.11+ MCP Bridge (Pydantic v2)

Conecta um servidor OpenAI-compatible (llama-server, Ollama ou vLLM rodando
Qwen2.5-Coder-0.5B-Instruct ou superior em IBM Server System x, CI Runner ou local)
ao endpoint JSON-RPC 2.0 `POST /api/mcp` do backend OpenInfraMap ONS SIN.

Regra Zero: nunca simula inferência. Se o endpoint Qwen ou o backend MCP
estiverem indisponíveis, falha explicitamente com código de saída != 0.

Uso:
  export MCP_ENDPOINT_URL="http://localhost:3000/api/mcp"
  export QWEN_API_URL="http://localhost:8080/v1"
  export QWEN_MODEL="Qwen/Qwen2.5-Coder-0.5B-Instruct"
  export QWEN_RUNTIME_LABEL="IBM Server System x"
  python3 harness/openinframap_mcp_bridge.py "Qual a capacidade solar UFV ativa no ONS?"
"""

from __future__ import annotations

import json
import os
import platform
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError

AXIS_BY_TOOL: dict[str, str] = {
    "search_global_infra_and_places": "oim",
    "get_ons_realtime_balance": "sin",
    "get_ons_solar_capacity": "sin",
    "get_sinmaps_counts": "grid",
    "get_sintegre_api_status": "grid",
    "run_vuc_validation": "vuc",
}


class JsonRpcRequest(BaseModel):
    jsonrpc: Literal["2.0"] = "2.0"
    id: int | str
    method: Literal["initialize", "tools/list", "tools/call"]
    params: dict[str, Any] = Field(default_factory=dict)


class JsonRpcErrorObject(BaseModel):
    code: int
    message: str
    data: Any | None = None


class JsonRpcResponse(BaseModel):
    jsonrpc: Literal["2.0"]
    id: int | str | None
    result: dict[str, Any] | None = None
    error: JsonRpcErrorObject | None = None


class QwenMessage(BaseModel):
    role: Literal["system", "user", "assistant", "tool"]
    content: str | None = None
    tool_calls: list[dict[str, Any]] | None = None


class HarnessError(RuntimeError):
    """Explicit typed upstream or protocol error (never silent fallback)."""


def encode_stv1_wire(fn_name: str, args: dict[str, Any], profile: str = "active-workspace") -> str:
    axis = AXIS_BY_TOOL.get(fn_name.strip(), "grid")
    pairs: list[str] = []
    for key in sorted(args.keys()):
        val = args[key]
        if val is None:
            continue
        rendered = json.dumps(val, ensure_ascii=False) if isinstance(val, (dict, list)) else str(val)
        cleaned = rendered.replace("\n", " ").replace("|", " ").replace(";", " ").strip()
        if cleaned:
            pairs.append(f"{key}={cleaned}")
    body = ";".join(pairs) if pairs else "_"
    return f"STv1|{axis}|{fn_name}|{body}|p={profile}"


def post_json(url: str, payload: dict[str, Any], headers: dict[str, str] | None = None, timeout: float = 30.0) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8")
    req_headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:500]
        raise HarnessError(f"HTTP {exc.code} ao chamar {url}: {body}") from exc
    except urllib.error.URLError as exc:
        raise HarnessError(f"Endpoint indisponível ({url}): {exc.reason}") from exc


def call_mcp(endpoint: str, req_id: int, method: Literal["initialize", "tools/list", "tools/call"], params: dict[str, Any] | None = None) -> JsonRpcResponse:
    rpc_req = JsonRpcRequest(id=req_id, method=method, params=params or {})
    raw = post_json(endpoint, rpc_req.model_dump())
    try:
        parsed = JsonRpcResponse.model_validate(raw)
    except ValidationError as exc:
        raise HarnessError(f"Resposta MCP fora do esquema JSON-RPC 2.0: {exc}") from exc
    if parsed.error is not None:
        raise HarnessError(f"MCP error {parsed.error.code}: {parsed.error.message}")
    return parsed


def call_qwen(
    base_url: str,
    model: str,
    api_key: str,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
) -> tuple[QwenMessage, dict[str, Any]]:
    endpoint = base_url.rstrip("/") + "/chat/completions"
    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": 0.1,
    }
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"

    headers: dict[str, str] = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    raw = post_json(endpoint, payload, headers=headers, timeout=60.0)
    choices = raw.get("choices")
    if not isinstance(choices, list) or not choices:
        raise HarnessError(f"Resposta inválida do servidor Qwen ({endpoint}): campo choices ausente.")
    usage = raw.get("usage") if isinstance(raw.get("usage"), dict) else {}
    return QwenMessage.model_validate(choices[0]["message"]), usage


def main() -> int:
    t0 = time.monotonic()
    mcp_url = os.environ.get("MCP_ENDPOINT_URL", "http://localhost:3000/api/mcp").strip()
    qwen_url = os.environ.get("QWEN_API_URL", "").strip()
    qwen_model = os.environ.get("QWEN_MODEL", "Qwen/Qwen2.5-Coder-0.5B-Instruct").strip()
    qwen_key = os.environ.get("QWEN_API_KEY", "").strip()
    runtime_label = os.environ.get("QWEN_RUNTIME_LABEL", "").strip() or (
        "CI Runner" if os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS") else f"Local ({platform.node() or 'host'})"
    )

    if not qwen_url:
        print(
            "ERRO [QWEN_UPSTREAM_UNAVAILABLE]: defina QWEN_API_URL (ex.: http://localhost:8080/v1) antes de executar o Harness.",
            file=sys.stderr,
        )
        return 2

    prompt = " ".join(sys.argv[1:]).strip()
    if not prompt:
        print("Uso: python3 harness/openinframap_mcp_bridge.py \"<pergunta sobre o SIN ou OpenInfraMap>\"", file=sys.stderr)
        return 2

    init_resp = call_mcp(mcp_url, 1, "initialize", {"protocolVersion": "2024-11-05"})
    tools_resp = call_mcp(mcp_url, 2, "tools/list")
    raw_tools = (tools_resp.result or {}).get("tools", [])

    openai_tools = [
        {
            "type": "function",
            "function": {
                "name": t["name"],
                "description": t["description"],
                "parameters": t["inputSchema"],
            },
        }
        for t in raw_tools
    ]

    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": (
                "Você é o assistente técnico do DeepSeek Harness no OpenInfraMap ONS SIN. "
                "Nunca invente números: use sempre as ferramentas MCP fornecidas e responda em português do Brasil."
            ),
        },
        {"role": "user", "content": prompt},
    ]

    print(f"[HARNESS] runtime={runtime_label} model={qwen_model} server={(init_resp.result or {}).get('serverInfo', {})}", file=sys.stderr)
    first_reply, usage_1 = call_qwen(qwen_url, qwen_model, qwen_key, messages, openai_tools)
    total_prompt_tokens = int(usage_1.get("prompt_tokens") or 0)
    total_completion_tokens = int(usage_1.get("completion_tokens") or 0)

    if first_reply.tool_calls:
        messages.append(first_reply.model_dump(exclude_none=True))
        for idx, tc in enumerate(first_reply.tool_calls, start=3):
            fn = tc["function"]
            fn_name = fn["name"]
            fn_args = json.loads(fn.get("arguments") or "{}")
            print(f"[STv1] {encode_stv1_wire(fn_name, fn_args)}", file=sys.stderr)
            tool_resp = call_mcp(mcp_url, idx, "tools/call", {"name": fn_name, "arguments": fn_args})
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": tc.get("id", f"call_{idx}"),
                    "content": json.dumps(tool_resp.result, ensure_ascii=False),
                }
            )
        final_reply, usage_2 = call_qwen(qwen_url, qwen_model, qwen_key, messages)
        total_prompt_tokens += int(usage_2.get("prompt_tokens") or 0)
        total_completion_tokens += int(usage_2.get("completion_tokens") or 0)
        print(final_reply.content or "")
    else:
        print(first_reply.content or "")

    elapsed_ms = int((time.monotonic() - t0) * 1000)
    total_tokens = total_prompt_tokens + total_completion_tokens
    load_str = f"{os.getloadavg()[0]:.2f}" if hasattr(os, "getloadavg") else "n/a"
    print(
        f"[USAGE] latency_ms={elapsed_ms} prompt_tokens={total_prompt_tokens} "
        f"completion_tokens={total_completion_tokens} total_tokens={total_tokens} load_1m={load_str}",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except HarnessError as err:
        print(f"ERRO [HARNESS]: {err}", file=sys.stderr)
        raise SystemExit(1)
