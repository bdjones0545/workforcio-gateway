// Which model an agent runs on. Each Hermes profile has a default (model.default and model.provider in its config.yaml) and
// logins or API keys for some providers; the gateway reports both so the owner can pick a main and a backup model, and runs a
// message on the model Workforcio names (hermes chat --provider P -m M). When the provider fails (an expired login, a rate
// limit, an outage) the run fails with a code that says so, and Workforcio can try the backup.

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,40}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/;
// The API keys Hermes reads for each provider (hermes_cli/auth.py); a key in the profile's .env means the profile can use it.
const KEY_PROVIDERS = { XAI_API_KEY: "xai", OPENAI_API_KEY: "openai-api", ANTHROPIC_API_KEY: "anthropic", ANTHROPIC_TOKEN: "anthropic", GEMINI_API_KEY: "gemini", GOOGLE_API_KEY: "gemini", DEEPSEEK_API_KEY: "deepseek", OPENROUTER_API_KEY: "openrouter" };

/** A model Workforcio may pass on the command line, or null. */
export function validModel(value) {
  const provider = typeof value?.provider === "string" ? value.provider.trim() : "";
  const model = typeof value?.model === "string" ? value.model.trim() : "";
  return PROVIDER.test(provider) && MODEL.test(model) ? { provider, model } : null;
}

/** hermes chat flags for a model, or none to keep the profile's default. */
export const modelArgs = (value) => { const model = validModel(value); return model ? ["--provider", model.provider, "-m", model.model] : []; };

/** The profile's default model from its config.yaml: the top-level model block's default and provider. */
export function profileModel(configText) {
  const lines = String(configText).split("\n");
  const start = lines.findIndex((line) => /^model:\s*$/.test(line));
  if (start < 0) return null;
  const found = {};
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const match = line.match(/^\s+(default|provider):\s*["']?([^"'#\s]+)["']?\s*(?:#.*)?$/);
    if (match) found[match[1]] = match[2];
  }
  return validModel({ provider: found.provider, model: found.default });
}

/** The providers a profile can use: its API keys, and the logins in its own auth.json and the machine's shared one. */
export function profileProviders({ env = "", auth = [] }) {
  const providers = new Set();
  for (const line of String(env).split("\n")) {
    const match = line.match(/^([A-Z_]+)=\s*\S/);
    if (match && KEY_PROVIDERS[match[1]]) providers.add(KEY_PROVIDERS[match[1]]);
  }
  for (const text of auth) {
    try {
      const parsed = JSON.parse(text);
      for (const name of Object.keys(parsed?.providers && typeof parsed.providers === "object" ? parsed.providers : {})) if (PROVIDER.test(name)) providers.add(name);
    } catch { /* not a Hermes auth file */ }
  }
  return [...providers].sort();
}

// What Hermes prints when its model provider fails, after its own retries: the login is gone, the model does not exist or this
// login cannot use it, the provider is limiting or out of credit, or it is not answering.
const AUTH = /hermes model|invalid_grant|no inference provider|oauth credentials|re-?authenticate|invalid api key|incorrect api key|authentication failed|unauthori[sz]ed|\b401\b/i;
const UNAVAILABLE = /model\b[^\n]{0,80}\b(?:does not exist|not found|is not available|unavailable)|model_not_found|unknown model|"code":"not-found"|does not have access to (?:it|the model|this model)/i;
const LIMITED = /rate[ -]?limit|too many requests|\b429\b|quota|credits exhausted|billing|usage limit|insufficient credit/i;
const DOWN = /api call failed after \d+ retries|api failed after \d+ retries|all api retries exhausted|overloaded|\b50[0234]\b|service unavailable|internal server error|bad gateway|connection (?:lost|reset|refused)|upstream provider/i;

/** The code for a run that failed because of its model provider, or null for any other failure. */
export function providerFailure(output) {
  const text = String(output ?? "");
  if (AUTH.test(text)) return "AGENT_AUTH_REQUIRED";
  if (UNAVAILABLE.test(text)) return "AGENT_MODEL_UNAVAILABLE";
  if (LIMITED.test(text)) return "AGENT_PROVIDER_LIMITED";
  if (DOWN.test(text)) return "AGENT_PROVIDER_DOWN";
  return null;
}

// The settings that decide how a profile works, for Workforcio's check that each agent is set up like the rest of the fleet:
// its terminal backend, tool-loop guardrails, reasoning effort and turn limit, as Hermes applies them (a section left out
// means Hermes's default: the local terminal, guardrail warnings on). Read from the sections Hermes writes, without the
// values of anything else in config.yaml. Which toolsets are on comes from Hermes itself (parseEnabledToolsets).
const TOOLSET = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const unquote = (value) => value.trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
/** The lines of one top-level section of a config.yaml, without its heading. */
function section(lines, name) {
  const start = lines.findIndex((line) => new RegExp(`^${name}:\\s*(?:#.*)?$`).test(line));
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) { if (/^\S/.test(line)) break; body.push(line); }
  return body;
}
const field = (lines, key) => { const match = lines?.map((line) => line.match(new RegExp(`^\\s{2}${key}:\\s*(.+)$`))).find(Boolean); return match ? unquote(match[1]) : null; };

export function profileSettings(configText) {
  const lines = String(configText).split("\n");
  const terminal = section(lines, "terminal");
  const guardrails = section(lines, "tool_loop_guardrails");
  const agent = section(lines, "agent");
  const warnings = field(guardrails, "warnings_enabled");
  const turns = Number(field(agent, "max_turns"));
  return {
    terminal: (field(terminal, "backend") || "local").slice(0, 30),
    guardrails: warnings !== "false",
    reasoning: field(agent, "reasoning_effort")?.slice(0, 20) ?? null,
    maxTurns: Number.isInteger(turns) && turns > 0 ? turns : null,
  };
}

/** The toolsets Hermes has on for a profile's CLI, from `hermes -p <agent> tools list --platform cli` ("✓ enabled  web …"). */
export function parseEnabledToolsets(output) {
  const names = [];
  for (const line of String(output).split("\n")) {
    // MCP servers come last and are not toolsets.
    if (/^MCP servers/i.test(line.trim())) break;
    const match = line.match(/^\s*✓\s+enabled\s+([a-z0-9][a-z0-9_-]{0,39})\b/);
    if (match) names.push(match[1]);
  }
  return [...new Set(names)].sort();
}

