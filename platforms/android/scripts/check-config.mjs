#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(projectDir, "../..");
const require = createRequire(import.meta.url);

const base = JSON.parse(readFileSync(resolve(projectDir, "capacitor.config.json"), "utf8"));
assert.equal(base.appId, "top.ai4everyone.opendocs");
assert.equal(base.appName, "OpenDocs");
assert.equal(base.webDir, "www");
assert.equal(base.server.androidScheme, "https");

const pkg = JSON.parse(readFileSync(resolve(projectDir, "package.json"), "utf8"));
for (const dep of ["@capacitor/core", "@capacitor/android", "@capacitor/cli"]) {
  const ver = (pkg.dependencies || {})[dep] || (pkg.devDependencies || {})[dep];
  assert.equal(ver, "9.2.1", `${dep} must be 9.2.1`);
}

const webSrc = resolve(repoRoot, "opendocs", "web");
for (const f of ["index.html", "app.js", "style.css"]) {
  assert.equal(existsSync(resolve(webSrc, f)), true, `missing opendocs/web/${f}`);
}

const saved = process.env.OPENDOCS_SERVER;
delete process.env.OPENDOCS_SERVER;
delete require.cache[require.resolve(resolve(projectDir, "capacitor.config.js"))];
let localCfg = require(resolve(projectDir, "capacitor.config.js"));
assert.equal(localCfg.appId, "top.ai4everyone.opendocs");
assert.equal(localCfg.appName, "OpenDocs");
assert.equal(localCfg.server.url, undefined);
assert.equal(localCfg.server.androidScheme, "https");

process.env.OPENDOCS_SERVER = "http://<server-host>:18100";
delete require.cache[require.resolve(resolve(projectDir, "capacitor.config.js"))];
let remoteCfg = require(resolve(projectDir, "capacitor.config.js"));
assert.equal(remoteCfg.server.url, "http://<server-host>:18100/");
assert.equal(remoteCfg.server.cleartext, true);
assert.deepEqual(remoteCfg.server.allowNavigation, ["<server-host>"]);

process.env.OPENDOCS_SERVER = "https://docs.example.com/";
delete require.cache[require.resolve(resolve(projectDir, "capacitor.config.js"))];
let httpsCfg = require(resolve(projectDir, "capacitor.config.js"));
assert.equal(httpsCfg.server.url, "https://docs.example.com/");
assert.equal(httpsCfg.server.cleartext, false);
assert.deepEqual(httpsCfg.server.allowNavigation, ["docs.example.com"]);

if (saved === undefined) delete process.env.OPENDOCS_SERVER;
else process.env.OPENDOCS_SERVER = saved;

const manifestPath = resolve(projectDir, "android/app/src/main/AndroidManifest.xml");
assert.equal(existsSync(manifestPath), true, "android/ project missing; run npx cap add android");
const manifest = readFileSync(manifestPath, "utf8");
assert.match(manifest, /android\.permission\.INTERNET/);
assert.match(manifest, /usesCleartextTraffic="true"/);

const gradlePath = resolve(projectDir, "android/app/build.gradle");
const gradle = readFileSync(gradlePath, "utf8");
assert.match(gradle, /namespace\s*=\s*"top\.ai4everyone\.opendocs"/);
assert.match(gradle, /applicationId\s+"top\.ai4everyone\.opendocs"/);

const stringsPath = resolve(projectDir, "android/app/src/main/res/values/strings.xml");
const strings = readFileSync(stringsPath, "utf8");
assert.match(strings, /<string name="app_name">OpenDocs<\/string>/);
assert.match(strings, /<string name="package_name">top\.ai4everyone\.opendocs<\/string>/);

const mainActivity = resolve(projectDir, "android/app/src/main/java/top/ai4everyone/opendocs/MainActivity.java");
assert.equal(existsSync(mainActivity), true);
assert.match(readFileSync(mainActivity, "utf8"), /package top\.ai4everyone\.opendocs;/);

console.log("[check-config] PASS: appId=top.ai4everyone.opendocs appName=OpenDocs local+remote config, manifest INTERNET/cleartext, android project");
