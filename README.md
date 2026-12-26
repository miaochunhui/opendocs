# OpenDocs（开放文档）

> 反锁定、本地优先的文档与同步工具。本地打开的文件自动同步到 3FS 上的云端个人文件夹，支持编辑 doc/docx，多客户端登录，开放格式与无损导出。

对标 **Obsidian** 的本地优先与数据自由、**飞书 / 钉钉** 的多端同步与账号体系、**WPS / Office** 的 doc/docx 文档能力。核心承诺是**数据属于用户**：本地保留完整副本，云端只是同步、备份与中转层，格式开放，导出无损，存储可替换。

- **在线入口：<https://opendocs.ai4everyone.top/>**
- 文档站：<https://docs.ai4everyone.top/projects/opensource/software/open-docs.html>
- GitLab：<https://gitlab.miaochunhui.cn/mch/opendocs>
- GitHub：<https://github.com/miaochunhui/opendocs>

## 当前状态（2026-12-25）

**MVP 已实现、验证并完成内网部署**；证据见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

- 服务端（Python 3 stdlib + SQLite）：`opendocs/app.py`，多用户账号/口令+TOTP/设备管理、CSRF/限速/审计、个人文件夹文件与版本/回收站/导出、块级同步、Office 2019 Word 桥接。
- 存储层：`opendocs/storage.py`（3FS 挂载校验 fail-closed、内容寻址块、原子写、路径隔离）+ `opendocs/store.py`（文件/版本/冲突副本/同步事件）。
- Web 客户端：`opendocs/web/`（零依赖：登录、文件浏览器、上传/下载/版本/回收站/导出、设备管理、docx 编辑入口；**笔记 / 关系图谱视图**：Markdown 安全渲染、`[[wikilink]]` 跳转与未解析链接创建、反向链接/出链/标签面板、Obsidian 风格关系图谱（未解析幽灵节点/箭头/附件与孤立节点开关/搜索/局部 1-hop/缩放淡出标签/节点点击跳转））。
- 笔记索引：`opendocs/notes.py` + `GET /api/v1/notes/index`（`.md/.markdown` 解析：wikilink、别名、标题/块锚点、嵌入/附件、普通 Markdown 本地链接、frontmatter aliases/tags、未解析链接、backlinks、graph nodes/edges；按 manifest 指纹缓存失效）。
- **已合入用户提供的 Obsidian 库**：1201 篇 Markdown + 11 个附件（6 png + 5 base），保留子目录；索引 1124 条解析边 / 1120 条反向链接 / 320 条未解析链接；图谱按 Obsidian 口径展示未解析幽灵节点、附件/孤立节点/箭头开关、搜索（含 `tag:`/`path:`）、局部 1-hop、点击节点跳转。
- 桌面同步 CLI：`client/opendocs_sync.py`（登录、sync、watch、add、export、冲突副本、离线队列/游标、0600 状态）。
- 全平台壳：`platforms/desktop/`（Electron，默认连接公网 `https://opendocs.ai4everyone.top`，可用 `--server`/`OPENDOCS_SERVER` 覆盖；复用 Obsidian 全平台复刻壳与 vault-fs 安全原语）+ `platforms/android/`（Capacitor，复用其工程与构建链）。Windows x64 已产出 **NSIS 安装包**（`OpenDocs Setup 0.1.0.exe`，130,919,025 B，sha256 `05e5fefc…`）与 zip（164,408,304 B，sha256 `70304e4f…`），内置 CPython 3.12.10 embed 运行时；2026-12-25 在 6005 测试机桌面安装并实测 PASS（桌面快捷方式启动→登录管理员账号→Obsidian 库 1201 笔记/图谱→新建并编辑 docx 保存版本 2→本地↔云双向同步；证据 `<evidence-dir>/windows-test/`）。
- 生产部署（<server-host>）：`systemd` `opendocs.service` 监听内网 `<server-host>:18110`；用户数据落 **3FS** `<storage-root>`（`fuse.hf3fs`，挂载异常 fail-closed）。
- 公网入口：**<https://opendocs.ai4everyone.top/>**（DNS A `<public-edge-ip>` → 边缘 Caddy `:18445` SNI → 后端 `<server-host>:18110`；Let's Encrypt 证书 `opendocs.ai4everyone.top`；`--trust-forwarded-proto` 使 HTTPS 请求下发 Secure Cookie，内网 HTTP 直连仍可登录）。
- 文档站：OpenDocs 页面 v10、开源软件索引 v14；remote-login 页 v31 登记 6005 Windows 测试用户安装 OpenDocs Windows 与实测（先前的测试账号记录保留于更早版本；证据 `<evidence-dir>/windows-test/`、`<evidence-dir>/windows-test-legacy/`）。验证证据见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 首批功能

1. **本地打开的文件自动同步到 3FS 云端个人文件夹**
   - 同步目录监听/轮询；`add` 入口把本地打开或指定的文件纳入同步根并上传。
   - 忽略 `~$*`、`*.tmp`、`*.swp`、隐藏文件/目录；稳定窗口后再上传；内容分块（gear CDC）+ SHA-256 去重、断点幂等、重命名/移动复用逻辑文件。
   - 冲突不静默覆盖：服务端生成冲突副本，客户端保留本地修改并拉取远端版本，版本历史可回滚。
2. **支持编辑 doc、docx**
   - 复用 `mch/web` 的 **Office 2019 网页版 Word 模块**（`opendocs/vendor/office2019/`）：基础 DOCX 导入导出、文档 CRUD、编辑保存生成个人文件夹新版本。
   - `.doc` 先由 LibreOffice headless 转 `.docx`（原 `.doc` 保留），再进入 Word 模块。
   - 只读预览/导出 docx；复杂对象不保证无损往返，高保真场景保留“本地 Word/WPS 编辑 + 同步”回退。
3. **多客户端登录与同步**
   - 桌面、移动、Web、CLI 同一账号；设备列表、远程登出；口令 + TOTP（RFC 6238，重放保护）、HMAC/HttpOnly Cookie 或 Bearer token、CSRF、失败限速。
   - 个人文件夹 ACL 隔离多用户；每设备独立登录会话。
4. **数据自由与可迁移**
   - 完整导出 zip：`files/<path>` 当前内容 + `history/<path>/<version_id>` 版本 + `manifest.json`，不依赖 OpenDocs 可读。
   - 开放格式块存储（内容寻址 SHA-256）；云端存储适配层可替换（首批 3FS）。
   - 账号与存储解耦，服务端与客户端代码开源，可自托管。
5. **Obsidian 式笔记 / Wikilink / 关系图谱**
   - 个人文件夹里的 `.md/.markdown` 直接是笔记；支持 `[[目标|别名]]`、`[[目标#标题]]`、`[[目标#^块]]`、`![[嵌入]]`、相对/根路径与省略 `.md` 扩展、别名匹配、普通 Markdown 本地链接。
   - 点击 wikilink/本地链接跳转目标笔记；未解析链接可确认后创建并打开；`[[附件]]` / 图片嵌入与点击下载。
   - 反向链接、出链、未解析链接、标签面板；关系图谱 Canvas（Obsidian 风格）：节点=笔记/被引用附件/未解析幽灵节点，边=链接；支持拖拽、滚轮缩放、平移、搜索（标题/路径/标签/`tag:`/`path:`）、附件/未解析/孤立节点/箭头开关、局部 1-hop、点击节点跳转笔记或创建未解析目标、缩放感知标签淡出、大数据集空间网格力导向布局与统计/未解析列表；已导入用户提供的 Obsidian 库（1201 篇笔记 / 11 附件，1124 解析边 / 1120 反链 / 320 未解析）。
   - 笔记编辑保存复用文件版本 API（`base_version_id` 冲突保护，保存即生成版本并刷新链接/图谱索引）。
   - 左侧笔记列表支持 Obsidian 风格多种排序：文件名 (A-Z / Z-A)、编辑时间 (从新到旧 / 从旧到新，默认)、创建时间 (从新到旧 / 从旧到新)；排序菜单带当前项勾选，选择持久化到 `opendocs_notes_sort` Cookie；`/api/v1/notes/index` 返回 `created_at` 与 `updated_at`（导入的 Obsidian 库已用归档修改时间回填 `updated_at`）。

## 快速开始（本地开发）

```bash
cd /path/to/opendocs
python3 -m opendocs.admin --db ./opendocs-data/state/opendocs.sqlite3 \
  create-user --username alice --password-stdin <<<'change-me-now'
python3 -m opendocs.app \
  --data-root ./opendocs-data/state \
  --storage-root ./opendocs-data/storage \
  --host 127.0.0.1 --port 18100
# 浏览器打开 http://127.0.0.1:18100/
```

同步客户端：

```bash
python3 client/opendocs_sync.py --server http://127.0.0.1:18100 \
  login --username alice --device laptop
python3 client/opendocs_sync.py sync --root ~/OpenDocs
python3 client/opendocs_sync.py watch --root ~/OpenDocs      # 或 add 单个文件
python3 client/opendocs_sync.py export --out ~/opendocs-export.zip
```

`.doc/.docx` 编辑需要 LibreOffice（`soffice` 在 PATH 或 `--soffice` / `OPEN_DOCS_SOFFICE`）。本机无 `soffice` 时其它功能正常，文档编辑接口返回 `503 conversion_unavailable`；<server-host> 已安装 `/usr/bin/soffice`。

## 生产部署（<server-host> + 3FS）

```bash
# 在 <server-host> 以 root 运行（或把仓库 rsync 到本机后 sudo 执行）
# 先按部署环境设置 OPENDOCS_HOST / OPENDOCS_STORAGE_ROOT / OPENDOCS_MOUNT_ROOT 等（见 deploy/opendocs.env.example）
sudo -E python3 deploy/install.py --apply
sudo python3 deploy/bootstrap_admin.py --apply   # 随机口令仅写 <state-dir>/admin-password (0600 root)
sudo python3 deploy/smoke_prod.py                # 真实 3FS 落盘 + 上传/下载/Range/导出 + docx 编辑/版本
```

- 服务单元：`deploy/opendocs.service`（`ProtectSystem=strict`、`ReadWritePaths=/var/lib/opendocs <storage-root>`，`--require-mount --expect-fstype fuse.hf3fs --expect-source hf3fs.research3fs`）。
- 数据根：`<storage-root>`；状态库 `<state-dir>/opendocs.sqlite3`。
- 部署检查：`sudo python3 deploy/install.py --check`。
- 公网入口：**<https://opendocs.ai4everyone.top/>**（已上线；证书有效期至 2027-03-25，acme.sh 自动续期 + 部署钩子）。公网边缘与后端地址请按部署环境配置。
- 域名发布工具：`python3 deploy/publish_domain.py --status`；分步执行 `--dns --apply` → `--cert --apply` → `--edge --apply`；回滚边缘块 `--revert --i-approve`（保留 DNS/证书）。内网直连 `http://<server-host>:18110` 仍可用（非 Secure Cookie）；HTTPS 经边缘下发 Secure Cookie。
- Windows 包：`cd platforms/desktop && npm run dist:win`（产出 NSIS 安装包 + zip；构建缓存与 `vendor/python` 不进 Git；跨平台构建可用 `ELECTRON_MIRROR`/`ELECTRON_BUILDER_BINARIES_MIRROR` 镜像）；产物已在 6005 Windows 测试用户安装实测。

## 复用现有模块

| 现成模块 | 来源 | 复用内容 |
| --- | --- | --- |
| Office 2019 网页版 | `mch/web` `oss-alternatives/apps/office2019/` | Word 模块、零构建前端、DOCX 基础导入导出、文档 CRUD → `opendocs/vendor/office2019/` + `office_bridge.py` |
| 云盘 file-drive | `mch/web` `ops/file-drive/` | 3FS 挂载校验、原子上传、Range/zip、回收站、口令+TOTP 会话/CSRF/限速/审计、路径 jail 等模式 → `storage.py`/`store.py`/`auth.py`/`app.py` |
| 飞书网页复刻 | `mch/web` `oss-alternatives/apps/feishu/` | 本地账号形态、工作区视图与文档冲突提示思路（后续协作界面复用）；OpenDocs 侧重建多用户身份/权限与 3FS 存储 |
| Obsidian 全平台复刻 | `mch/obsidian`（页面：docs.ai4everyone.top/projects/opensource/obsidian.html） | Electron 桌面壳、preload/contextBridge、`vault-fs` 安全原语、Capacitor Android 壳与同步构建脚本、node:test 与 MIT 归属 → `platforms/` |
| feishu-clone / wechat-clone | v8 参考页 | 仅作交互与本机只读同步展示参考，不作代码依赖 |

详见 [docs/module-reuse.md](docs/module-reuse.md)。

## 目录

```
opendocs/            服务端包（app/auth/storage/store/office_bridge/common + vendor/office2019 + web/ + tests/）
client/              桌面同步 CLI（opendocs_sync.py + tests/）
platforms/desktop/   Electron 桌面壳（复用 Obsidian 全平台复刻壳）
platforms/android/   Capacitor Android 壳（复用 Obsidian 全平台复刻工程与构建链）
deploy/              生产部署脚本与 systemd 模板
docs/                需求、架构、模块复用、实现规范、验证记录
```

## 文档

- [docs/requirements.md](docs/requirements.md)：功能需求与验收口径
- [docs/architecture.md](docs/architecture.md)：架构、3FS 数据布局、同步/编辑/登录/安全
- [docs/module-reuse.md](docs/module-reuse.md)：现有模块能力、缺口与接入
- [docs/implementation-spec.md](docs/implementation-spec.md)：模块/API 契约
- [docs/notes-graph-contract.md](docs/notes-graph-contract.md)：笔记解析、`/api/v1/notes/index` 与笔记/图谱 UI 契约
- [docs/VERIFICATION.md](docs/VERIFICATION.md)：实际验证命令、判定行与未完成边界

## 边界

- 首批不做完整 IM/审批/日历等组织协同套件、不做自研 docx 排版引擎、不做全盘任意文件监听。
- 端到端加密、移动端后台同步、企业 SSO/字段级权限、实时 CRDT 协作不在本批范围。
- Windows NSIS 安装包与 zip 已产出但未做 Authenticode 签名（SmartScreen/UAC 显示未知发布者）；Android 未产出 APK / 未真机验证；Linux/macOS OpenDocs 品牌包未产出。
- 独立项目，与 Obsidian、飞书/钉钉、WPS/Microsoft Office 均无关联、无授权；相关名称仅作事实性描述。复用的 `mch/obsidian` 代码为 MIT 许可，归属说明见 `platforms/` 与 `docs/module-reuse.md`。
