#!/usr/bin/env node
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createClient } from "./client.mjs";
import { ConnectorDaemon } from "./daemon.mjs";
import { createAdapter } from "./adapter.mjs";
import { checkForUpdate, confirmHealthyUpdate, prepareStartupRecovery, updaterPaths } from "./updater.mjs";

const version = "0.16.0";
const args = process.argv.slice(2);
const value = (flag) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };

async function saveToken(path, token) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${token}\n`, { mode: 0o600, flag: "wx" });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

async function enroll() {
  const baseUrl = value("--url");
  const code = value("--code");
  const tokenFile = value("--token-file");
  if (!baseUrl || !code || !tokenFile) throw new Error("Usage: workforcio-gateway enroll --url https://... --code CODE --token-file /secure/path/token");
  const result = await createClient({ baseUrl, token: "" }).enroll(code, version);
  await saveToken(tokenFile, result.token);
  console.log(JSON.stringify({ enrolled: true, machineId: result.machineId, tokenFile }));
}

async function run() {
  const configPath = value("--config");
  if (!configPath) throw new Error("Usage: workforcio-gateway run --config /path/config.json");
  const paths = updaterPaths(configPath);
  await prepareStartupRecovery(paths);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const tokenPath = process.env.WORKFORCE_CONNECTOR_TOKEN_FILE ?? config.tokenFile;
  const token = (process.env.WORKFORCE_CONNECTOR_TOKEN ?? (await readFile(tokenPath, "utf8"))).trim();
  const daemon = new ConnectorDaemon({
    client: createClient({ baseUrl: config.baseUrl, token }),
    adapter: createAdapter(config),
    connectorVersion: version,
    heartbeatMs: config.heartbeatMs,
    pollMs: config.pollMs,
    updateMs: config.updateMs,
    maxConcurrent: config.maxConcurrent,
    checkForUpdate: () => checkForUpdate({ baseUrl: config.baseUrl, currentVersion: version, paths }),
    onHealthy: () => confirmHealthyUpdate(paths),
    agentsFile: join(dirname(configPath), "agents.json"),
    shareToolOutput: config.shareToolOutput !== false,
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => daemon.stop());
  await daemon.run();
}

const command = args[0];
(command === "self-test" ? Promise.resolve(console.log(JSON.stringify({ healthy: true, version }))) : command === "enroll" ? enroll() : command === "run" ? run() : Promise.reject(new Error("Usage: workforcio-gateway <enroll|run>"))).catch((error) => {
  console.error(JSON.stringify({ level: "error", message: error.message, code: error.code }));
  process.exitCode = 1;
});
