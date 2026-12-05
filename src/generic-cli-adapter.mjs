import { parseAgentOutput } from './attachments.mjs';
import { runStreaming } from './process-runner.mjs';
const safeId = value => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
const replace = (value, command) => value.replaceAll('{agentId}', command.agentId).replaceAll('{message}', command.payload.message);

export function createGenericCliAdapter(config, { run } = {}) {
  if (!config?.executable || !Array.isArray(config.agents) || !config.agents.length) throw new Error('GENERIC_ADAPTER_CONFIG_INVALID');
  const agents = config.agents.map(agent => {
    if (!safeId(agent.id) || !agent.name || !Array.isArray(agent.args) || !agent.args.every(value => typeof value === 'string')) throw new Error('GENERIC_ADAPTER_CONFIG_INVALID');
    return { id: agent.id, name: agent.name, role: agent.role, status: 'online', args: agent.args };
  });
  return {
    async agents() { return agents.map(agent => ({ id: agent.id, name: agent.name, role: agent.role, status: agent.status })); },
    async execute(command, { onProgress, onResponseDelta, signal } = {}) {
      if (command.kind !== 'message' || typeof command.payload?.message !== 'string') throw Object.assign(new Error('UNSUPPORTED_COMMAND'), { code: 'UNSUPPORTED_COMMAND', retryable: false });
      const agent = agents.find(item => item.id === command.agentId);
      if (!agent) throw Object.assign(new Error('AGENT_NOT_CONFIGURED'), { code: 'AGENT_NOT_CONFIGURED', retryable: false });
      await onProgress?.(`Command accepted by ${agent.name}`);
      const options = { encoding: 'utf8', timeout: config.timeoutMs ?? 600_000, signal, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } };
      const { stdout } = run
        ? await run(config.executable, agent.args.map(value => replace(value, command)), options)
        : await runStreaming(config.executable, agent.args.map(value => replace(value, command)), { ...options, onStdout: onResponseDelta });
      if (run && stdout) onResponseDelta?.(stdout);
      return parseAgentOutput(stdout);
    },
  };
}
