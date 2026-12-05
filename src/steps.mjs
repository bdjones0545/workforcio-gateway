// What an agent is doing while it works. A small Hermes plugin (STEPS_PLUGIN, written into each agent's profile) appends
// one line per tool call to the file the gateway names in WORKFORCIO_STEPS_FILE, and at the end of each session the tokens
// it used per model; the gateway turns them into steps the owner sees and usage on the reply. Pure, so the adapter, the
// daemon and the tests share it.

export const STEPS_PLUGIN_NAME = "workforcio-steps";
export const STEPS_PLUGIN_YAML = `name: ${STEPS_PLUGIN_NAME}
version: "4"
description: "Shows the Workforcio owner each tool call while this agent works on a Workforcio message, and the tokens it used. Does nothing at any other time."
author: "Workforcio gateway"
hooks:
  - pre_tool_call
  - post_tool_call
  - on_session_end
`;
// While the gateway runs a message, each call's short purpose travels, and for the owner's run replay its arguments, the
// start and end of its result and its error, clipped here and clipped and redacted again by the gateway, which can keep
// them on the machine (shareToolOutput: false).
export const STEPS_PLUGIN_PY = `"""Workforcio steps: written by the Workforcio gateway. While the gateway runs this agent on a Workforcio message it sets
WORKFORCIO_STEPS_FILE, and each tool call is appended there as one JSON line, then the tokens the session used per model
(read from this profile's state.db). At any other time this does nothing."""
import json
import os
import sqlite3
import time

_KEYS = ("command", "code", "path", "file_path", "pattern", "query", "url", "urls", "goal", "task", "name", "action")


def _brief(args):
    if not isinstance(args, dict):
        return {}
    out = {}
    for key in _KEYS:
        value = args.get(key)
        if isinstance(value, str):
            out[key] = value[:400]
        elif isinstance(value, list) and value and isinstance(value[0], str):
            out[key] = [str(item)[:200] for item in value[:3]]
    return out


def _write(step):
    path = os.environ.get("WORKFORCIO_STEPS_FILE")
    if not path:
        return
    try:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(step, ensure_ascii=False, default=str) + "\\n")
    except Exception:
        pass


def _pre(tool_name="", args=None, tool_call_id="", **_):
    _write({"event": "start", "tool": str(tool_name)[:80], "input": _brief(args), "id": str(tool_call_id or "")[:120], "at": int(time.time() * 1000)})
    return None


def _text(value, limit):
    """Text for the run replay: the start and end of a long value, which is where commands print what matters."""
    if value is None:
        return ""
    if not isinstance(value, str):
        try:
            value = json.dumps(value, ensure_ascii=False, default=str)
        except Exception:
            value = str(value)
    if len(value) <= limit:
        return value
    head = limit * 3 // 4
    return value[:head] + "\\n…\\n" + value[-(limit - head):]


def _post(tool_name="", args=None, tool_call_id="", duration_ms=0, status="ok", result=None, error_type="", error_message="", **_):
    step = {"event": "end", "tool": str(tool_name)[:80], "input": _brief(args), "id": str(tool_call_id or "")[:120], "ok": status in (None, "ok"), "ms": int(duration_ms or 0), "at": int(time.time() * 1000)}
    step["args"] = _text(args, 3000)
    step["result"] = _text(result, 4000)
    if error_message or error_type:
        step["error"] = (str(error_type) + ": " if error_type else "") + str(error_message or "")[:600]
    _write(step)


def _usage(session_id):
    try:
        from hermes_constants import get_hermes_home
        home = str(get_hermes_home())
    except Exception:
        home = os.environ.get("HERMES_HOME", "")
    con = sqlite3.connect("file:" + os.path.join(home, "state.db") + "?mode=ro", uri=True, timeout=2)
    try:
        rows = con.execute(
            "SELECT model, billing_provider, sum(api_call_count), sum(input_tokens), sum(output_tokens), sum(cache_read_tokens), sum(reasoning_tokens), sum(estimated_cost_usd)"
            " FROM session_model_usage WHERE session_id = ? GROUP BY model, billing_provider",
            (session_id,),
        ).fetchall()
    finally:
        con.close()
    return [{"model": str(row[0])[:80], "provider": str(row[1] or "")[:40], "calls": int(row[2] or 0), "input": int(row[3] or 0), "output": int(row[4] or 0), "cacheRead": int(row[5] or 0), "reasoning": int(row[6] or 0), "cost": float(row[7] or 0)} for row in rows]


def _end(session_id="", turn_exit_reason="", **_):
    if not os.environ.get("WORKFORCIO_STEPS_FILE") or not session_id:
        return None
    # Why the run ended ("max_iterations_reached(30/30)" when it used all its steps); the last session to end is the run's own.
    _write({"event": "session_end", "session": str(session_id)[:120], "reason": str(turn_exit_reason or "")[:120], "at": int(time.time() * 1000)})
    try:
        models = _usage(str(session_id))
    except Exception:
        return None
    if models:
        _write({"event": "usage", "session": str(session_id)[:120], "models": models, "at": int(time.time() * 1000)})
    return None


def register(ctx):
    ctx.register_hook("pre_tool_call", _pre)
    ctx.register_hook("post_tool_call", _post)
    ctx.register_hook("on_session_end", _end)
`;

/** Anything shaped like a credential, replaced before text leaves the machine. */
export const redactSecrets = (text) => String(text).replace(/\b(?:sk|xai|wfa|wfc|wfg|ghp|gho|github_pat)[-_][A-Za-z0-9._-]{8,}|\beyJ[A-Za-z0-9._-]{16,}|[A-Za-z0-9+/_=-]{40,}/g, "[redacted]");
const DETAIL_CHARS = 140;
// A step's arguments, result and error as the run replay shows them; the progress update that carries them stays small.
export const REPLAY_CHARS = { input: 1200, output: 2400, error: 400 };
/** Redacted, and past `limit` the start and end of the text, which is where commands print what matters. */
export function replayText(value, limit) {
  if (typeof value !== "string" || !value.trim()) return "";
  const text = redactSecrets(value).trim();
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.7);
  return `${text.slice(0, head)}\n…\n${text.slice(text.length - (limit - head - 3))}`;
}
const clip = (text) => { const value = redactSecrets(String(text).replace(/\s+/g, " ").trim()); return value.length > DETAIL_CHARS ? `${value.slice(0, DETAIL_CHARS - 1)}…` : value; };
const first = (input, keys) => { for (const key of keys) { const value = input?.[key]; if (typeof value === "string" && value.trim()) return value; if (Array.isArray(value) && typeof value[0] === "string") return value.join(", "); } return ""; };

/** The one line that says what a tool call was for: the command, file, query or page. */
export function stepDetail(tool, input) {
  if (!input || typeof input !== "object") return "";
  switch (tool) {
    case "terminal": return clip(first(input, ["command"]));
    case "execute_code": return clip(first(input, ["code"]).split("\n").find((line) => line.trim()) ?? "");
    case "write_file": case "patch": case "read_file": return clip(first(input, ["path", "file_path"]));
    case "search_files": return clip([first(input, ["pattern", "query"]), first(input, ["path"])].filter(Boolean).join(" in "));
    default: return clip(first(input, ["query", "url", "urls", "path", "goal", "task", "name", "action"]));
  }
}

// Workforcio's own tools are recorded by Workforcio as they run, so they are left out here (mcp_workforcio_x, mcp__workforcio__x).
export const isWorkforcioTool = (tool) => /^mcp_{1,2}workforcio_/.test(String(tool));

const count = (value) => Math.max(0, Math.round(Number(value) || 0));
/** A session's usage line: tokens per model (subagents and helper calls report their own sessions). */
function usageOf(raw) {
  const models = (Array.isArray(raw.models) ? raw.models : []).slice(0, 20).flatMap((item) => typeof item?.model === "string" && item.model ? [{ model: item.model.slice(0, 80), provider: String(item.provider ?? "").slice(0, 40), calls: count(item.calls), inputTokens: count(item.input), outputTokens: count(item.output), cacheReadTokens: count(item.cacheRead), reasoningTokens: count(item.reasoning), costUsd: Math.max(0, Number(item.cost) || 0) }] : []);
  return models.length ? { event: "usage", ...(typeof raw.session === "string" ? { session: raw.session.slice(0, 120) } : {}), models } : null;
}

/** Adds up the usage lines of one run (its own session and any subagents'), per model, with totals; null when there were none. */
export function totalUsage(lines) {
  const byModel = new Map();
  for (const line of lines) for (const item of line.models) {
    const key = `${item.model}\u0000${item.provider}`;
    const sum = byModel.get(key) ?? { model: item.model, provider: item.provider, calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costUsd: 0 };
    for (const field of ["calls", "inputTokens", "outputTokens", "cacheReadTokens", "reasoningTokens", "costUsd"]) sum[field] += item[field];
    byModel.set(key, sum);
  }
  if (!byModel.size) return null;
  const models = [...byModel.values()].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
  const total = (field) => models.reduce((sum, item) => sum + item[field], 0);
  return { inputTokens: total("inputTokens"), outputTokens: total("outputTokens"), cacheReadTokens: total("cacheReadTokens"), costUsd: Math.round(total("costUsd") * 10_000) / 10_000, models };
}

/** One plugin line as a step for the owner (or a session's usage, or why it ended), or null for anything else. */
export function stepOf(line) {
  let raw;
  try { raw = typeof line === "string" ? JSON.parse(line) : line; } catch { return null; }
  if (raw?.event === "usage") return usageOf(raw);
  if (raw?.event === "session_end") return typeof raw.reason === "string" && raw.reason ? { event: "session_end", reason: raw.reason.slice(0, 120) } : null;
  const tool = typeof raw?.tool === "string" ? raw.tool.slice(0, 80) : "";
  if (!tool || isWorkforcioTool(tool) || (raw.event !== "start" && raw.event !== "end")) return null;
  const step = { event: raw.event, tool, detail: stepDetail(tool, raw.input), ...(typeof raw.id === "string" && raw.id ? { id: raw.id.slice(0, 120) } : {}) };
  if (step.event === "end") {
    Object.assign(step, { ok: raw.ok !== false, ms: Math.max(0, Math.round(Number(raw.ms) || 0)) });
    for (const [field, source] of [["input", raw.args], ["output", raw.result], ["error", raw.error]]) {
      const text = replayText(source, REPLAY_CHARS[field]);
      if (text) step[field] = text;
    }
  }
  return step;
}

/** The status line from \`hermes plugins list\` for the steps plugin: "enabled", "disabled", "not enabled", or "" when absent. */
export function stepsPluginStatus(listing) {
  const match = String(listing).match(new RegExp(`${STEPS_PLUGIN_NAME}\\s*[│|]\\s*([a-z][a-z ]*?)\\s*[│|]`, "i"));
  return match ? match[1].toLowerCase() : "";
}
