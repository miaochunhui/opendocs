# OpenDocs Desktop（Electron 全平台壳）

本目录是 OpenDocs 的 Electron 桌面壳。界面由 OpenDocs 服务端（`opendocs/app.py`）提供，桌面壳负责：

- 加载 `OPENDOCS_SERVER`（默认公网 `https://opendocs.ai4everyone.top`；本地开发用 `--server http://127.0.0.1:18100` 或 `OPENDOCS_SERVER` 覆盖）；
- 菜单选择本地同步文件夹，并通过 `client/opendocs_sync.py` 触发 `sync` / `watch`；
- 保留安全的 `vault-fs.mjs` 文件抽象与本地静态资源服务（供离线检查/兜底，不代理 API）。

> 归属说明：本目录的 Electron 壳结构、`main.cjs` 静态服务器与 `vault-fs.mjs`
> 源自同组织的 Obsidian Web 项目（MIT License，Copyright (c) 2026 ai4everyone），
> 已按 OpenDocs 的产品名、服务入口与同步流程改造；原 MIT 许可与版权声明保留在 `LICENSE`。

## 结构

```text
platforms/desktop/
  package.json      electron 45.8.2 / electron-builder 26.18.0；productName=OpenDocs，appId=top.ai4everyone.opendocs
  main.cjs          静态服务器 + Electron 窗口 + IPC + 同步文件夹选择 + sync/watch 子进程 + 菜单
  preload.cjs       contextBridge 暴露 window.opendocsDesktop（信息/同步控制/fs.*）
  vault-fs.mjs      导出 createVaultFs(rootDir)：路径校验、符号链接拒绝、原子写、list 等
  build/icon.png    应用图标
  tests/            node:test：vault-fs 安全与语义、静态服务、服务器/同步命令配置
  LICENSE           MIT 许可与 Obsidian 归属说明
```

## 运行前置

1. 启动 OpenDocs 服务端（默认本机 `127.0.0.1:18100`），并在服务端创建账号：
   ```bash
   cd /path/to/opendocs
   python3 -m opendocs.app \
     --data-root ./opendocs-data/state \
     --storage-root ./opendocs-data/storage \
     --host 127.0.0.1 --port 18100
   ```
2. 首次使用前用 CLI 登录一次同步账号（凭据由 CLI 保存在 `~/.config/opendocs`，权限 0600）：
   ```bash
   python3 client/opendocs_sync.py --server http://127.0.0.1:18100 \
     login --username alice --device laptop
   ```
3. 安装 Electron（仅运行/打包需要；`npm test` 纯 Node 即可）：
   ```bash
   cd platforms/desktop
   npm install
   ```

## 启动

```bash
cd platforms/desktop
npm start                                              # 默认加载 https://opendocs.ai4everyone.top
OPENDOCS_SERVER=http://127.0.0.1:18100 npm start       # 本地开发服务端
OPENDOCS_SERVER=http://<server-host>:18110 npm start    # 指定服务端
npm start -- --server http://127.0.0.1:18110          # CLI 覆盖服务端
npm start -- --sync-root /path/to/sync                 # 指定同步文件夹
OPENDOCS_SYNC_ROOT=/path/to/sync npm start
```

- `BrowserWindow`：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；
  仅允许同源导航，同源弹窗（Office 编辑器）保留安全配置，外链交给系统浏览器。
- 菜单「文件 → 选择同步文件夹…」或 `window.opendocsDesktop.chooseSyncFolder()` 选择同步目录，
  默认 `~/Documents/OpenDocs`；首次启动自动创建。
- 菜单「文件 → 立即同步」（`Ctrl+S`）先由主进程从界面登录 cookie 自动准备同步会话
  （`<userData>/sync/config.json`，0600；不再需要单独 CLI 登录），再执行
  `client/opendocs_sync.py --server <server> sync --root <syncRoot>`；
  「开始/停止监听同步文件夹」以 `watch --root <syncRoot> --interval 2` 持续同步。
- Windows 打包内置 CPython 3.12.10 embed 运行时（`platforms/desktop/vendor/python/`，由
  `npm run prepare:win` 准备，不进 Git），打包后主进程优先使用它；Linux/macOS 使用 `python3`。
- 可选环境变量：`OPENDOCS_PYTHON`（覆盖 Python 可执行文件）、`OPENDOCS_STATE_DIR`（透传 `--state-dir`）、
  `OPENDOCS_WATCH_INTERVAL`（watch 间隔秒，默认 2）。
- 2026-12-25 在 Windows 6005 Windows 测试用户实测 PASS：登录、新建并编辑 docx 保存（2 版本）、
  `Ctrl+S` 本地↔云双向同步（`win-local.txt` 上传 / `from-cloud.txt` 拉取）。
- 主进程同时在 `127.0.0.1:<随机端口>` 启动静态服务，服务 `opendocs/web/`；该服务不处理 `/api/*`
  （API 由打开的 `OPENDOCS_SERVER` 提供），仅用于本地静态资源检查/诊断，`getInfo().staticUrl` 可见。

## 测试

```bash
cd platforms/desktop
npm test                 # 等价于 node --test tests/
node --check main.cjs && node --check preload.cjs && node --check vault-fs.mjs
```

覆盖：路径校验（绝对路径、`.`/`..`、空段、隐藏段、控制字符、非法字符、结尾点/空格、超长段、保留设备名）、
符号链接（目标/中间段/rename/不逃逸根目录）、原子写无临时文件残留、list 过滤隐藏与符号链接、
base64/UTF-8 校验、mkdir/rename/remove/rmdir 语义；静态服务器首页/MIME/HEAD/404/目录/隐藏文件/越界/`/api/*` 回 404；
`OPENDOCS_SERVER` 默认值与解析、同步参数构造、脚本路径与打包路径解析。

## 打包

```bash
npm run dist:linux   # Linux：AppImage + dir
npm run dist:win     # Windows x64：NSIS 安装包 + zip（跨平台构建时如 GitHub 慢可加镜像）
npm run dist:mac     # macOS：dmg + zip
```

- Linux 上交叉构建 Windows 可用镜像（不要传 Linux 的 `--config.electronDist`）：
  ```bash
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
  ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
  npm run dist:win
  ```
- `npm run prepare:win` 会复用已存在的 `vendor/python`（`--force` 或 `OPENDOCS_FORCE_PREPARE_WIN=1` 强制重下）；
  可用 `OPENDOCS_PYTHON_EMBED_URL` 指向可达的 embeddable 运行时镜像。

- `build.files` 包含 `main.cjs` / `preload.cjs` / `vault-fs.mjs` / `package.json`；
  `build.extraResources` 复制 `opendocs/web` → `resources/web`，`client/opendocs_sync.py` → `resources/client/`，
  以及 `opendocs/__init__.py`、`opendocs/common.py` → `resources/opendocs/`，供打包后加载与调用同步 CLI。
- 构建产物输出到 `<local-build-dir>`（`OpenDocs Setup 0.1.0.exe` 与
  `OpenDocs-0.1.0-win.zip`），不进 Git；发布/验收时复制到证据目录并记录大小与 SHA-256。
- 2026-12-25 在 Windows 6005 Windows 测试用户安装 NSIS 安装包并实测 PASS（详见仓内 `docs/VERIFICATION.md`）。
