import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

// Release archives and their manifest are published by Workforcio, not kept here, so this checks what the source can:
// every place that names the version agrees, and both installers pin an archive hash.
test("package, CLI and installers name the same gateway version", async () => {
  const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  const cli = await readFile(resolve(root, "src/cli.mjs"), "utf8");
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  const powershell = await readFile(resolve(root, "install/install.ps1"), "utf8");
  assert.equal(cli.match(/^const version = "([^"]+)";/m)?.[1], version);
  assert.equal(shell.match(/^VERSION="([^"]+)"/m)?.[1], version);
  assert.equal(powershell.match(/^\$Version = "([^"]+)"/m)?.[1], version);
  assert.match(shell, /^ARCHIVE_SHA256="[a-f0-9]{64}"$/m);
  assert.match(powershell, /^\$ArchiveSha256 = "[a-f0-9]{64}"$/m);
});

test("Linux installer supports headless machines without a systemd user session", async () => {
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  assert.match(shell, /No systemd user session was found/);
  assert.match(shell, /\/etc\/systemd\/system\/workforcio-gateway\.service/);
  assert.match(shell, /WantedBy=multi-user\.target/);
  assert.match(shell, /systemctl enable --now workforcio-gateway\.service/);
});

test("installer can be rerun after enrollment without consuming another code", async () => {
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  assert.match(shell, /if \[ -s "\$TOKEN_FILE" \]/);
  assert.match(shell, /api\/connector\/heartbeat/);
  assert.match(shell, /secure gateway token is valid/);
  assert.match(shell, /saved gateway token is no longer valid/);
  assert.match(shell, /rm -f "\$TOKEN_FILE"/);
});

test("Linux installer supports containers that do not run systemd", async () => {
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  assert.match(shell, /\[ -d \/run\/systemd\/system \]/);
  assert.match(shell, /portable Workforcio background supervisor/);
  assert.match(shell, /nohup "\$RUNNER"/);
  assert.match(shell, /"\$STARTER" --restart/);
  assert.match(shell, /@reboot/);
  assert.match(shell, /nothing on this machine will start it again after a reboot/);
  assert.match(shell, /supervisorctl update workforcio-gateway/);
  assert.match(shell, /Persistence: \$PERSISTENCE_STATUS/);
});

test("installers verify their registered restart mechanisms", async () => {
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  const powershell = await readFile(resolve(root, "install/install.ps1"), "utf8");
  assert.match(shell, /systemctl --user is-enabled --quiet/);
  assert.match(shell, /systemctl is-enabled --quiet/);
  assert.match(shell, /launchctl print/);
  assert.match(shell, /crontab -l.*grep -Fq/);
  assert.match(powershell, /Get-ScheduledTask/);
  assert.match(powershell, /MSFT_TaskLogonTrigger/);
});

test("installers bring a verified Node.js when the machine's is missing or too old", async () => {
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  const powershell = await readFile(resolve(root, "install/install.ps1"), "utf8");
  // Ubuntu 24.04, Debian 12 and Amazon Linux 2023 package Node.js 18, and cloud Windows Server images lack winget.
  assert.doesNotMatch(shell, /apt-get install -y nodejs|dnf install -y nodejs|brew install node/);
  assert.doesNotMatch(powershell, /winget install/);
  for (const platform of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) assert.match(shell, new RegExp(`NODE_PLATFORM="${platform}"; NODE_SHA256="[a-f0-9]{64}"`));
  assert.match(shell, /https:\/\/nodejs\.org\/dist\/v\$NODE_RUNTIME_VERSION/);
  assert.match(shell, /verify_sha256 "\$TMP_DIR\/node\.tar\.gz" "\$NODE_SHA256"/);
  assert.match(shell, /GNU_LIBC_VERSION/);
  assert.match(powershell, /"win-arm64", "[a-f0-9]{64}"/);
  assert.match(powershell, /"win-x64", "[a-f0-9]{64}"/);
  assert.match(powershell, /Get-FileHash \$NodeArchive -Algorithm SHA256/);
  assert.match(powershell, /-Execute \$NodeExe/);
});

test("Linux installer works from cloud consoles and keeps the shell's PATH for agent tools", async () => {
  const shell = await readFile(resolve(root, "install/install.sh"), "utf8");
  assert.match(shell, /USER="\$\{USER:-\$\(id -un\)\}"/);
  assert.match(shell, /getent passwd "\$USER"/);
  assert.match(shell, /"\$HOME\/\.local\/bin"/);
  assert.match(shell, /You ran this with sudo/);
  assert.match(shell, /outbound HTTPS \(TCP 443\)/);
  assert.equal(shell.match(/Environment="PATH=\$PATH"/g)?.length, 2);
  assert.match(shell, /environment=HOME=\\"\$HOME\\",PATH=\\"\$PATH\\"/);
});

test("Windows installer keeps cloud servers running after reboots", async () => {
  const powershell = await readFile(resolve(root, "install/install.ps1"), "utf8");
  assert.match(powershell, /-LogonType S4U/);
  assert.match(powershell, /New-ScheduledTaskTrigger -AtStartup/);
  assert.match(powershell, /MSFT_TaskBootTrigger/);
  assert.match(powershell, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(powershell, /-UseBasicParsing/);
});
