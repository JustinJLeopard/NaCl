import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const serviceRoot = path.join(repoRoot, "services", "nacl-mcp");

async function filesUnder(root) {
  const files = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (entry.isFile()) files.push(path.relative(root, filename).split(path.sep).join("/"));
      else assert.fail(`unsupported archive entry: ${filename}`);
    }
  }
  await visit(root);
  return files;
}

function invoke(command, args, cwd, overrides = {}) {
  // The extracted package's test runner must start as a standalone runner.
  const env = { ...process.env, ...overrides };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 120_000 });
}

function run(command, args, cwd, overrides) {
  const result = invoke(command, args, cwd, overrides);
  assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result;
}

test("deterministic public MCP archive is exact, self-testing, and checkout-independent", async (t) => {
  run("npm", ["run", "build"], serviceRoot);
  const archive = path.join(serviceRoot, "dist", "nacl-public-mcp-bundle.tar");
  const temporary = await mkdtemp(path.join(os.tmpdir(), "nacl-public-mcp-archive-"));
  try {
    run("tar", ["-xf", archive, "-C", temporary], repoRoot);
    const actual = await filesUnder(temporary);
    const manifest = JSON.parse(await readFile(path.join(temporary, "bundle-manifest.json"), "utf8"));
    const order = (left, right) => left.localeCompare(right);
    assert.deepEqual(actual, [...manifest.sourceFiles.map((record) => record.path), "bundle-manifest.json"].sort(order));
    const listed = run("tar", ["-tf", archive], repoRoot).stdout.trim().split(/\r?\n/).sort(order);
    assert.deepEqual(listed, actual);
    assert.ok(actual.includes("services/nacl-mcp/scripts/build-bundle.mjs"));
    assert.ok(actual.includes("services/nacl-mcp/test/transport-contract.test.mjs"));

    const extractedService = path.join(temporary, "services", "nacl-mcp");
    const packageJson = JSON.parse(await readFile(path.join(extractedService, "package.json"), "utf8"));
    const lockfile = JSON.parse(await readFile(path.join(extractedService, "package-lock.json"), "utf8"));
    assert.equal(manifest.runtime.node, packageJson.engines.node);
    assert.equal(manifest.runtime.mcpSdk, lockfile.packages["node_modules/@modelcontextprotocol/sdk"].version);
    run("npm", ["ci", "--ignore-scripts"], extractedService);
    run("npm", ["test"], extractedService);
    run("npm", ["run", "check"], extractedService);
    run(process.execPath, ["--input-type=module", "-e", "const s=await import('./src/service.mjs'); const e=await import('./src/entrypoint.mjs'); if(typeof s.createNaclMcpService!=='function'||typeof e.loadDeployment!=='function'||typeof e.main!=='function') process.exit(1)"], extractedService);

    const dist = path.join(extractedService, "dist");
    const previous = path.join(dist, "previous.txt");
    const builder = "./scripts/build-bundle.mjs";
    await mkdir(dist);
    await writeFile(previous, "previous bundle\n");

    await t.test("check needs no writable temporary directory", async () => {
      const before = await readdir(extractedService);
      run(process.execPath, [builder, "--check"], extractedService, { TMPDIR: path.join(dist, "absent") });
      assert.equal(await readFile(previous, "utf8"), "previous bundle\n");
      assert.deepEqual(await readdir(dist), ["previous.txt"]);
      assert.deepEqual(await readdir(extractedService), before);
    });

    await t.test("failed publication restores the previous dist", async () => {
      const before = await readdir(extractedService);
      const preload = `data:text/javascript,${encodeURIComponent(`
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        import { basename } from "node:path";
        const rename = fs.rename;
        let failed = false;
        fs.rename = async (source, target) => {
          if (!failed && basename(target) === "dist") {
            failed = true;
            throw new Error("injected publication failure");
          }
          return rename(source, target);
        };
        syncBuiltinESMExports();
      `)}`;
      const result = invoke(process.execPath, ["--import", preload, builder], extractedService, { TMPDIR: temporary });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /injected publication failure/);
      assert.equal(await readFile(previous, "utf8"), "previous bundle\n");
      assert.deepEqual(await readdir(extractedService), before);
    });

    await t.test("publishes when TMPDIR and dist are on different filesystems", async (crossDevice) => {
      const alternate = await stat("/dev/shm").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!alternate || alternate.dev === (await stat(extractedService)).dev) {
        crossDevice.skip("no separate temporary filesystem");
        return;
      }
      const otherTmp = await mkdtemp("/dev/shm/nacl-bundle-test-").catch((error) => {
        if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
        crossDevice.skip(`alternate temporary filesystem is unwritable (${error.code})`);
      });
      if (!otherTmp) return;
      try {
        run(process.execPath, [builder], extractedService, { TMPDIR: otherTmp });
        assert.deepEqual(await readdir(dist), ["nacl-public-mcp-bundle", "nacl-public-mcp-bundle.tar"]);
        assert.deepEqual(await readFile(path.join(dist, "nacl-public-mcp-bundle.tar")), await readFile(archive));
      } finally {
        await rm(otherTmp, { recursive: true, force: true });
      }
    });

    await t.test("cleanup failure reports the retained backup after publishing", async (cleanup) => {
      if (process.platform === "win32" || process.getuid() === 0) {
        cleanup.skip("requires an unprivileged POSIX user");
        return;
      }
      const locked = path.join(dist, "locked");
      await mkdir(locked);
      await writeFile(path.join(locked, "file"), "previous bundle\n");
      await chmod(locked, 0o555);
      try {
        const result = run(process.execPath, [builder], extractedService, { TMPDIR: temporary });
        const [retained] = (await readdir(extractedService)).filter((name) => name.startsWith(".nacl-public-mcp-build-"));
        assert.ok(retained, result.stderr);
        const staged = path.join(extractedService, retained);
        assert.ok(result.stderr.includes(staged), result.stderr);
        assert.deepEqual(await readFile(path.join(dist, "nacl-public-mcp-bundle.tar")), await readFile(archive));
        assert.equal(await readFile(path.join(staged, "previous", "locked", "file"), "utf8"), "previous bundle\n");
      } finally {
        const paths = [locked];
        for (const name of await readdir(extractedService)) {
          if (name.startsWith(".nacl-public-mcp-build-")) paths.push(path.join(extractedService, name, "previous", "locked"));
        }
        for (const filename of paths) {
          await chmod(filename, 0o755).catch((error) => {
            if (error.code !== "ENOENT") throw error;
          });
        }
      }
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
