import { fileURLToPath } from 'node:url';
import { createAdapter } from '../src/adapter.mjs';

const script = fileURLToPath(new URL('./word-count.mjs', import.meta.url));
const config = {
  adapter: {
    type: 'generic-cli',
    executable: process.execPath,
    timeoutMs: 10000,
    agents: [{ id: 'counter', name: 'Word counter', args: [script, '{message}'] }],
  },
};
const adapter = createAdapter(config);
const [agent] = await adapter.agents();
const { reply } = await adapter.execute({
  kind: 'message',
  agentId: agent.id,
  payload: { message: process.argv[2] ?? 'Count these words' },
});
console.log(`${agent.name} · ${reply}`);
