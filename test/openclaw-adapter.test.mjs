import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenClawAdapter, parseOpenClawAgents, parseOpenClawReply } from '../src/openclaw-adapter.mjs';

test('parses OpenClaw agents and tolerates leading plugin output', () => {
  const agents = parseOpenClawAgents('[plugins] ready\n[{"id":"main","name":"Main","identityName":"Ada","model":"openai/gpt-5"}]');
  assert.deepEqual(agents, [{ id: 'main', name: 'Ada', role: 'OpenClaw · openai/gpt-5', status: 'online' }]);
});

test('parses current and nested OpenClaw response envelopes', () => {
  assert.equal(parseOpenClawReply('{"final":"Done"}').reply, 'Done');
  assert.equal(parseOpenClawReply('{"result":{"payloads":[{"text":"Complete"}]}}').reply, 'Complete');
});

test('discovers agents and routes a conversation to the selected OpenClaw agent', async () => {
  const calls = [];
  const adapter = createOpenClawAdapter({ executable: '/usr/bin/openclaw', run: async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: args[0] === 'agents' ? '[{"id":"ops","name":"Ops"}]' : '{"payloads":[{"text":"Finished"}]}' };
  } });
  assert.equal((await adapter.agents())[0].id, 'ops');
  const result = await adapter.execute({ id: 'c1', conversationId: 'thread-1', kind: 'message', agentId: 'ops', payload: { message: 'Run checks' } });
  assert.equal(result.reply, 'Finished');
  assert.equal(calls[1].file, '/usr/bin/openclaw');
  assert.deepEqual(calls[1].args.slice(0, 7), ['agent', '--agent', 'ops', '--session-key', 'workforcio-thread-1', '--message', calls[1].args[6]]);
  assert.equal(calls[1].options.shell, undefined);
});
