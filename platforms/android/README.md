# OpenDocs — Capacitor Android 壳

本目录是 OpenDocs 的 Capacitor Android 工程。前端来自仓库根 `opendocs/web/`，`scripts/sync-web.mjs`
把它复制到 `platforms/android/www/`，再由 Capacitor 复制到 Android 工程资产目录。

> 归属说明：本目录的 Capacitor 配置、同步脚本与 Android 工程模板源自同组织的 Obsidian Web
> 项目（MIT License，Copyright (c) 2026 ai4everyone），已按 OpenDocs 的 appId/appName、前端目录与
> 远程入口需求改造；原 MIT 许可与版权声明保留在 `LICENSE`。

## 配置

- `capacitor.config.json`：`appId=top.ai4everyone.opendocs`、`appName=OpenDocs`、`webDir=www`、
  `server.androidScheme=https`。
- `capacitor.config.js`：在 JSON 基础上读取 `OPENDOCS_SERVER`：
  - 未设置：默认本地资产模式（`www/` 打包进 APK，`https://localhost` 加载；OpenDocs API 依赖服务端，纯本地壳无后端）。
  - 设置 `OPENDOCS_SERVER=http://<host>:18100`（或 `https://...`）：Capacitor `server.url` 直接加载远程
    OpenDocs 入口，并自动设置 `server.cleartext=true`（仅 http）与 `server.allowNavigation=[hostname]`。
  - 也支持 `npm run sync -- --server http://<server-host>:18100`（写入本次子进程的 `OPENDOCS_SERVER`）。
- 依赖版本固定为 `@capacitor/core` / `@capacitor/cli` / `@capacitor/android` **9.2.1**（见 `package.json`）。
- 不引入额外原生插件；本地存储/界面由 OpenDocs Web 与浏览器同源能力提供。
- 排除构建产物与本地依赖（见 `.gitignore`）：`node_modules/`、`www/`、`android/build/`、
  `android/app/build/`、`android/.gradle/`、`local.properties`、生成的 `assets/public/` 与
  `capacitor.config.json`/`capacitor.plugins.json`/`res/xml/config.xml`。

## 权限与 LAN cleartext 开发说明

- `AndroidManifest.xml` 声明 `<uses-permission android:name="android.permission.INTERNET" />`，用于访问
  `OPENDOCS_SERVER`（局域网开发服务端或 HTTPS 远程服务）；不申请存储/定位等权限。
- `AndroidManifest.xml` 的 `<application android:usesCleartextTraffic="true">` 仅用于局域网明文 HTTP
  开发调试（Android 9+ 默认禁止 cleartext，例如 `OPENDOCS_SERVER=http://<server-host>:18100`）。
  生产环境应使用 HTTPS（反向代理终结 TLS），并移除该属性或改用仅限定域名的
  `networkSecurityConfig`。`capacitor.config.js` 只在 `OPENDOCS_SERVER` 为 `http://` 时设置
  `server.cleartext=true`。

## 同步前端

```bash
cd platforms/android
npm install
npm run sync                                              # 默认本地资产模式
OPENDOCS_SERVER=http://<server-host>:18100 npm run sync    # 远程入口模式（写入 Capacitor server.url）
npm run sync -- --no-sync                                 # 只做 opendocs/web -> www 静态复制与配置校验
npm run check                                             # 配置/Manifest/工程静态自检（无需 node_modules）
```

`scripts/sync-web.mjs` 流程：校验 `OPENDOCS_SERVER`（若有）→ 清空 `www/` → 递归复制 `opendocs/web/`
→ 校验 `index.html`/`app.js`/`style.css` 存在 → 打印生效的 appId/appName/远程入口 →
运行本地 `node_modules/.bin/cap sync android`（或 `npx cap sync android`）。

## 构建 APK（未在本机产出 APK）

前置：JDK 21、Android SDK（minSdk 26 / compileSdk 37 / targetSdk 37）以及可用的 Gradle 依赖仓库。
本仓仅完成 `sync-web` 静态复制与 Capacitor 配置自检，未在本次交付中构建或运行 APK，
不虚报真机/模拟器结果。

```bash
cd platforms/android
npm install
npm run sync
cd android
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Release 构建需自行配置签名（不提交 keystore）：`./gradlew assembleRelease`。

## 证据与边界

- `scripts/check-config.mjs` 校验：appId/appName/webDir/androidScheme、Capacitor 9.2.1 版本、
  `opendocs/web` 源文件、默认/远程/http/https 配置分支、Manifest INTERNET 与 cleartext 标注、
  Gradle namespace/applicationId、strings 与 MainActivity 包名。
- 本地静态复制与 `cap sync android` 可用临时 `node_modules`（来自参考工程）验证，验证后删除，不提交。
