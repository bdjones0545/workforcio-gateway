import { parseAgentOutput } from './attachments.mjs';
import { runStreaming } from './process-runner.mjs';

function jsonFromOutput(value) {
  const text = String(value).trim();
  try { return JSON.parse(text); } catch {}
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const candidate = lines.slice(index).join('\n').trim();
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue;
    try { return JSON.parse(candidate); } catch {}
  }
  throw new Error('OPENCLAW_RESPONSE_INVALID');
}

export function parseOpenClawAgents(value) {
  const result = jsonFromOutput(value);
  if (!Array.isArray(result)) throw new Error('OPENCLAW_AGENTS_INVALID');
  return result.flatMap(agent => {
    if (!agent || typeof agent.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agent.id)) return [];
    return [{
      id: agent.id,
      name: agent.identityName || agent.name || agent.id,
      role: agent.model ? `OpenClaw · ${agent.model}` : 'OpenClaw agent',
      status: 'online',
    }];
  });
}

export function parseOpenClawReply(value) {
  const result = jsonFromOutput(value);
  const reply = result.final
    ?? result.result?.final
    ?? result.payloads?.find(item => typeof item?.text === 'string')?.text
    ?? result.result?.payloads?.find(item => typeof item?.text === 'string')?.text;
  if (typeof reply !== 'string' || !reply.trim()) throw new Error('OPENCLAW_EMPTY_RESPONSE');
  return parseAgentOutput(reply);
}

export function createOpenClawAdapter({ executable = 'openclaw', run } = {}) {
  async function invoke(args, timeout, signal) {
    const options = { encoding: 'utf8', timeout, signal, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } };
    return run ? run(executable, args, options) : runStreaming(executable, args, options);
  }
  return {
    async agents() {
      const { stdout } = await invoke(['agents', 'list', '--json'], 30_000);
      return parseOpenClawAgents(stdout);
    },
    async execute(command, { onProgress, onResponseDelta, signal } = {}) {
      if (command.kind !== 'message' || typeof command.payload?.message !== 'string') throw Object.assign(new Error('UNSUPPORTED_COMMAND'), { code: 'UNSUPPORTED_COMMAND', retryable: false });
      await onProgress?.('Command accepted by OpenClaw');
      const prompt = `${command.payload.message}\n\nIf you create an image, include [[workforcio-image:/absolute/path/to/image.png]] in your final response so Workforcio can display it securely.`;
      const session = String(command.conversationId || command.meetingId || command.id).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80);
      const { stdout } = await invoke(['agent', '--agent', command.agentId, '--session-key', `workforcio-${session}`, '--message', prompt, '--timeout', '600', '--json'], 10 * 60_000, signal);
      const result = parseOpenClawReply(stdout);
      onResponseDelta?.(result.reply);
      return result;
    },
  };
}
