import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..");
const installer = await readFile(join(root, "install/install.sh"), "utf8");
const version = installer.match(/^VERSION="([^"]+)"/m)[1];

// The installer accepts only the archive whose SHA-256 it carries. Pack this checkout the way a release is packed and
// give a copy of the installer that archive's hash, so the test runs the real install script against this source.
async function release(base) {
  const directory = join(base, "gateway/releases", version);
  await mkdir(directory, { recursive: true });
  const archive = join(directory, `workforcio-gateway-${version}.tar.gz`);
  await promisify(execFile)("tar", ["-czf", archive, "-C", root, "package.json", "src", "README.md", "config.example.json", "config.generic.example.json"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  const script = join(base, "install.sh");
  await writeFile(script, installer.replace(/^ARCHIVE_SHA256="[a-f0-9]{64}"/m, `ARCHIVE_SHA256="${sha256}"`));
  return script;
}

// A Linux machine without systemd: the real installer runs against a local Workforcio stand-in and stubbed system tools.
async function machine({ supervisord }) {
  const base = await mkdtemp(join(tmpdir(), "workforcio-installer-"));
  const home = join(base, "home");
  const bin = join(base, "bin");
  const conf = join(base, "conf.d");
  await Promise.all([mkdir(home), mkdir(bin), mkdir(conf)]);
  const script = await release(base);
  const stub = (name, body) => writeFile(join(bin, name), `#!/bin/sh\n${body}\n`).then(() => chmod(join(bin, name), 0o755));
  await stub("uname", "echo Linux");
  await stub("systemctl", "exit 1");
  await stub("sudo", "exit 1");
  await stub("hermes", 'echo "Gateways:"');
  await stub("pgrep", "exit 1");
  await stub("nohup", "exec sleep 30");
  await stub("crontab", `if [ "$1" = "-l" ]; then cat "${base}/crontab" 2>/dev/null || exit 1; else cp "$1" "${base}/crontab"; fi`);
  await stub("supervisorctl", `echo "$*" >> "${base}/supervisorctl.log"\ncase "$1" in\n  pid) ${supervisord ? "echo 4242" : "echo 'unix:///var/run/supervisor.sock no such file' >&2; exit 1"} ;;\n  status) echo "workforcio-gateway RUNNING pid 99, uptime 0:00:06" ;;\nesac`);
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url.startsWith("/gateway/")) {
      try { response.end(await readFile(join(base, request.url))); } catch { response.writeHead(404).end(); }
      return;
    }
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/api/connector/enroll" ? { machineId: "machine-1", token: "wfc_test_token" } : {}));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const run = () => new Promise((done) => {
    const child = spawn("sh", [script, "--url", `http://127.0.0.1:${server.address().port}`, "--code", "TESTCODE", "--adapter", "hermes"], {
      env: { HOME: home, PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"), WORKFORCIO_SUPERVISOR_DIR: conf },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
  const configDir = join(home, ".config/workforcio-gateway");
  const cleanup = async () => {
    server.close();
    const pid = Number(await readFile(join(configDir, "gateway.pid"), "utf8").catch(() => "0"));
    if (pid) try { process.kill(pid); } catch {}
    await rm(base, { recursive: true, force: true });
  };
  return { base, home, conf, configDir, run, cleanup };
}

test("installer registers the gateway with supervisord and retires the reboot-less runner", { timeout: 60_000 }, async () => {
  const host = await machine({ supervisord: true });
  const oldRunner = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    const starter = join(host.configDir, "start-gateway.sh");
    await mkdir(host.configDir, { recursive: true });
    await writeFile(join(host.configDir, "gateway.pid"), `${oldRunner.pid}\n`);
    await writeFile(join(host.base, "crontab"), `0 * * * * /usr/bin/true\n@reboot ${starter}\n`);
    const result = await host.run();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Registering the gateway with supervisord/);
    assert.match(result.stdout, /Persistence: Verified: supervisord restarts the gateway/);
    const program = await readFile(join(host.conf, "workforcio-gateway.conf"), "utf8");
    assert.match(program, /^\[program:workforcio-gateway\]$/m);
    assert.ok(program.includes(`src/cli.mjs run --config ${host.configDir}/config.json`));
    assert.match(program, /^autostart=true$/m);
    assert.match(program, /^autorestart=true$/m);
    assert.ok(program.includes(`environment=HOME="${host.home}"`));
    if (process.getuid?.() !== 0) assert.ok(program.includes(`user=${userInfo().username}`));
    const calls = (await readFile(join(host.base, "supervisorctl.log"), "utf8")).trim().split("\n");
    assert.deepEqual(calls.slice(0, 4), ["pid", "reread", "update workforcio-gateway", "restart workforcio-gateway"]);
    assert.equal(await readFile(join(host.base, "crontab"), "utf8"), "0 * * * * /usr/bin/true\n");
    assert.equal(oldRunner.exitCode ?? oldRunner.signalCode ?? (await new Promise((done) => oldRunner.once("exit", (code, signal) => done(code ?? signal)))), "SIGTERM");
    assert.equal((await readFile(join(host.configDir, "token"), "utf8")).trim(), "wfc_test_token");
  } finally {
    try { oldRunner.kill(); } catch {}
    await host.cleanup();
  }
});

test("installer warns that the gateway will not survive a reboot when nothing can restart it", { timeout: 60_000 }, async () => {
  const host = await machine({ supervisord: false });
  try {
    const result = await host.run();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /does not run systemd or supervisord/);
    assert.match(result.stderr, /WARNING: The gateway is running now, but nothing on this machine will start it again after a reboot/);
    assert.match(result.stdout, /Persistence: NOT persistent: no cron daemon is running/);
    assert.doesNotMatch(result.stdout, /Persistence: (Verified|Configured)/);
  } finally {
    await host.cleanup();
  }
});
