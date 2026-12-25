#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(projectDir, "../..");
const webSrc = resolve(repoRoot, "opendocs", "web");
const wwwDest = resolve(projectDir, "www");

const args = process.argv.slice(2);
let serverOverride = "";
let skipCapSync = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--server" && typeof args[i + 1] === "string") {
    serverOverride = args[i + 1].trim();
    i += 1;
  } else if (arg.startsWith("--server=")) {
    serverOverride = arg.slice("--server=".length).trim();
  } else if (arg === "--no-sync") {
    skipCapSync = true;
  } else {
    console.error(`[sync-web] unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (serverOverride) process.env.OPENDOCS_SERVER = serverOverride;

const remoteServer = (process.env.OPENDOCS_SERVER || "").trim();
if (remoteServer) {
  let parsed;
  try {
    parsed = new URL(remoteServer);
  } catch {
    console.error(`[sync-web] invalid OPENDOCS_SERVER: ${remoteServer}`);
    process.exit(2);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    console.error(`[sync-web] OPENDOCS_SERVER must be http/https: ${remoteServer}`);
    process.exit(2);
  }
  if (parsed.username || parsed.password) {
    console.error("[sync-web] OPENDOCS_SERVER must not contain credentials");
    process.exit(2);
  }
}

if (!existsSync(webSrc)) {
  console.error(`[sync-web] missing web source: ${webSrc}`);
  process.exit(1);
}

rmSync(wwwDest, { recursive: true, force: true });
mkdirSync(wwwDest, { recursive: true });
cpSync(webSrc, wwwDest, { recursive: true });
for (const required of ["index.html", "app.js", "style.css"]) {
  if (!existsSync(resolve(wwwDest, required))) {
    console.error(`[sync-web] copied web is missing ${required}`);
    process.exit(1);
  }
}
console.log(`[sync-web] copied ${webSrc} -> ${wwwDest}`);

const require = createRequire(import.meta.url);
const config = require(resolve(projectDir, "capacitor.config.js"));
console.log(`[sync-web] appId=${config.appId} appName=${config.appName} webDir=${config.webDir}`);
if (config.server && config.server.url) {
  console.log(
    `[sync-web] remote entry OPENDOCS_SERVER=${config.server.url} cleartext=${Boolean(config.server.cleartext)} allowNavigation=${JSON.stringify(config.server.allowNavigation || [])}`,
  );
} else {
  console.log("[sync-web] local entry (no OPENDOCS_SERVER)");
}

if (skipCapSync) {
  console.log("[sync-web] --no-sync: skipped cap sync android");
  process.exit(0);
}

const localCap = resolve(projectDir, "node_modules", ".bin", process.platform === "win32" ? "cap.cmd" : "cap");
const command = existsSync(localCap) ? localCap : "npx";
const capArgs = existsSync(localCap) ? ["sync", "android"] : ["cap", "sync", "android"];
const result = spawnSync(command, capArgs, {
  cwd: projectDir,
  env: process.env,
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.error) {
  console.error(`[sync-web] failed to run cap sync: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  console.error(`[sync-web] cap sync android exited with ${result.status}`);
  process.exit(result.status ?? 1);
}
console.log("[sync-web] cap sync android completed");
