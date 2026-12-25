#!/usr/bin/env node
// Download the official CPython embeddable Windows x64 runtime for packaging.
// Cached outside the repo; output directory is gitignored (vendor/python).
import { existsSync, mkdirSync, rmSync, cpSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const version = process.env.OPENDOCS_PYTHON_VERSION || "3.12.10";
const url = process.env.OPENDOCS_PYTHON_EMBED_URL
  || `https://www.python.org/ftp/python/${version}/python-${version}-embed-amd64.zip`;
const cacheDir = process.env.OPENDOCS_WIN_RUNTIME_CACHE || join(tmpdir(), "opendocs-win-runtime-cache");
const zipPath = join(cacheDir, `python-${version}-embed-amd64.zip`);
const extractDir = join(cacheDir, `python-${version}-embed-amd64`);
const outDir = join(projectDir, "vendor", "python");

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status}`);
}

mkdirSync(cacheDir, { recursive: true });
if (!existsSync(zipPath) || statSync(zipPath).size < 1_000_000) {
  console.log(`[prepare-win-runtime] downloading ${url}`);
  run("curl", ["-fL", "--retry", "2", "--connect-timeout", "20", "-o", zipPath, url]);
}
if (!existsSync(join(extractDir, "python.exe"))) {
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  run("unzip", ["-q", "-o", zipPath, "-d", extractDir]);
}
if (!existsSync(join(extractDir, "python.exe"))) {
  throw new Error("embeddable python extraction failed: missing python.exe");
}
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
cpSync(extractDir, outDir, { recursive: true });
writeFileSync(join(outDir, ".gitkeep"), "");
const size = statSync(join(outDir, "python.exe")).size;
console.log(`[prepare-win-runtime] READY version=${version} out=${outDir} python.exe=${size}B`);
