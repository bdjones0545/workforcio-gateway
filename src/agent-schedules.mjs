import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { hideSecrets } from './agent-files.mjs';

// The jobs an agent already runs on its own schedule on this machine (a Hermes profile's cron jobs), so the owner sees in
// Workforcio what each agent does without being asked: their names, when they run, whether the last run worked. Read
// only: Workforcio never starts, changes or stops one of them. A job's prompt is sent cut short and with anything shaped
// like a credential hidden, the same way agent files are.
export const MAX_JOBS = 50;
export const PROMPT_CHARS = 600;
export const ERROR_CHARS = 300;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const text = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const instant = (value) => {
  if (typeof value !== 'string' || !value) return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
};
const count = (value) => (Number.isInteger(value) && value >= 0 ? Math.min(value, 1_000_000) : null);

function scheduleOf(job) {
  const schedule = job?.schedule && typeof job.schedule === 'object' ? job.schedule : {};
  if (schedule.kind === 'cron' && typeof schedule.expr === 'string' && schedule.expr.trim()) return { kind: 'cron', expr: schedule.expr.trim().slice(0, 100) };
  if (schedule.kind === 'interval' && Number.isInteger(schedule.minutes) && schedule.minutes > 0) return { kind: 'interval', minutes: Math.min(schedule.minutes, 525_600) };
  return { kind: 'other' };
}

/** One Hermes cron job as Workforcio shows it, or null for an entry that isn't one. */
export function summarizeJob(job) {
  if (!job || typeof job !== 'object' || typeof job.id !== 'string' || !JOB_ID.test(job.id)) return null;
  const fullPrompt = typeof job.prompt === 'string' ? job.prompt.trim() : '';
  const prompt = fullPrompt ? fullPrompt.slice(0, PROMPT_CHARS * 4) : null;
  const shownPrompt = prompt ? hideSecrets(prompt.slice(0, PROMPT_CHARS)) : null;
  const error = text(job.last_error, ERROR_CHARS * 4);
  const skills = Array.isArray(job.skills) ? job.skills : typeof job.skill === 'string' ? [job.skill] : [];
  return {
    id: job.id,
    name: text(job.name, 120) ?? job.id,
    enabled: job.enabled !== false,
    paused: job.state === 'paused' || Boolean(job.paused_at),
    schedule: scheduleOf(job),
    display: text(job.schedule_display, 120) ?? text(job.schedule?.display, 120),
    // A script job's output is the script's own; an agent job is a prompt the agent's model answers.
    script: job.no_agent === true,
    scriptName: typeof job.script === 'string' && job.script ? basename(job.script).slice(0, 80) : null,
    skills: skills.filter((skill) => typeof skill === 'string' && skill).slice(0, 5).map((skill) => skill.slice(0, 60)),
    prompt: shownPrompt ? shownPrompt.text : null,
    hidden: Boolean(shownPrompt?.hidden),
    // Gateway 0.16.0: what Workforcio needs to say whether the job can become a routine.
    promptChars: fullPrompt.length,
    monitor: Boolean(job.monitor_script || job.monitor_url),
    model: text(job.model, 80),
    deliver: text(job.deliver, 40),
    lastRunAt: instant(job.last_run_at),
    lastStatus: text(job.last_status, 24),
    lastError: error ? hideSecrets(error.slice(0, ERROR_CHARS)).text : null,
    failureStreak: count(job.failure_streak) ?? 0,
    nextRunAt: instant(job.next_run_at),
    runs: count(job.repeat?.completed),
  };
}

/** The jobs in a profile's cron/jobs.json, sorted by name; a profile with no such file has none. */
export function parseJobs(raw) {
  const data = JSON.parse(raw);
  const list = Array.isArray(data) ? data : Array.isArray(data?.jobs) ? data.jobs : data?.jobs && typeof data.jobs === 'object' ? Object.values(data.jobs) : [];
  return list.map(summarizeJob).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).slice(0, MAX_JOBS);
}

// A run's result is posted in the agent's Workforcio chat only when the owner switched that on for the job.
export const OUTPUT_CHARS = 6000;
const OUTPUT_READ_BYTES = 256 * 1024;
const OUTPUT_FILE = /\.(?:md|txt|log)$/;
const problem = (code) => Object.assign(new Error(code), { code });

/**
 * What a saved run produced, from a Hermes cron output file: the agent's answer under its last "## Response" heading, or a
 * script's output after the header's "---" line. Hermes asks an agent with nothing new to say "[SILENT]".
 */
export function runResult(saved) {
  const textOf = String(saved);
  const response = textOf.lastIndexOf('\n## Response');
  let body;
  if (response >= 0) body = textOf.slice(textOf.indexOf('\n', response + 1) + 1);
  else { const rule = textOf.match(/\n---[ \t]*\n/); body = rule ? textOf.slice(rule.index + rule[0].length) : textOf; }
  body = body.trim();
  return { silent: !body || body === '[SILENT]', text: body };
}

/** A stable fingerprint of what would be sent, so a check-in sends the jobs only when something about them changed. */
export function schedulesHash(report) {
  return createHash('sha256').update(JSON.stringify(report)).digest('hex');
}

// A routine's instructions are at most this long, so a longer prompt can't move to Workforcio.
export const ROUTINE_PROMPT_CHARS = 2000;

/** The job, as it is in the profile's jobs.json now (never from the cache), or null. */
async function readJob(file, jobId) {
  const raw = await readFile(file, 'utf8').catch((error) => { if (error?.code === 'ENOENT') return null; throw error; });
  if (raw === null) return null;
  const data = JSON.parse(raw);
  const list = Array.isArray(data) ? data : Array.isArray(data?.jobs) ? data.jobs : data?.jobs && typeof data.jobs === 'object' ? Object.values(data.jobs) : [];
  return list.find((job) => job && job.id === jobId) ?? null;
}
const isPaused = (job) => job.state === 'paused' || job.enabled === false || Boolean(job.paused_at);

/**
 * `cron(agentId, verb, jobId)` runs `hermes -p <agent> cron <pause|resume> <job>`. Hermes answers a job it can't find
 * with exit code 0, so every change is checked by reading jobs.json again afterwards.
 */
/**
 * @param {{ profileDir: (agentId: string) => Promise<string>, cron?: (agentId: string, verb: string, jobId: string) => Promise<unknown> }} options
 */
export function createAgentSchedules({ profileDir, cron }) {
  // Each profile's parsed jobs, kept until the file's size or modification time changes.
  const known = new Map();
  return {
    async list(agentId) {
      const file = join(await profileDir(agentId), 'cron', 'jobs.json');
      const info = await stat(file).catch((error) => { if (error?.code === 'ENOENT') return null; throw error; });
      if (!info) { known.delete(agentId); return []; }
      const stamp = `${info.size}:${info.mtimeMs}`;
      const cached = known.get(agentId);
      if (cached?.stamp === stamp) return cached.jobs;
      const jobs = parseJobs(await readFile(file, 'utf8'));
      known.set(agentId, { stamp, jobs });
      return jobs;
    },
    /**
     * The newest saved run of one of the agent's jobs, if it is newer than `after`: when it ran, and what it produced (cut
     * short, credentials hidden), or that it had nothing to say. Null when there is no newer run on the machine.
     */
    /**
     * Moving a job to Workforcio: checks on the machine that it can be a routine (an agent prompt with no script before it,
     * at most 2,000 characters, no credential in it), pauses it, and gives its whole prompt and skills for the routine.
     * A job already paused is taken as paused by an earlier try of this same move (Workforcio only asks to move a job
     * that was running), so asking again is safe.
     */
    async pause(agentId, jobId) {
      if (typeof jobId !== 'string' || !JOB_ID.test(jobId) || !cron) throw problem('JOB_NOT_FOUND');
      const file = join(await profileDir(agentId), 'cron', 'jobs.json');
      const job = await readJob(file, jobId);
      if (!job) throw problem('JOB_NOT_FOUND');
      if (job.no_agent === true) throw problem('SCRIPT_JOB');
      if (job.script || job.monitor_script || job.monitor_url) throw problem('PRE_SCRIPT');
      const prompt = typeof job.prompt === 'string' ? job.prompt.trim() : '';
      if (!prompt) throw problem('NO_PROMPT');
      if (prompt.length > ROUTINE_PROMPT_CHARS) throw problem('PROMPT_TOO_LONG');
      if (hideSecrets(prompt).hidden) throw problem('PROMPT_HAS_CREDENTIAL');
      if (!isPaused(job)) {
        await cron(agentId, 'pause', jobId);
        known.delete(agentId);
        const after = await readJob(file, jobId);
        if (!after || !isPaused(after)) throw problem('PAUSE_FAILED');
      }
      const skills = Array.isArray(job.skills) ? job.skills.filter((skill) => typeof skill === 'string' && skill).slice(0, 5).map((skill) => skill.slice(0, 60)) : [];
      return { prompt, skills };
    },
    /** Moving a job back: turns it on again on the machine (nothing to do when it already runs). */
    async resume(agentId, jobId) {
      if (typeof jobId !== 'string' || !JOB_ID.test(jobId) || !cron) throw problem('JOB_NOT_FOUND');
      const file = join(await profileDir(agentId), 'cron', 'jobs.json');
      const job = await readJob(file, jobId);
      if (!job) throw problem('JOB_NOT_FOUND');
      if (isPaused(job)) {
        await cron(agentId, 'resume', jobId);
        known.delete(agentId);
        const after = await readJob(file, jobId);
        if (!after || isPaused(after)) throw problem('RESUME_FAILED');
      }
      return {};
    },
    async latestRun(agentId, jobId, after) {
      if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw problem('JOB_NOT_FOUND');
      const dir = join(await profileDir(agentId), 'cron', 'output', jobId);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      let newest = null;
      for (const entry of entries) {
        if (!entry.isFile() || !OUTPUT_FILE.test(entry.name)) continue;
        const info = await stat(join(dir, entry.name)).catch(() => null);
        if (info && (!newest || info.mtimeMs > newest.mtimeMs)) newest = { path: join(dir, entry.name), mtimeMs: info.mtimeMs };
      }
      const afterMs = after ? Date.parse(after) : 0;
      if (!newest || !(newest.mtimeMs > (Number.isNaN(afterMs) ? 0 : afterMs))) return null;
      const handle = await open(newest.path, 'r');
      let saved;
      try { const buffer = Buffer.alloc(OUTPUT_READ_BYTES); const { bytesRead } = await handle.read(buffer, 0, OUTPUT_READ_BYTES, 0); saved = buffer.subarray(0, bytesRead).toString('utf8'); }
      finally { await handle.close(); }
      const result = runResult(saved);
      const ranAt = new Date(newest.mtimeMs).toISOString();
      if (result.silent) return { ranAt, silent: true };
      const shown = hideSecrets(result.text.slice(0, OUTPUT_CHARS));
      return { ranAt, output: shown.text, truncated: result.text.length > OUTPUT_CHARS, hidden: shown.hidden };
    },
  };
}
