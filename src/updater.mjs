import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[a-f0-9]{64}$/;

export class RestartForUpdate extends Error {
  constructor(message = "GATEWAY_UPDATE_RESTART") { super(message); this.code = message; }
}

export function compareVersions(left, right) {
  const a = String(left).split(".").map(Number);
  const b = String(right).split(".").map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  return 0;
}

export function validateManifest(value, baseUrl) {
  if (!value || !VERSION.test(value.version) || !SHA256.test(value.sha256) || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > MAX_ARCHIVE_BYTES) throw new Error("UPDATE_MANIFEST_INVALID");
  const base = new URL(baseUrl);
  const archive = new URL(value.url, base);
  if (base.protocol !== "https:" || archive.protocol !== "https:" || archive.origin !== base.origin) throw new Error("UPDATE_ORIGIN_INVALID");
  return { version: value.version, sha256: value.sha256, size: value.size, url: archive.href };
}

export function updaterPaths(configPath) {
  const installDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  return { installDir, previousDir: `${installDir}.previous`, failedDir: `${installDir}.failed`, stateFile: join(dirname(configPath), "update-state.json"), parent: dirname(installDir) };
}

async function writeJsonAtomic(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function prepareStartupRecovery(paths) {
  let state;
  try { state = JSON.parse(await readFile(paths.stateFile, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  const attempts = Number(state.attempts ?? 0) + 1;
  if (attempts < 3) { await writeJsonAtomic(paths.stateFile, { ...state, attempts }); return; }
  await rm(paths.failedDir, { recursive: true, force: true });
  await rename(paths.installDir, paths.failedDir);
  await rename(paths.previousDir, paths.installDir);
  await rm(paths.stateFile, { force: true });
  throw new RestartForUpdate("GATEWAY_UPDATE_ROLLED_BACK");
}

export async function confirmHealthyUpdate(paths) {
  try { await access(paths.stateFile); } catch { return; }
  await rm(paths.previousDir, { recursive: true, force: true });
  await rm(paths.failedDir, { recursive: true, force: true });
  await rm(paths.stateFile, { force: true });
}

export async function checkForUpdate({ baseUrl, currentVersion, paths, fetcher = fetch, extractor = async (archive, destination) => exec("tar", ["-xzf", archive, "-C", destination]) }) {
  const manifestResponse = await fetcher(new URL("/gateway/releases/stable.json", baseUrl), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(30_000) });
  if (!manifestResponse.ok) throw new Error("UPDATE_MANIFEST_UNAVAILABLE");
  const manifest = validateManifest(await manifestResponse.json(), baseUrl);
  if (compareVersions(manifest.version, currentVersion) <= 0) return { updated: false };
  const response = await fetcher(manifest.url, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error("UPDATE_DOWNLOAD_FAILED");
  const archiveBytes = Buffer.from(await response.arrayBuffer());
  if (archiveBytes.length !== manifest.size) throw new Error("UPDATE_SIZE_MISMATCH");
  if (createHash("sha256").update(archiveBytes).digest("hex") !== manifest.sha256) throw new Error("UPDATE_HASH_MISMATCH");
  await mkdir(paths.parent, { recursive: true });
  const stage = join(paths.parent, `.workforcio-update-${process.pid}-${Date.now()}`);
  const archive = `${stage}.tar.gz`;
  await mkdir(stage, { mode: 0o700 });
  try {
    await writeFile(archive, archiveBytes, { mode: 0o600 });
    await extractor(archive, stage);
    const pkg = JSON.parse(await readFile(join(stage, "package.json"), "utf8"));
    if (pkg.version !== manifest.version) throw new Error("UPDATE_VERSION_MISMATCH");
    const stagedCli = join(stage, "src", "cli.mjs");
    if (!(await stat(stagedCli)).isFile()) throw new Error("UPDATE_CONTENT_INVALID");
    const preflight = await exec(process.execPath, [stagedCli, "self-test"]);
    const health = JSON.parse(preflight.stdout.trim());
    if (health.healthy !== true || health.version !== manifest.version) throw new Error("UPDATE_PREFLIGHT_FAILED");
    await rm(paths.previousDir, { recursive: true, force: true });
    await writeJsonAtomic(paths.stateFile, { from: currentVersion, to: manifest.version, attempts: 0 });
    await rename(paths.installDir, paths.previousDir);
    try { await rename(stage, paths.installDir); }
    catch (error) { await rename(paths.previousDir, paths.installDir); await rm(paths.stateFile, { force: true }); throw error; }
    return { updated: true, version: manifest.version };
  } finally {
    await rm(archive, { force: true });
    await rm(stage, { recursive: true, force: true });
  }
}
