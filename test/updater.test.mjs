import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkForUpdate,
  compareVersions,
  prepareStartupRecovery,
  RestartForUpdate,
  validateManifest,
} from "../src/updater.mjs";

test("validates same-origin update metadata and semantic versions", () => {
  assert.equal(compareVersions("0.5.0", "0.4.9"), 1);
  assert.equal(compareVersions("0.5.0", "0.5.0"), 0);
  assert.throws(
    () => validateManifest({ version: "0.6.0", sha256: "a".repeat(64), size: 10, url: "https://evil.example/release.tgz" }, "https://workforcio.example"),
    /UPDATE_ORIGIN_INVALID/,
  );
});

test("verifies and atomically stages an update", async () => {
  const root = await mkdtemp(join(tmpdir(), "workforcio-updater-"));
  const paths = {
    installDir: join(root, "current"),
    previousDir: join(root, "current.previous"),
    failedDir: join(root, "current.failed"),
    stateFile: join(root, "update-state.json"),
    parent: root,
  };
  await mkdir(paths.installDir);
  await writeFile(join(paths.installDir, "old.txt"), "old");
  const bytes = Buffer.from("verified archive fixture");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const manifest = { version: "0.6.0", sha256, size: bytes.length, url: "/gateway/releases/0.6.0/release.tar.gz" };
  const fetcher = async (url) =>
    String(url).endsWith("stable.json")
      ? new Response(JSON.stringify(manifest), { status: 200 })
      : new Response(bytes, { status: 200 });
  const extractor = async (_archive, destination) => {
    await mkdir(join(destination, "src"));
    await writeFile(join(destination, "package.json"), JSON.stringify({ version: "0.6.0" }));
    await writeFile(join(destination, "src", "cli.mjs"), 'console.log(JSON.stringify({healthy:true,version:"0.6.0"}));');
  };
  try {
    assert.deepEqual(await checkForUpdate({ baseUrl: "https://workforcio.example", currentVersion: "0.5.0", paths, fetcher, extractor }), { updated: true, version: "0.6.0" });
    assert.equal(await readFile(join(paths.previousDir, "old.txt"), "utf8"), "old");
    assert.equal(JSON.parse(await readFile(join(paths.installDir, "package.json"), "utf8")).version, "0.6.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rolls back an update after repeated unhealthy starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "workforcio-rollback-"));
  const paths = { installDir: join(root, "current"), previousDir: join(root, "previous"), failedDir: join(root, "failed"), stateFile: join(root, "state.json"), parent: root };
  await mkdir(paths.installDir);
  await mkdir(paths.previousDir);
  await writeFile(join(paths.installDir, "version"), "bad");
  await writeFile(join(paths.previousDir, "version"), "good");
  await writeFile(paths.stateFile, JSON.stringify({ attempts: 2 }));
  try {
    await assert.rejects(prepareStartupRecovery(paths), RestartForUpdate);
    assert.equal(await readFile(join(paths.installDir, "version"), "utf8"), "good");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
