import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../examples/local-adapter.mjs', import.meta.url));
test('local adapter example runs without enrollment and counts a single message', () => {
  for (const [args, result] of [[[], '3 words'], [[''], '0 words'], [['hello'], '1 word'],
    [['one\n two   three four'], '4 words']]) {
    assert.equal(execFileSync(process.execPath, [script, ...args], {encoding:'utf8'}).trim(),
      'Word counter · ' + result);
  }
});
