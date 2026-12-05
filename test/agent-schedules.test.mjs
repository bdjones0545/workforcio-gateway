import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSchedules, parseJobs, schedulesHash, summarizeJob } from '../src/agent-schedules.mjs';
import { ConnectorDaemon } from '../src/daemon.mjs';

const quiet = { error() {} };
// Shaped like a real Hermes profile's cron/jobs.json entry (fields as Hermes 0.20 writes them).
const kimJob = {
  id: '58eb353bcf29', name: 'Kim: organize cert research into vault', prompt: 'Organize the new cert research into the vault.',
  skills: ['vault-librarian'], skill: null, script: null, no_agent: false, enabled: true, state: 'scheduled', paused_at: null,
  schedule: { kind: 'cron', expr: '0 11 * * *', display: '0 11 * * *' }, schedule_display: '0 11 * * *', repeat: { times: null, completed: 81 },
  deliver: 'local', last_run_at: '2026-11-17T11:02:25.793859+00:00', last_status: 'ok', last_error: null, failure_streak: 0, next_run_at: '2026-11-18T11:00:00+00:00',
};
const guardJob = {
  id: 'nightlyguard01', name: 'backup-check-nightly', prompt: null, script: '/root/.hermes/profiles/ops/backup_check.py', no_agent: true,
  enabled: true, state: 'scheduled', schedule: { kind: 'interval', minutes: 120, display: 'every 2h' }, schedule_display: 'every 2h',
  last_run_at: '2026-11-18T00:31:09.621105+00:00', last_status: 'error', last_error: 'token sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234 rejected', failure_streak: 3, next_run_at: '2026-11-18T02:31:09.621105+00:00',
};

test('summarizes an agent cron job: schedule, last and next run, runs so far, prompt', () => {
  assert.deepEqual(summarizeJob(kimJob), {
    id: '58eb353bcf29', name: 'Kim: organize cert research into vault', enabled: true, paused: false,
    schedule: { kind: 'cron', expr: '0 11 * * *' }, display: '0 11 * * *', script: false, scriptName: null, skills: ['vault-librarian'],
    prompt: 'Organize the new cert research into the vault.', hidden: false, promptChars: 46, monitor: false, model: null, deliver: 'local',
    lastRunAt: '2026-11-17T11:02:25.793Z', lastStatus: 'ok', lastError: null, failureStreak: 0, nextRunAt: '2026-11-18T11:00:00.000Z', runs: 81,
  });
});

test('summarizes a script job on an interval, names only the script file and hides a credential in its error', () => {
  const job = summarizeJob(guardJob);
  assert.deepEqual(job.schedule, { kind: 'interval', minutes: 120 });
  assert.equal(job.script, true);
  assert.equal(job.scriptName, 'backup_check.py');
  assert.equal(job.failureStreak, 3);
  assert.ok(!job.lastError.includes('sk-proj'), job.lastError);
  assert.match(job.lastError, /hidden by Workforcio/);
});

test('cuts a long prompt short, hides credentials in it and says so; marks a paused job', () => {
  const job = summarizeJob({ ...kimJob, state: 'paused', prompt: `Use key xai-AbCdEfGhIjKlMnOpQrStUvWx12345678 then ${'x'.repeat(2000)}` });
  assert.equal(job.paused, true);
  assert.equal(job.hidden, true);
  assert.ok(!job.prompt.includes('xai-AbCd'));
  assert.ok(job.prompt.length <= 600);
});

test('reads the jobs file in either shape, skips entries that are not jobs, and sorts by name', () => {
  const raw = JSON.stringify({ jobs: [guardJob, { id: '../etc' }, null, kimJob], updated_at: 'x' });
  assert.deepEqual(parseJobs(raw).map((job) => job.id), ['nightlyguard01', '58eb353bcf29']);
  assert.deepEqual(parseJobs(JSON.stringify([kimJob])).map((job) => job.id), ['58eb353bcf29']);
  assert.deepEqual(parseJobs(JSON.stringify({ jobs: { a: kimJob } })).map((job) => job.id), ['58eb353bcf29']);
  assert.equal(summarizeJob({ ...kimJob, schedule: { kind: 'once', at: 'x' } }).schedule.kind, 'other');
});

test('lists a profile\'s jobs, none when it has no jobs file, and rereads the file only when it changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workforcio-schedules-'));
  await mkdir(join(root, 'kim', 'cron'), { recursive: true });
  const file = join(root, 'kim', 'cron', 'jobs.json');
  await writeFile(file, JSON.stringify({ jobs: [kimJob] }));
  const schedules = createAgentSchedules({ profileDir: async (agentId) => join(root, agentId) });
  assert.deepEqual((await schedules.list('kim')).map((job) => job.runs), [81]);
  assert.deepEqual(await schedules.list('stan'), []);
  await writeFile(file, JSON.stringify({ jobs: [{ ...kimJob, repeat: { completed: 82 } }, guardJob] }));
  assert.deepEqual((await schedules.list('kim')).map((job) => job.id), ['nightlyguard01', '58eb353bcf29']);
});

test('check-ins send the jobs whole until Workforcio says it stored them, then only their fingerprint, and again when asked', async () => {
  const sent = [];
  let answer = {};
  const client = { heartbeat: async (_agents, _version, _runtime, schedules) => { sent.push(schedules); return { accepted: 1, ...answer }; } };
  let jobs = [summarizeJob(kimJob)];
  const adapter = { agents: async () => [{ id: 'kim', name: 'Kim', status: 'online' }, { id: 'stan', name: 'Stan', status: 'online' }], schedules: { list: async (id) => { if (id === 'stan') throw new Error('unreadable'); return jobs; } } };
  const daemon = new ConnectorDaemon({ client, adapter, logger: quiet });
  await daemon.heartbeat();
  const first = sent[0];
  assert.deepEqual(first.agents, [{ agentId: 'kim', jobs }]);
  assert.equal(first.hash, schedulesHash({ timeZone: first.timeZone, agents: first.agents }));
  answer = { schedules: { stored: first.hash } };
  await daemon.heartbeat();
  await daemon.heartbeat();
  assert.deepEqual(sent[2], { hash: first.hash });
  jobs = [{ ...jobs[0], runs: 82 }];
  await daemon.heartbeat();
  assert.equal(sent[3].agents[0].jobs[0].runs, 82);
  answer = { schedules: { stored: sent[3].hash } };
  await daemon.heartbeat();
  answer = { schedules: { send: true } };
  await daemon.heartbeat();
  answer = {};
  await daemon.heartbeat();
  assert.ok(sent[6].agents, 'sent whole again after Workforcio asked');
});

test('a gateway that does not share schedules, or has no agents listed yet, sends none', async () => {
  const sent = [];
  const client = { heartbeat: async (_agents, _version, _runtime, schedules) => { sent.push(schedules); } };
  await new ConnectorDaemon({ client, adapter: { agents: async () => [] }, logger: quiet }).heartbeat();
  await new ConnectorDaemon({ client, adapter: { agents: async () => { throw new Error('slow'); }, schedules: { list: async () => [] } }, logger: quiet }).heartbeat();
  assert.deepEqual(sent, [undefined, undefined]);
});

test('reads a saved run\'s result: the agent\'s answer, a script\'s output, and "[SILENT]" as nothing to post', async () => {
  const { runResult } = await import('../src/agent-schedules.mjs');
  assert.deepEqual(runResult('# Cron Job: Kim\n\n## Prompt\n\nDo it.\n\n## Response\n\nFiled 3 notes.\n'), { silent: false, text: 'Filed 3 notes.' });
  assert.deepEqual(runResult('# Cron Job: Maria\n\n**Mode:** no_agent (script)\n\n---\n\n{"ok":true}\n'), { silent: false, text: '{"ok":true}' });
  assert.equal(runResult('# Cron Job\n\n## Prompt\n\nx\n\n## Response\n\n[SILENT]\n').silent, true);
});

test('gives the newest saved run after a time, cut short with credentials hidden, and none when nothing is newer', async () => {
  const { utimes } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'workforcio-runs-'));
  const dir = join(root, 'kim', 'cron', 'output', '58eb353bcf29');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '2026-11-16_11-00-00.md'), '## Response\n\nold run');
  await writeFile(join(dir, '2026-11-17_11-02-25.md'), `## Response\n\nkey ghp_AbCdEfGhIjKlMnOpQrStUvWx12345678 ${'y'.repeat(7000)}`);
  await utimes(join(dir, '2026-11-16_11-00-00.md'), new Date('2026-11-16T11:00:00Z'), new Date('2026-11-16T11:00:00Z'));
  await utimes(join(dir, '2026-11-17_11-02-25.md'), new Date('2026-11-17T11:02:25Z'), new Date('2026-11-17T11:02:25Z'));
  const schedules = createAgentSchedules({ profileDir: async (agentId) => join(root, agentId) });
  const run = await schedules.latestRun('kim', '58eb353bcf29', '2026-11-16T12:00:00.000Z');
  assert.equal(run.ranAt, '2026-11-17T11:02:25.000Z');
  assert.equal(run.truncated, true);
  assert.equal(run.hidden, true);
  assert.ok(!run.output.includes('ghp_'));
  assert.equal(await schedules.latestRun('kim', '58eb353bcf29', '2026-11-17T11:02:25.000Z'), null);
  assert.equal(await schedules.latestRun('kim', 'no-such-job', null), null);
  await assert.rejects(schedules.latestRun('kim', '../../etc', null), /JOB_NOT_FOUND/);
});

test('sends the runs Workforcio asked for after a check-in, beside the claim loop', async () => {
  const posted = [];
  const client = { heartbeat: async () => ({ accepted: 1, schedules: { results: [{ agentId: 'kim', jobId: 'j1', after: null }, { agentId: 'kim', jobId: 'j2', after: '2026-11-17T00:00:00.000Z' }, { agentId: 'kim', jobId: 'bad' }] } }), scheduleRuns: async (body) => { posted.push(body); } };
  const latestRun = async (_agentId, jobId) => { if (jobId === 'bad') throw Object.assign(new Error('x'), { code: 'JOB_NOT_FOUND' }); return jobId === 'j1' ? { ranAt: '2026-11-17T11:02:25.000Z', output: 'Filed 3 notes.', truncated: false, hidden: false } : null; };
  const daemon = new ConnectorDaemon({ client, adapter: { agents: async () => [{ id: 'kim', name: 'Kim', status: 'online' }], schedules: { list: async () => [], latestRun } }, logger: quiet });
  await daemon.heartbeat();
  await daemon.runSync;
  assert.deepEqual(posted, [{ runs: [
    { agentId: 'kim', jobId: 'j1', ranAt: '2026-11-17T11:02:25.000Z', output: 'Filed 3 notes.', truncated: false, hidden: false },
    { agentId: 'kim', jobId: 'j2', none: true },
    { agentId: 'kim', jobId: 'bad', error: 'JOB_NOT_FOUND' },
  ] }]);
});

test('moves a job: checks it can be a routine, pauses it, confirms by reading jobs.json again, and gives its whole prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workforcio-move-'));
  await mkdir(join(root, 'kim', 'cron'), { recursive: true });
  const file = join(root, 'kim', 'cron', 'jobs.json');
  const long = { ...kimJob, id: 'longjob00001', prompt: 'x'.repeat(2001) };
  const secret = { ...kimJob, id: 'secretjob001', prompt: 'Use key ghp_AbCdEfGhIjKlMnOpQrStUvWx12345678 to read the repo.' };
  const fed = { ...kimJob, id: 'fedjob000001', script: 'prep.py' };
  const watched = { ...kimJob, id: 'monitor00001', monitor_url: 'https://example.com' };
  await writeFile(file, JSON.stringify({ jobs: [kimJob, guardJob, long, secret, fed, watched] }));
  const calls = [];
  let honest = true;
  // Like Hermes: pause/resume rewrite jobs.json; a job it can't find still exits 0.
  const cron = async (agentId, verb, jobId) => {
    calls.push([agentId, verb, jobId]);
    if (!honest) return 'Paused job';
    const data = JSON.parse(await readFile(file, 'utf8'));
    for (const job of data.jobs) if (job.id === jobId) Object.assign(job, verb === 'pause' ? { state: 'paused', enabled: false, paused_at: '2026-11-18T03:00:00+00:00' } : { state: 'scheduled', enabled: true, paused_at: null });
    await writeFile(file, JSON.stringify(data));
    return '';
  };
  const schedules = createAgentSchedules({ profileDir: async (agentId) => join(root, agentId), cron });
  assert.deepEqual(await schedules.pause('kim', kimJob.id), { prompt: kimJob.prompt, skills: ['vault-librarian'] });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).jobs[0].state, 'paused');
  // Asked again (the report was lost): already paused, so it answers the same without running Hermes again.
  assert.deepEqual(await schedules.pause('kim', kimJob.id), { prompt: kimJob.prompt, skills: ['vault-librarian'] });
  assert.equal(calls.length, 1);
  assert.equal((await schedules.list('kim')).find((job) => job.id === kimJob.id).paused, true);
  await schedules.resume('kim', kimJob.id);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).jobs[0].state, 'scheduled');
  await schedules.resume('kim', kimJob.id);
  assert.equal(calls.length, 2);
  for (const [id, code] of [[guardJob.id, /SCRIPT_JOB/], [long.id, /PROMPT_TOO_LONG/], [secret.id, /PROMPT_HAS_CREDENTIAL/], [fed.id, /PRE_SCRIPT/], [watched.id, /PRE_SCRIPT/], ['nosuchjob', /JOB_NOT_FOUND/], ['../x', /JOB_NOT_FOUND/]]) await assert.rejects(schedules.pause('kim', id), code);
  // Hermes said it paused but didn't: that is a failure, never taken on its word.
  honest = false;
  await assert.rejects(schedules.pause('kim', kimJob.id), /PAUSE_FAILED/);
  assert.equal(calls.length, 3);
});

test('pauses or turns on the jobs Workforcio asked about after a check-in and reports each', async () => {
  const posted = [];
  const client = { heartbeat: async () => ({ accepted: 1, schedules: { actions: [{ agentId: 'kim', jobId: 'j1', action: 'pause' }, { agentId: 'kim', jobId: 'j2', action: 'resume' }, { agentId: 'kim', jobId: 'j3', action: 'pause' }, { agentId: 'kim', jobId: 'j4', action: 'delete' }] } }), scheduleActions: async (body) => { posted.push(body); } };
  const schedules = { list: async () => [], pause: async (_agentId, jobId) => { if (jobId === 'j3') throw Object.assign(new Error('x'), { code: 'PROMPT_TOO_LONG' }); return { prompt: 'Do it.', skills: [] }; }, resume: async () => ({}) };
  const daemon = new ConnectorDaemon({ client, adapter: { agents: async () => [{ id: 'kim', name: 'Kim', status: 'online' }], schedules }, logger: quiet });
  await daemon.heartbeat();
  await daemon.actionSync;
  assert.deepEqual(posted, [{ results: [
    { agentId: 'kim', jobId: 'j1', action: 'pause', ok: true, prompt: 'Do it.', skills: [] },
    { agentId: 'kim', jobId: 'j2', action: 'resume', ok: true },
    { agentId: 'kim', jobId: 'j3', action: 'pause', ok: false, error: 'PROMPT_TOO_LONG' },
  ] }]);
});
