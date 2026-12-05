import test from 'node:test';
import assert from 'node:assert/strict';
import { runStreaming } from '../src/process-runner.mjs';

test('delivers stdout incrementally and returns the complete output', async () => {
  const deltas = [];
  const result = await runStreaming(process.execPath, ['-e', 'process.stdout.write("Hello "); setTimeout(() => process.stdout.write("world"), 20)'], { onStdout: (value) => deltas.push(value) });
  assert.equal(result.stdout, 'Hello world');
  assert.equal(deltas.join(''), 'Hello world');
  assert.ok(deltas.length >= 2);
});

test('marks timed-out agents as terminal failures', async () => {
  await assert.rejects(
    runStreaming(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 20 }),
    (error) => error.code === 'AGENT_TIMEOUT' && error.retryable === false,
  );
});

test('keeps what a failed agent printed so the owner can see why it failed', async () => {
  await assert.rejects(
    runStreaming(process.execPath, ['-e', 'process.stdout.write("No inference provider configured. Run hermes model"); process.exit(1)']),
    (error) => error.code === 'AGENT_EXIT_FAILED' && error.retryable === true && error.output.includes('No inference provider configured'),
  );
});
