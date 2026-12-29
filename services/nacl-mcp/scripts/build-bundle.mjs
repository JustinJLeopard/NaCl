#!/usr/bin/env node

import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(serviceRoot, "../..");
const outputRoot = path.join(serviceRoot, "dist");
const bundleName = "nacl-public-mcp-bundle";
const graphBoundary = ["authorization.mjs", "errors.mjs", "identity.mjs", "server-operation-authorization.mjs"];

function unix(value) { return value.split(path.sep).join("/"); }
function digest(value) { return createHash("sha256").update(value).digest("hex"); }

async function filesUnder(root) {
  const files = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (entry.isFile()) files.push(filename);
      else throw new Error(`Unsupported bundle source: ${filename}`);
    }
  }
  await visit(root);
  return files;
}

async function writeBundleFile(root, relative, content) {
  const target = path.join(root, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
  await writeFile(target, content, { mode: 0o644 });
  await chmod(target, 0o644);
}

async function buildBundle() {
  const files = new Map();
  const add = async (source, relative) => {
    files.set(relative, await readFile(source));
  };
  for (const name of ["package.json", "package-lock.json", "README.md", "Containerfile"]) {
    await add(path.join(serviceRoot, name), `services/nacl-mcp/${name}`);
  }
  for (const directory of ["src", "scripts", "test"]) {
    const sourceRoot = path.join(serviceRoot, directory);
    for (const source of await filesUnder(sourceRoot)) {
      await add(source, `services/nacl-mcp/${directory}/${unix(path.relative(sourceRoot, source))}`);
    }
  }
  for (const name of graphBoundary) {
    await add(
      path.join(repoRoot, "codex-plugin-src/package/runtime/graph-gateway", name),
      `codex-plugin-src/package/runtime/graph-gateway/${name}`,
    );
  }
  // The bundled topology test imports this fixture before checking its Docker opt-in.
  const topologyFixture = "tests/codex-plugin/scripts/neo4j-image-fixture.mjs";
  await add(path.join(repoRoot, topologyFixture), topologyFixture);
  await add(path.join(repoRoot, "LICENSE"), "LICENSE");
  const records = [...files].map(([name, content]) => ({ path: name, sha256: digest(content) }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const packageJson = JSON.parse(files.get("services/nacl-mcp/package.json").toString("utf8"));
  const lockfile = JSON.parse(files.get("services/nacl-mcp/package-lock.json").toString("utf8"));
  const node = packageJson.engines?.node;
  const mcpSdk = lockfile.packages?.["node_modules/@modelcontextprotocol/sdk"]?.version;
  if (!node || !mcpSdk) throw new Error("Public MCP bundle requires a Node engine range and a locked MCP SDK version.");
  const manifest = {
    schemaVersion: 1,
    package: "@nacl/public-mcp",
    runtime: { node, mcpSdk, protocol: "2025-11-25" },
    entrypoint: "services/nacl-mcp/src/entrypoint.mjs",
    sourceFiles: records,
    sourceDigest: digest(records.map((record) => `${record.path}\0${record.sha256}`).join("\n")),
  };
  files.set("bundle-manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  const archive = archiveTree(files);
  return { files, archive, sourceDigest: manifest.sourceDigest, archiveSha256: digest(archive) };
}

function octal(value, width) {
  const encoded = value.toString(8).padStart(width - 1, "0");
  if (encoded.length >= width) throw new Error("tar field overflow");
  return `${encoded}\0`;
}

function tarHeader(name, size) {
  const header = Buffer.alloc(512);
  let basename = name;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const index = name.lastIndexOf("/");
    prefix = name.slice(0, index);
    basename = name.slice(index + 1);
  }
  if (Buffer.byteLength(basename) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`tar path is too long: ${name}`);
  header.write(basename, 0, 100, "utf8");
  header.write(octal(0o644, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("root", 265, 32, "ascii");
  header.write("root", 297, 32, "ascii");
  header.write(prefix, 345, 155, "utf8");
  const checksum = [...header].reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function archivePathOrder(left, right) {
  // Preserve the original depth-first traversal of sorted directory entries.
  const a = left.split("/");
  const b = right.split("/");
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = a[index].localeCompare(b[index]);
    if (order) return order;
  }
  return a.length - b.length;
}

function archiveTree(files) {
  const chunks = [];
  for (const name of [...files.keys()].sort(archivePathOrder)) {
    const content = files.get(name);
    chunks.push(tarHeader(name, content.length), content);
    const remainder = content.length % 512;
    if (remainder) chunks.push(Buffer.alloc(512 - remainder));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

async function publish(bundle) {
  const temporary = await mkdtemp(path.join(serviceRoot, ".nacl-public-mcp-build-"));
  const staged = path.join(temporary, "next");
  const previous = path.join(temporary, "previous");
  let keepPrevious = false;
  try {
    await mkdir(staged, { mode: 0o700 });
    for (const [name, content] of bundle.files) {
      await writeBundleFile(staged, `${bundleName}/${name}`, content);
    }
    await writeBundleFile(staged, `${bundleName}.tar`, bundle.archive);

    let hadPrevious = true;
    try {
      await rename(outputRoot, previous);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      hadPrevious = false;
    }
    try {
      await rename(staged, outputRoot);
    } catch (error) {
      if (hadPrevious) {
        try {
          await rename(previous, outputRoot);
        } catch (restoreError) {
          keepPrevious = true;
          throw new AggregateError([error, restoreError], `Could not publish or restore dist. Previous bundle kept at ${previous}`);
        }
      }
      throw error;
    }
  } finally {
    if (!keepPrevious) {
      try {
        await rm(temporary, { recursive: true, force: true });
      } catch (error) {
        // Cleanup must not obscure whether dist was published or restored.
        console.warn(`Could not clean bundle staging at ${temporary}: ${error.message}`);
      }
    }
  }
}

const check = process.argv.slice(2).includes("--check");
if (process.argv.slice(2).some((value) => value !== "--check")) throw new Error("Only --check is supported.");
const first = await buildBundle();
const second = await buildBundle();
if (first.sourceDigest !== second.sourceDigest || first.archiveSha256 !== second.archiveSha256) {
  throw new Error("Public MCP bundle is not reproducible.");
}
if (check) {
  process.stdout.write(`Public MCP bundle is reproducible (${first.sourceDigest}, archive ${first.archiveSha256}).\n`);
} else {
  await publish(first);
  process.stdout.write(`Built services/nacl-mcp/dist/${bundleName} deterministically (${first.archiveSha256}).\n`);
}
