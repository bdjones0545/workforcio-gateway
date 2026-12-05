import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HIDDEN, HISTORY_KEEP, MAX_FILE_BYTES, applyEdits, createAgentFiles, hideSecrets, sha256 } from '../src/agent-files.mjs';

async function profile() {
  const root = await mkdtemp(join(tmpdir(), 'workforcio-files-'));
  const nova = join(root, 'nova');
  await mkdir(join(nova, 'workspace', 'scripts'), { recursive: true });
  await mkdir(join(nova, 'memories'), { recursive: true });
  await writeFile(join(nova, 'SOUL.md'), '# Nova\n\nChannels: Email 65%, Chat 20%.\nNever use another channel.\n');
  await writeFile(join(nova, 'workspace', 'AGENTS.md'), 'Default read-only.\n');
  await writeFile(join(nova, 'workspace', 'scripts', 'deep.md'), 'too deep\n');
  await writeFile(join(nova, 'workspace', 'notes.txt'), 'not markdown\n');
  await writeFile(join(nova, 'memories', 'MEMORY.md'), 'The owner likes plain words.\n');
  await writeFile(join(nova, 'config.yaml'), 'model: grok\n');
  const files = createAgentFiles({ profileDir: async (agentId) => join(root, agentId), now: () => new Date('2026-11-14T06:00:00.000Z') });
  return { root, nova, files };
}

test('lists only markdown files at the top of the profile, its workspace and its memories, with their hashes', async () => {
  const { nova, files } = await profile();
  const listed = await files.list('nova');
  assert.deepEqual(listed.map((file) => file.path), ['SOUL.md', 'workspace/AGENTS.md', 'memories/MEMORY.md']);
  const soul = listed[0];
  assert.equal(soul.hash, sha256(await readFile(join(nova, 'SOUL.md'), 'utf8')));
  assert.equal(soul.size, (await stat(join(nova, 'SOUL.md'))).size);
  assert.match(soul.modifiedAt, /^\d{4}-\d\d-\d\dT/);
});

test('never lists a link, so a profile cannot point Workforcio at a file elsewhere', async () => {
  const { root, nova, files } = await profile();
  await writeFile(join(root, 'secret.md'), 'outside\n');
  await symlink(join(root, 'secret.md'), join(nova, 'LINK.md'));
  assert.equal((await files.list('nova')).some((file) => file.path === 'LINK.md'), false);
  await assert.rejects(files.read('nova', 'LINK.md'), { code: 'FILE_NOT_FOUND' });
  await assert.rejects(files.write('nova', '../secret.md', { content: 'x', baseHash: sha256('outside\n') }), { code: 'FILE_NOT_FOUND' });
  await assert.rejects(files.read('nova', 'workspace/scripts/deep.md'), { code: 'FILE_NOT_FOUND' });
  await assert.rejects(files.read('nova', 'config.yaml'), { code: 'FILE_NOT_FOUND' });
});

test('hides credentials but keeps hashes, commits and paths an instruction file quotes', () => {
  const keep = 'sha 9faf4e3c0f0d4b1e2a3c4d5e6f708192a3b4c5d6e7f80912a3b4c5d6e7f80912 and /root/Desktop/Team/Agents/Nova/Notes/Launch-Plan-2026-11-03 and xai/grok-4.7 and grok-code-fast-1';
  assert.deepEqual(hideSecrets(keep), { text: keep, hidden: false });
  for (const secret of ['xai-Ab3dEf9hIjKlMnOpQrStUvWx12345', 'sk-proj-AbCdEfGh1234567890abcdEFGH', 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig', 'AKIAABCDEFGHIJKLMNOP', 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1eF3hJ5kL7nP9']) {
    const result = hideSecrets(`key: ${secret} end`);
    assert.equal(result.hidden, true, secret);
    assert.equal(result.text, `key: ${HIDDEN} end`, secret);
  }
});

test('reads a file with its credentials hidden and the hash of the file on disk', async () => {
  const { nova, files } = await profile();
  const text = 'Use token ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 for pushes.\n';
  await writeFile(join(nova, 'memories', 'MEMORY.md'), text);
  const file = await files.read('nova', 'memories/MEMORY.md');
  assert.equal(file.hidden, true);
  assert.equal(file.content, `Use token ${HIDDEN} for pushes.\n`);
  assert.equal(file.hash, sha256(text));
});

test('writes the whole text only over the file the owner opened, and keeps the earlier copy', async () => {
  const { nova, files } = await profile();
  const path = join(nova, 'SOUL.md');
  await chmod(path, 0o640);
  const before = await readFile(path, 'utf8');
  await assert.rejects(files.write('nova', 'SOUL.md', { content: 'new', baseHash: sha256('something else') }), { code: 'FILE_CHANGED' });
  await assert.rejects(files.write('nova', 'SOUL.md', { content: 'new' }), { code: 'FILE_CHANGED' });
  const done = await files.write('nova', 'SOUL.md', { content: '# Nova\n\nChannels: Email 60%, Phone 5%.\n', baseHash: sha256(before) });
  assert.equal(done.hash, sha256('# Nova\n\nChannels: Email 60%, Phone 5%.\n'));
  assert.equal(await readFile(path, 'utf8'), '# Nova\n\nChannels: Email 60%, Phone 5%.\n');
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  const history = join(nova, '.workforcio', 'file-history');
  assert.deepEqual(await readdir(history), ['SOUL.md.2026-11-14T06-00-00-000Z']);
  assert.equal(await readFile(join(history, 'SOUL.md.2026-11-14T06-00-00-000Z'), 'utf8'), before);
  assert.equal((await readdir(nova)).some((name) => name.endsWith('.tmp')), false);
});

test('applies find-and-replace edits, each found exactly once', async () => {
  const { nova, files } = await profile();
  await files.write('nova', 'SOUL.md', { edits: [{ find: 'Chat 20%', replace: 'Chat 15%, Phone 5%' }, { find: 'Never use another channel.', replace: 'Use another channel only with the owner\'s approval.' }] });
  assert.equal(await readFile(join(nova, 'SOUL.md'), 'utf8'), '# Nova\n\nChannels: Email 65%, Chat 15%, Phone 5%.\nUse another channel only with the owner\'s approval.\n');
  await assert.rejects(files.write('nova', 'SOUL.md', { edits: [{ find: 'not there', replace: 'x' }] }), { code: 'EDIT_NOT_FOUND' });
  assert.throws(() => applyEdits('a a', [{ find: 'a', replace: 'b' }]), { code: 'EDIT_NOT_UNIQUE' });
  assert.throws(() => applyEdits('a', [{ find: '', replace: 'b' }]), { code: 'EDIT_EMPTY' });
});

test('a file holding a credential takes edits that leave it alone, but never its hidden text saved whole', async () => {
  const { nova, files } = await profile();
  const text = 'Key ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789\nMode: careful\n';
  await writeFile(join(nova, 'memories', 'MEMORY.md'), text);
  const shown = await files.read('nova', 'memories/MEMORY.md');
  await assert.rejects(files.write('nova', 'memories/MEMORY.md', { content: shown.content.replace('careful', 'bold'), baseHash: shown.hash }), { code: 'FILE_HAS_SECRETS' });
  await assert.rejects(files.write('nova', 'memories/MEMORY.md', { edits: [{ find: `Key ${HIDDEN}`, replace: 'Key none' }] }), { code: 'FILE_HAS_SECRETS' });
  await files.write('nova', 'memories/MEMORY.md', { edits: [{ find: 'careful', replace: 'bold' }] });
  assert.equal(await readFile(join(nova, 'memories', 'MEMORY.md'), 'utf8'), text.replace('careful', 'bold'));
});

test('a change sent twice is made once, and a file too large is refused', async () => {
  const { nova, files } = await profile();
  const before = await readFile(join(nova, 'SOUL.md'), 'utf8');
  const first = await files.write('nova', 'SOUL.md', { id: 'w1', content: 'one\n', baseHash: sha256(before) });
  const again = await files.write('nova', 'SOUL.md', { id: 'w1', content: 'one\n', baseHash: sha256(before) });
  assert.deepEqual(again, first);
  assert.equal((await readdir(join(nova, '.workforcio', 'file-history'))).length, 1);
  await assert.rejects(files.write('nova', 'SOUL.md', { content: 'x'.repeat(MAX_FILE_BYTES + 1), baseHash: sha256('one\n') }), { code: 'FILE_TOO_LARGE' });
});

test('keeps only the newest earlier copies of a file', async () => {
  let tick = 0;
  const root = await mkdtemp(join(tmpdir(), 'workforcio-files-'));
  await mkdir(join(root, 'a'), { recursive: true });
  await writeFile(join(root, 'a', 'SOUL.md'), 'v0');
  const files = createAgentFiles({ profileDir: async () => join(root, 'a'), now: () => new Date(Date.UTC(2026, 10, 14, 0, 0, tick++)) });
  for (let version = 1; version <= HISTORY_KEEP + 3; version++) await files.write('a', 'SOUL.md', { content: `v${version}`, baseHash: sha256(`v${version - 1}`) });
  const copies = (await readdir(join(root, 'a', '.workforcio', 'file-history'))).sort();
  assert.equal(copies.length, HISTORY_KEEP);
  assert.equal(await readFile(join(root, 'a', '.workforcio', 'file-history', copies[0]), 'utf8'), 'v3');
});
