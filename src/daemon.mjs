import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readAttachment } from "./attachments.mjs";
import { redactSecrets } from "./steps.mjs";
import { schedulesHash } from "./agent-schedules.mjs";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
const MAX_REPLY_LENGTH = 100_000;
// The runtime (Hermes) can be updated without the gateway restarting, so its version is read again now and then.
const RUNTIME_CHECK_MS = 6 * 60 * 60_000;
const TRUNCATED = "\n\n[Response truncated by the Workforcio gateway]";
// DOMException timeouts carry a numeric legacy code and fetch network errors keep the reason in `cause`.
export function describeError(error) {
  const code =
    typeof error?.code === "string"
      ? error.code
      : error?.name === "TimeoutError"
        ? "REQUEST_TIMEOUT"
        : error?.message === "fetch failed"
          ? "NETWORK_ERROR"
          : String(error?.message ?? error);
  return { code, ...(error?.status ? { status: error.status } : {}), ...(typeof error?.cause?.code === "string" ? { cause: error.cause.code } : {}) };
}
const reportableCode = (error) => {
  const { code } = describeError(error);
  return /^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? code : "AGENT_EXECUTION_FAILED";
};
// Shown to the owner under a failed message: the end of what the agent printed, without terminal codes or anything shaped like a credential.
export function failureDetail(error) {
  const output = typeof error?.output === "string" ? error.output : "";
  return redactSecrets(output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""))
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(-500);
}
// Workforcio refuses a progress update past 8,000 characters, so a step's replay text gives way first: the output, then the input.
const STEP_CHARS = 7_500;
export function fitStep(metadata) {
  const step = { ...metadata };
  for (const field of ["output", "input", "error"]) {
    const over = JSON.stringify(step).length - STEP_CHARS;
    if (over <= 0) break;
    if (typeof step[field] !== "string") continue;
    const keep = step[field].length - over - 20;
    if (keep > 200) step[field] = `${step[field].slice(0, keep)}\n…`; else delete step[field];
  }
  return step;
}
// One check-in sends at most this much file text (Workforcio asks again for the rest next time).
const MAX_FILE_UPLOADS = 8;
const MAX_UPLOAD_BYTES = 1024 * 1024;
const MAX_FILE_WRITES = 10;
// One check-in sends at most this many scheduled-job results (the rest come at the next one).
const MAX_RUN_RESULTS = 5;
// One check-in pauses or turns on at most this many jobs.
const MAX_SCHEDULE_ACTIONS = 5;
// The server answered and refused, so repeating the same request cannot succeed.
const isRejected = (error) => error?.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
export class ConnectorDaemon {
  constructor({
    client,
    adapter,
    connectorVersion = "0.1.0",
    heartbeatMs = 30_000,
    pollMs = 2_000,
    leaseSeconds = 60,
    leaseRenewMs = 3_000,
    streamMs = 500,
    stepStartMs = 1_500,
    updateMs = 6 * 60 * 60 * 1000,
    maxConcurrent = 4,
    reportRetryMs = 1_000,
    checkForUpdate,
    onHealthy,
    agentsFile,
    shareToolOutput = true,
    logger = console,
  }) {
    this.client = client;
    this.adapter = adapter;
    this.connectorVersion = connectorVersion;
    this.heartbeatMs = heartbeatMs;
    this.pollMs = pollMs;
    this.leaseSeconds = leaseSeconds;
    this.leaseRenewMs = leaseRenewMs;
    this.streamMs = streamMs;
    this.stepStartMs = stepStartMs;
    this.updateMs = updateMs;
    this.maxConcurrent = Math.max(1, Math.min(16, Number(maxConcurrent) || 4));
    this.reportRetryMs = reportRetryMs;
    this.checkForUpdate = checkForUpdate;
    this.onHealthy = onHealthy;
    this.agentsFile = agentsFile;
    this.shareToolOutput = shareToolOutput !== false;
    this.logger = logger;
    this.stopped = false;
  }
  stop() {
    this.stopped = true;
  }
  log(message, fields = {}) {
    this.logger.error(JSON.stringify({ level: "error", at: new Date().toISOString(), message, ...fields }));
  }
  /** The agent runtime's version line, read at most every six hours; a failed read only leaves it out. */
  async runtimeVersion() {
    if (!this.adapter.runtime) return undefined;
    if (this.runtime && Date.now() - this.runtime.at < RUNTIME_CHECK_MS) return this.runtime.version;
    const version = await this.adapter.runtime().catch((error) => { this.log("runtime.version_failed", describeError(error)); return undefined; });
    this.runtime = { version, at: Date.now() };
    return version;
  }

  /** The agents found before the last restart, saved beside the config; none when there is no readable copy. */
  async savedAgents() {
    if (!this.agentsFile) return undefined;
    try {
      const saved = JSON.parse(await readFile(this.agentsFile, "utf8"));
      return Array.isArray(saved?.agents) ? saved.agents.filter((agent) => typeof agent?.id === "string" && typeof agent?.name === "string") : undefined;
    } catch (error) {
      if (error?.code !== "ENOENT") this.log("agents.saved_unreadable", describeError(error));
      return undefined;
    }
  }
  async saveAgents(agents) {
    const text = `${JSON.stringify({ agents })}\n`;
    if (!this.agentsFile || text === this.savedAgentsText) return;
    const temporary = `${this.agentsFile}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, this.agentsFile);
      this.savedAgentsText = text;
    } catch (error) {
      this.log("agents.save_failed", describeError(error));
    }
  }

  async heartbeat() {
    let agents;
    try {
      agents = await this.adapter.agents();
      this.knownAgents = agents;
      this.discovered = true;
      await this.saveAgents(agents);
    } catch (error) {
      // A slow or failed agent listing must not take the whole gateway offline. Report the last agents that were seen, or
      // on a fresh start the ones saved before the restart, or none, so the machine still checks in while the listing
      // catches up (a busy machine can take longer than the timeout to list its agents right after a restart).
      this.knownAgents ??= await this.savedAgents();
      agents = this.knownAgents ?? [];
      this.log("agents.discovery_failed", { ...describeError(error), reported: agents.length });
    }
    // Each agent's markdown files go along by name, size and hash only; their text is sent when Workforcio asks for it.
    const listed = this.discovered && this.adapter.files ? await this.fileManifest(agents) : null;
    const reported = listed ? agents.map((agent) => (listed.has(agent.id) ? { ...agent, files: listed.get(agent.id) } : agent)) : agents;
    // Each agent's own scheduled jobs go along whole only when they changed since Workforcio last said it stored them;
    // otherwise just their fingerprint, so Workforcio can ask for them again if it lost them.
    const schedules = this.discovered && this.adapter.schedules ? await this.scheduleReport(agents) : null;
    const response = await this.client.heartbeat(reported, this.connectorVersion, await this.runtimeVersion(), schedules ? (schedules.hash === this.schedulesStored ? { hash: schedules.hash } : schedules) : undefined);
    if (schedules && response?.schedules?.stored === schedules.hash) this.schedulesStored = schedules.hash;
    else if (response?.schedules?.send) this.schedulesStored = null;
    // Jobs the owner is moving to Workforcio or back: paused or turned on here, one batch at a time beside the claim loop.
    if (response?.schedules?.actions?.length && this.adapter.schedules?.pause && !this.actionSync) {
      this.actionSync = this.runActions(response.schedules.actions)
        .catch((error) => this.log("schedules.actions_failed", describeError(error)))
        .finally(() => { this.actionSync = null; });
    }
    // Runs whose results the owner wants in the agent's chat, read and sent beside the claim loop, one batch at a time.
    if (response?.schedules?.results?.length && this.adapter.schedules?.latestRun && !this.runSync) {
      this.runSync = this.sendRuns(response.schedules.results)
        .catch((error) => this.log("schedules.runs_failed", describeError(error)))
        .finally(() => { this.runSync = null; });
    }
    // Connecting agents to Workforcio's tools runs Hermes several times, so it runs beside the claim loop, one sync at a time.
    if (response?.harness && this.adapter.syncHarness && !this.harnessSync) {
      this.harnessSync = this.adapter
        .syncHarness({ mcpUrl: this.client.mcpUrl, agents: response.harness.agents ?? [], knownAgents: agents.map((agent) => agent.id), mint: (agentId) => this.client.mintToolToken(agentId) })
        // Agents whose token changed: their running Hermes gateway restarts to read it, or the log says why it could not.
        .then((result) => { if (result?.gateways?.length) this.log("harness.gateways_restarted", { gateways: result.gateways }); })
        .catch((error) => this.log("harness.sync_failed", { ...describeError(error), ...(error?.reasons ? { agents: error.reasons } : {}), ...(error?.gateways?.length ? { gateways: error.gateways } : {}) }))
        .finally(() => { this.harnessSync = null; });
    }
    // Files Workforcio wants read, and changes the owner made or approved, run beside the claim loop, one batch at a time.
    if (response?.files && this.adapter.files && !this.fileSync) {
      this.fileSync = this.syncFiles(response.files)
        .catch((error) => this.log("files.sync_failed", describeError(error)))
        .finally(() => { this.fileSync = null; });
    }
    return agents.length;
  }
  /**
   * Every agent's scheduled jobs with this machine's timezone (cron times are read in it) and their fingerprint. An agent
   * whose jobs cannot be read is left out, so Workforcio keeps what it last had for it rather than showing it has none.
   */
  async scheduleReport(agents) {
    const listed = [];
    for (const agent of agents) {
      try { listed.push({ agentId: agent.id, jobs: await this.adapter.schedules.list(agent.id) }); }
      catch (error) { this.log("schedules.list_failed", { ...describeError(error), agentId: agent.id }); }
    }
    let timeZone = "UTC";
    try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { /* the default stands */ }
    const report = { timeZone, agents: listed };
    return { hash: schedulesHash(report), ...report };
  }
  /** Pauses or turns on each job Workforcio asked about and says how each went (a moved job's prompt goes with it). */
  async runActions(actions) {
    const results = [];
    for (const item of actions.slice(0, MAX_SCHEDULE_ACTIONS)) {
      if (item?.action !== "pause" && item?.action !== "resume") continue;
      try {
        const done = await this.adapter.schedules[item.action](item.agentId, item.jobId);
        results.push({ agentId: item.agentId, jobId: item.jobId, action: item.action, ok: true, ...done });
      } catch (error) {
        results.push({ agentId: item.agentId, jobId: item.jobId, action: item.action, ok: false, error: reportableCode(error) });
      }
    }
    if (results.length) await this.client.scheduleActions({ results });
  }
  /** The newest run of each job Workforcio asked about; one with no newer run says so, so Workforcio stops asking. */
  async sendRuns(wanted) {
    const runs = [];
    for (const item of wanted.slice(0, MAX_RUN_RESULTS)) {
      try {
        const run = await this.adapter.schedules.latestRun(item.agentId, item.jobId, item.after ?? null);
        runs.push({ agentId: item.agentId, jobId: item.jobId, ...(run ?? { none: true }) });
      } catch (error) {
        runs.push({ agentId: item.agentId, jobId: item.jobId, error: reportableCode(error) });
      }
    }
    if (runs.length) await this.client.scheduleRuns({ runs });
  }
  /** Each agent's markdown files; an agent whose files cannot be listed is reported without them. */
  async fileManifest(agents) {
    const listed = new Map();
    for (const agent of agents) {
      try { listed.set(agent.id, await this.adapter.files.list(agent.id)); }
      catch (error) { this.log("files.list_failed", { ...describeError(error), agentId: agent.id }); }
    }
    return listed;
  }
  /**
   * Makes the changes Workforcio sent (each checked against the file as it is now, with its earlier copy kept), then sends
   * the text of every file it asked for and every file just changed, and how each change went, in one request.
   */
  async syncFiles({ upload = [], writes = [] } = {}) {
    const results = [];
    const wanted = new Map();
    for (const write of writes.slice(0, MAX_FILE_WRITES)) {
      try {
        const done = await this.adapter.files.write(write.agentId, write.path, write);
        results.push({ id: write.id, ok: true, hash: done.hash });
        wanted.set(`${write.agentId}\0${write.path}`, { agentId: write.agentId, path: write.path });
      } catch (error) {
        results.push({ id: write.id, ok: false, error: reportableCode(error) });
      }
    }
    for (const item of upload) if (wanted.size < MAX_FILE_UPLOADS) wanted.set(`${item.agentId}\0${item.path}`, { agentId: item.agentId, path: item.path });
    const uploads = [];
    let bytes = 0;
    for (const { agentId, path } of wanted.values()) {
      try {
        const file = await this.adapter.files.read(agentId, path);
        bytes += Buffer.byteLength(file.content, "utf8");
        if (bytes > MAX_UPLOAD_BYTES && uploads.length) break;
        uploads.push({ agentId, ...file });
      } catch (error) {
        uploads.push({ agentId, path, error: reportableCode(error) });
      }
    }
    if (results.length || uploads.length) await this.client.agentFiles({ uploads, results });
  }
  async report(id, leaseToken, outcome, reply, errorCode, metadata) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.complete(id, leaseToken, outcome, reply, errorCode, metadata);
      } catch (error) {
        if (attempt >= 3 || isRejected(error)) throw error;
        this.log("result.report_retry", { ...describeError(error), attempt });
        await sleep(this.reportRetryMs * attempt);
      }
    }
  }
  async execute(command) {
    const progress = (message, metadata) =>
      this.client.progress(command.id, command.leaseToken, message, metadata);
    const controller = new AbortController();
    let pendingResponse = "";
    let firstTokenReported = false;
    let firstTokenReport = Promise.resolve();
    // Streamed text is only a preview; the completion carries the full reply. Deltas are batched into at most one progress
    // POST per streamMs, and a chunk that fails is logged and retried with a later batch, so it can never fail the run.
    let streaming = null;
    let streamFailures = 0;
    let streamRetryAt = 0;
    const streamResponse = () => {
      if (streaming || !pendingResponse || Date.now() < streamRetryAt) return;
      const delta = pendingResponse.slice(0, 1500);
      pendingResponse = pendingResponse.slice(delta.length);
      streaming = progress("Response streaming", { kind: "response_delta", delta })
        .then(
          () => {
            streamFailures = 0;
          },
          (error) => {
            streamFailures++;
            // A refused chunk cannot succeed when repeated; anything else goes back ahead of the newer text and waits longer each time.
            if (!isRejected(error)) pendingResponse = delta + pendingResponse;
            streamRetryAt = Date.now() + Math.min(30_000, this.streamMs * 2 ** streamFailures);
            this.log("response.stream_failed", { ...describeError(error), failures: streamFailures });
          },
        )
        .finally(() => {
          streaming = null;
        });
    };
    const streamTimer = setInterval(streamResponse, this.streamMs);
    streamTimer.unref?.();
    // The agent's own tool calls, as steps the owner sees while it works. A finished call is one update; its start is reported
    // only when it is still running after stepStartMs (a long command), so quick calls cost one request each. A step that
    // cannot be posted is logged and dropped: it never fails the run.
    const stepStarts = new Map();
    const stepReports = new Set();
    const postStep = (message, metadata) => {
      const report = progress(message, { source: "agent", ...metadata })
        .catch((error) => this.log("step.report_failed", describeError(error)))
        .finally(() => stepReports.delete(report));
      stepReports.add(report);
    };
    const onStep = (step) => {
      const key = step.id ?? step.tool;
      clearTimeout(stepStarts.get(key));
      stepStarts.delete(key);
      if (step.event === "start") {
        const timer = setTimeout(() => { stepStarts.delete(key); postStep(`Using ${step.tool}`, { kind: "tool_start", tool: step.tool, detail: step.detail }); }, this.stepStartMs);
        timer.unref?.();
        stepStarts.set(key, timer);
        return;
      }
      // The arguments, result and error go along for the owner's run replay unless this machine keeps them (shareToolOutput: false).
      const replay = this.shareToolOutput ? Object.fromEntries(["input", "output", "error"].filter((field) => step[field]).map((field) => [field, step[field]])) : {};
      postStep(`Used ${step.tool}`, fitStep({ kind: "tool_call", tool: step.tool, detail: step.detail, ms: step.ms, ok: step.ok, ...replay }));
    };
    let renewing = false;
    let leaseValidUntil = Date.now() + this.leaseSeconds * 1000;
    const renewal = setInterval(() => {
      if (renewing) return;
      renewing = true;
      progress("Still working", { leaseRenewal: true })
        .then(() => {
          leaseValidUntil = Date.now() + this.leaseSeconds * 1000;
        })
        .catch((error) => {
          // A transient network or server failure keeps the agent running; only a refused lease or one that has run out stops it.
          const lost = isRejected(error) || Date.now() >= leaseValidUntil;
          this.log("lease.renewal_failed", { ...describeError(error), aborted: lost });
          if (lost) controller.abort();
        })
        .finally(() => {
          renewing = false;
        });
    }, this.leaseRenewMs);
    renewal.unref?.();
    let inputDir;
    try {
      const inputAttachments = Array.isArray(command.payload?.attachments)
        ? command.payload.attachments.slice(0, 10)
        : [];
      if (inputAttachments.length) {
        await progress(
          `Downloading ${inputAttachments.length} attached file${inputAttachments.length === 1 ? "" : "s"}`,
        );
        inputDir = await mkdtemp(join(tmpdir(), "workforcio-input-"));
        const paths = [];
        for (let index = 0; index < inputAttachments.length; index++) {
          const path = join(
            inputDir,
            `${index}-${basename(inputAttachments[index].name)}`,
          );
          await writeFile(
            path,
            await this.client.download(command.id, command.leaseToken, index),
          );
          paths.push(path);
        }
        command = {
          ...command,
          payload: {
            ...command.payload,
            message: `${command.payload.message || "Review the attached files."}\n\nFiles attached by the user:\n${paths.map((path) => `- ${path}`).join("\n")}`,
          },
        };
      }
      await progress("Agent started", { kind: "agent_started" });
      const result = await this.adapter.execute(command, {
        onProgress: progress,
        onResponseDelta: (delta) => {
          pendingResponse += String(delta);
          if (!firstTokenReported) {
            firstTokenReported = true;
            firstTokenReport = progress("First response received", { kind: "first_token" }).catch((error) => this.log("latency.first_token_failed", describeError(error)));
          }
        },
        onStep,
        signal: controller.signal,
      });
      await firstTokenReport;
      // Steps already on their way land before the completion, which would close the run to them.
      for (const timer of stepStarts.values()) clearTimeout(timer);
      await Promise.all(stepReports);
      // Text still waiting to stream is not sent: the completion carries it. Only a chunk already on its way is awaited.
      clearInterval(streamTimer);
      await streaming;
      const attachments = [];
      for (const path of result.attachmentPaths ?? []) {
        // A status line must not fail a run the agent has already finished.
        await progress("Uploading a finished file").catch((error) => this.log("upload.progress_failed", describeError(error)));
        attachments.push(
          await this.client.upload(
            command.id,
            command.leaseToken,
            await readAttachment(path),
          ),
        );
      }
      const reply =
        typeof result.reply === "string" && result.reply.length > MAX_REPLY_LENGTH
          ? result.reply.slice(0, MAX_REPLY_LENGTH - TRUNCATED.length) + TRUNCATED
          : result.reply;
      await this.report(
        command.id,
        command.leaseToken,
        "completed",
        reply,
        undefined,
        { ...result.metadata, attachments },
      );
    } catch (error) {
      const retryable = error?.retryable !== false;
      const detail = failureDetail(error);
      await this.report(
        command.id,
        command.leaseToken,
        retryable ? "failed_retryable" : "failed_terminal",
        undefined,
        reportableCode(error),
        // A model provider failure says which model failed, so Workforcio can choose a different one to try.
        detail || error?.model ? { ...(detail ? { errorDetail: detail } : {}), ...(error?.model ? { model: error.model } : {}) } : undefined,
      ).catch((reportError) => this.log("result.report_failed", describeError(reportError)));
    } finally {
      clearInterval(streamTimer);
      clearInterval(renewal);
      for (const timer of stepStarts.values()) clearTimeout(timer);
      if (inputDir)
        await rm(inputDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  async run() {
    let heartbeatDue = 0;
    let updateDue = Date.now() + jitter(60_000);
    let failures = 0;
    let healthy = false;
    const active = new Map();
    while (!this.stopped) {
      try {
        if (Date.now() >= heartbeatDue) {
          heartbeatDue = Date.now() + this.heartbeatMs;
          try {
            await this.heartbeat();
            // An update counts as healthy once it has really listed the agents, not just checked in without them.
            if (!healthy && this.discovered) { await this.onHealthy?.(); healthy = true; }
          } catch (error) {
            // Keep claiming while the heartbeat is failing; a revoked token still stops the gateway.
            if (error.status === 401) throw error;
            heartbeatDue = Date.now() + Math.min(this.heartbeatMs, 5_000);
            this.log("heartbeat.failed", describeError(error));
          }
        }
        if (!active.size && this.checkForUpdate && Date.now() >= updateDue) {
          // Schedule the next check first: a failing check used to repeat on every loop and stop all claims.
          updateDue = Date.now() + this.updateMs;
          let update;
          try {
            update = await this.checkForUpdate();
          } catch (error) {
            updateDue = Date.now() + Math.min(this.updateMs, 60 * 60 * 1000);
            this.log("update.check_failed", describeError(error));
          }
          if (update?.updated) throw Object.assign(new Error("GATEWAY_UPDATE_RESTART"), { code: "GATEWAY_UPDATE_RESTART", restart: true });
        }
        if (active.size >= this.maxConcurrent) {
          await Promise.race([...active.values(), sleep(1000)]);
          continue;
        }
        const activeAgentIds = [...active.keys()];
        const { command } = await this.client.claim(this.leaseSeconds, active.size ? 1 : 25, activeAgentIds);
        if (command) {
          const task = this.execute(command).finally(() => active.delete(command.agentId));
          active.set(command.agentId, task);
        }
        failures = 0;
        if (!command) await sleep(jitter(Math.min(this.pollMs, 250)));
      } catch (error) {
        failures++;
        this.log("connector.loop_failed", { ...describeError(error), failures });
        if (error.status === 401 || error.restart) throw error;
        await sleep(
          jitter(Math.min(60_000, 1000 * 2 ** Math.min(failures, 6))),
        );
      }
    }
    await Promise.allSettled(active.values());
  }
}
