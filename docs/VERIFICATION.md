# OpenDocs 验证记录

日期：2026-12-25。只记录实际执行过的验证；未执行或未覆盖的内容在"边界"里如实列出。

## 1. 本地（<dev-host>，Python 3.14.4，无 `soffice`）

```bash
cd /path/to/opendocs
python3 -m unittest opendocs.tests.test_auth opendocs.tests.test_storage \
  opendocs.tests.test_store opendocs.tests.test_office opendocs.tests.test_notes opendocs.tests.test_api_e2e
# Ran 101 tests ... OK (skipped=3，均为需 soffice 的真实转换用例；含 test_16 forwarded-proto Secure Cookie)

python3 -m unittest discover -s client/tests
# Ran 26 tests ... OK

cd platforms/desktop && node --test tests/
# tests 19 / pass 19 / fail 0

node --check opendocs/web/app.js && node --check opendocs/web/notes.js
python3 opendocs/web/static_check.py
# OK: web static checks passed (ids=90, js_ids=83, endpoints=21, css=22523 bytes, app.js=40685 bytes, notes.js=107872 bytes)

# 真实 Chrome headless + CDP 笔记/图谱 UI 检查（临时服务 + 种子笔记；结果见 §5）
node <local-tmp>/notes_ui_check.mjs --url http://127.0.0.1:18190/ --user uicheck --password-file <local-tmp>/notes-ui-password.txt --out-dir <local-tmp>/notes-ui-evidence
# OPENDOCS_NOTES_UI verdict=PASS checks=17 failed=0

node platforms/android/scripts/check-config.mjs
# [check-config] PASS: appId=top.ai4everyone.opendocs appName=OpenDocs local+remote config, manifest INTERNET/cleartext, android project
```

覆盖：
- 认证：PBKDF2 口令、登录/登出、refresh 轮换与 cookie 续期、过期、失败限速（按用户名，不再按代理共享 IP 全局锁）、TOTP 启用/登录/重放保护、设备列表/远程吊销、改密吊销、DB 不存明文 token。
- 3FS 存储层：挂载校验 fail-closed、用户隔离、块 SHA-256 校验、幂等原子写、路径穿越/符号链接拒绝、并发写。
- 文件/版本/同步元数据：目录/文件 CRUD、分块去重、版本与回滚、冲突副本、Range、回收站恢复/清空、导出 zip、changes/manifest 增量、多用户隔离；`delete_path` 支持 `base_version_id`（不匹配 409 不删）；块缺失/损坏 500（不被客户端当陈旧 404 跳过）。
- Office 桥接：word 文档 CRUD、linked 文件按 `file_id` 跟随 move/rename、入回收站后链接失效不复活旧路径、冲突副本、`.doc` 转换、导出/导入、payload 结构校验 422；无 soffice 时真实转换用例跳过。
- API e2e：健康/配置、登录与权限、文件生命周期、Range 206/416/HEAD、版本恢复、move/delete（含 base 冲突）/trash/purge、导出 zip、block 上传 + commit、冲突 409 + 冲突副本、多用户 ACL、设备吊销、Cookie+CSRF（含 Office API 写请求 CSRF）、refresh cookie 轮换与 access 过期续期、TOTP 登录、静态资源、双设备客户端同步/冲突/导出/add/watch、linked docx move/trash。
- 客户端：chunker 确定性、忽略规则、0600 状态、401 refresh 重试、双向同步、本地/远端删除（带 base_version）、重命名识别走 `/files/move`、watch 断网容错重试、冲突保留双方内容、watch/--once、add、export。
- 笔记/图谱索引：frontmatter title/aliases/tags、wikilink（别名/标题/块/嵌入/自链接）、普通本地 Markdown 链接（含 heading 片段）、相对路径/根路径/同名/别名解析、附件与图片、代码块与行内代码忽略、未解析链接、backlinks、graph 节点/边/degree、缓存失效（新建/移动/删除后）、多用户隔离、中文/空格文件名。

## 2. <server-host>（Python 3.10.12，LibreOffice 7.3.7.2）

```bash
rsync ... ./ <server-host>:/tmp/opendocs-verify/
ssh <server-host> 'cd /tmp/opendocs-verify && python3 -m unittest \
  opendocs.tests.test_auth opendocs.tests.test_storage opendocs.tests.test_store \
  opendocs.tests.test_office opendocs.tests.test_notes opendocs.tests.test_api_e2e'
# Ran 101 tests ... OK   （含真实 soffice 的 DOCX 往返、.doc→.docx、API docx 新建/编辑保存、linked move/trash、notes API e2e）

ssh <server-host> 'cd /tmp/opendocs-verify && python3 -m unittest discover -s client/tests'
# Ran 26 tests ... OK
```

## 3. 生产部署验证（<server-host> + 真实 3FS）

- 服务：`systemd` `opendocs.service` active，监听内网 `<server-host>:18110`，`--require-mount --expect-fstype fuse.hf3fs --expect-source hf3fs.research3fs --trust-forwarded-proto`，`ProtectSystem=strict` / `ReadWritePaths=/var/lib/opendocs <storage-root>`。
- Cookie：经 Caddy HTTPS（`X-Forwarded-Proto: https`）下发 Secure Cookie（`opendocs_session/opendocs_refresh/opendocs_csrf`），内网 HTTP 直连不下发 Secure（两处均可登录）。
- 用户数据根：`<storage-root>`（真实 `fuse.hf3fs` 挂载）。
- 部署判定：`OPENDOCS_DEPLOY_APPLY verdict=PASS`，`/api/v1/health` 返回 `{"ok":true,"storage":{"ok":true,"mounted":true}}`。
- 管理员初始化：`BOOTSTRAP_ADMIN verdict=PASS`（口令仅存 root 0600 文件 `<state-dir>/admin-password`，本页与日志不记录值）。
- 生产冒烟（`deploy/smoke_prod.py`）：

```json
{"verdict":"PASS","storage_ok":true,"mounted":true,"on_3fs":true,"docx_ok":true,"problems":[]}
```

验证内容：真实登录 → 上传文件到个人文件夹（落 3FS 用户 blocks）→ 下载/字节比对 → Range 206 → 导出 zip 校验 → `GET /api/v1/notes/index` 返回 200（notes/graph）→ Office 2019 Word 模块新建 docx、读取、修改正文保存（生成新版本）→ 导出 docx 校验 → 删除/清空回收站 → 登出。生产 `/notes.js`、`/app.js`、`/` 均 200，`/api/v1/notes/index` 现读 `version=1 stats={notes:0,attachments:3,...}`（opendocs 测试账号无笔记文件）。

## 4. Windows 6005 实测（优先平台）

主机 `<windows-host>`（`<windows-host>:3389`，内网优先；备用 `<rdp-relay>:6005`），Windows Server 2022 Datacenter。

- 本地测试用户：Enabled；组 `Remote Desktop Users` + `Users`；使用测试口令（凭据只记路径 `<windows-credential-file>`，0600，不写值）；profile `C:\Users\<windows-user>` 已创建。
- RDP 登录：**PASS**（`whoami=<windows-host>\<windows-user>`，session `11` active，2026-12-25）。
- 客户端产物：`<local-artifact-path>/OpenDocs-0.1.0-win.zip`，164,464,878 B，sha256 `a1324bcdf1cde3482514b22c14cd44f19916510dfe963da79f0e73f58daa5d6f`；Electron x64，含内置 CPython 3.12.10 embed 运行时（Windows 用户无系统 Python 也可本地同步）。
- 实测流程（RDP 桌面，Xvfb + xfreerdp + xdotool；截图证据 `<evidence-dir>/windows-test-legacy/`）：
  1. 启动 `OpenDocs.exe --server http://<server-host>:18110`，以测试账号/测试口令登录 → 显示存储正常、已登录测试账号。
  2. 点击「新建 Word」创建 `win-test.docx` → 打开 Office 2019 Word 模块新窗口 → 输入 `OpenDocs Windows 6005 test` → 自动保存（Cookie + CSRF）→ 服务端生成新版本（2 个版本，4,778→4,799 B）。
  3. 重启应用后保持登录状态；`Documents\OpenDocs\win-local.txt` 通过 `Ctrl+S` 触发同步（界面登录态自动 provision 0600 同步状态 + 内置 Python 执行 `client/opendocs_sync.py`）→ 上传到 3FS 云端个人文件夹（33 B）。
  4. 通过 API 在云端创建 `from-cloud.txt`（22 B），再次 `Ctrl+S` → 拉取到 `C:\Users\<windows-user>\Documents\OpenDocs\from-cloud.txt`，内容一致。
- 判定行：

```
WIN6005_OPENDOCS_RDP verdict=PASS user=<windows-host>\<windows-user> groups="Remote Desktop Users,Users" session=11 entry=<windows-host>:3389 ts=2026-12-25T13:51:07+08:00
OPENDOCS_WIN_6005 verdict=PASS user=<windows-user> app=0.1.0 server=http://<server-host>:18110 login=PASS docx_edit=PASS versions=2 sync_upload=PASS sync_download=PASS evidence=<evidence-dir>/windows-test-legacy/
```

- 文档站 remote-login 页同步更新：`v8/remote-login.html` v28→v29（发布后重钉 v8 expect_current；`verify_v8` / `V8_LINKCHECK` PASS）。

## 4A. 公网域名接入（2026-12-25）

- 域名：`https://opendocs.ai4everyone.top/`，DNS A `<public-edge-ip>`（TTL 600，DNSPod）。
- 证书：Let's Encrypt（acme.sh dns_tencent DNS-01，ec-256），`CN=opendocs.ai4everyone.top`，SAN `DNS:opendocs.ai4everyone.top`，notAfter `Mar 25 07:27:03 2027 GMT`；文件 `<edge-tls-dir>/opendocs.crt|key`，部署钩子 `<edge-deploy-hook>` 续期后重启 `<edge-service>`。
- 边缘：公网边缘 `<edge-host>`（`<edge-service>`，Caddy `:18445`）；受管块 `# BEGIN opendocs-edge-controller v1`（`tls .../opendocs.crt|key`，`reverse_proxy http://<server-host>:18110`，`header_up X-Forwarded-Proto https`）；写前 validate，备份 `<caddy-backup>`，重启后探测本域 `api/v1/health` 200 且 canary 健康检查 200。
- 判定行：

```
OPENDOCS_DNS verdict=PASS mode=apply added=1 existing=0 domain=opendocs.ai4everyone.top value=<public-edge-ip>
OPENDOCS_CERT verdict=PASS host=<edge-host> cert={"<edge-host>": true} detail=DEPLOY_OPENDOCS_CERT_OK | ... | notAfter=Mar 25 07:27:03 2027 GMT
OPENDOCS_EDGE verdict=PASS hosts=1 updated=1 canary=ok public=200
OPENDOCS_STATUS verdict=PASS domain=opendocs.ai4everyone.top dns={"ok": true, "ips": ["<public-edge-ip>"]} cert=True edges={"<edge-host>": {"block": "ok", "probe": 200, "canary": 200}} public=200
```

- 公网实测：`https://opendocs.ai4everyone.top/`、`/notes.js`、`/app.js`、`/api/v1/health` 均 200；经 HTTPS 登录（web client）返回 3 个 Secure Cookie，带 Cookie 访问 `/api/v1/files` 与 `/api/v1/notes/index` 均 200；内网 HTTP `http://<server-host>:18110/` 登录同样成功但 Cookie 不带 Secure（兼容内网直连）。
- 发布工具：`deploy/publish_domain.py`（`--status` / `--dns` / `--cert` / `--edge` / `--revert --i-approve`）。

## 4B. Windows 6005 测试用户落地：NSIS 安装 + 公网默认入口（2026-12-25）

主机 `<windows-host>`（`<windows-host>:3389`，Windows Server 2022 Datacenter 10.0.20348.6019），RDP 用户 `<windows-host>\<windows-user>`（session `9` active；凭据只记路径 `<windows-credential-file>`，0600，值不落日志/页面）。

- **Windows 产物（最新源码 HEAD `daf6307` + 桌面默认公网入口改动）**：
  - NSIS 安装包：`OpenDocs Setup 0.1.0.exe`，130,919,025 B，sha256 `05e5fefce544b513abfd99515886d9b9f5f94fc08c51ff9f204b183e4028ff18`
  - 便携 zip：`OpenDocs-0.1.0-win.zip`，164,408,304 B，sha256 `70304e4fd2b91043f9d98c974a8fd819c493c060fcece13fe3db19cf39758efc`
  - 两者均在 Electron x64 中内置 CPython 3.12.10 embed 运行时；未做 Authenticode 签名。构建命令：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run dist:win`（Linux 交叉构建；`prepare:win` 复用已有 `vendor/python`）。
  - `platforms/desktop/main.cjs` 默认服务端由 `http://127.0.0.1:18100` 改为公网 `https://opendocs.ai4everyone.top`（仍支持 `--server` / `OPENDOCS_SERVER` 覆盖）；`npm test` 19 项 PASS。
- **安装与桌面落地**：
  - 经 RDP 驱动器重定向 `\\tsclient\share` 将安装包复制到 `C:\Users\<windows-user>\Downloads`；Windows `certutil -hashfile ... SHA256` 回读 `05e5fefc…` 与 Linux 构建一致。
  - 静默安装 `OpenDocs-Setup-0.1.0.exe /S` 返回 `install_rc=0`；安装到 `C:\Users\<windows-user>\AppData\Local\Programs\opendocs-desktop`（17 文件 / 323,927,354 B，`OpenDocs.exe` 250,922,496 B），创建桌面 `OpenDocs.lnk`、开始菜单 `OpenDocs.lnk` 与 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall` 卸载项（`DisplayName=OpenDocs 0.1.0`）。
  - 双击桌面快捷方式（无参数）直接加载公网登录页；以管理员账号登录成功（界面显示「存储正常 / 已登录: 管理员」），文件视图列出 1201 篇 Obsidian 笔记及 3 个目录。
- **桌面端功能实测**：
  - 笔记视图加载 1201 条笔记与搜索框右侧排序按钮；关系图谱显示 `笔记 1201 · 边 1124 · 未解析 320 · 显示 1481 节点`（附件关/未解析开/孤立开/箭头关默认，与 Obsidian `graph.json` 一致）。
  - 新建 Word `win-test.docx` → 打开 Office 2019 Word 模块窗口 → 粘贴 `OpenDocs Windows 6005 test 2026-12-25` → `Ctrl+S` 保存；服务端版本 2 个（4,778→4,811 B，`d300cff7…`），下载当前版本 docx 解析 `word/document.xml` 含该文本。
  - 同步（`C:\Users\<windows-user>\Documents\OpenDocs`，状态目录 `C:\Users\<windows-user>\AppData\Roaming\OpenDocs\sync`，闭包内置 Python）：
    - 本地→云：`win-local.txt` 上传到 3FS 云端，API 回读内容 `windows 6005 local to cloud 2026-12-25\r\n`；同步摘要 `uploaded=1 downloaded=384 deleted=0 conflicts=0 cursor=1219`。
    - 云→本地：通过 API 在云端上传 `from-cloud.txt`，主窗口 `Ctrl+S` 后落到 `C:\Users\<windows-user>\Documents\OpenDocs\from-cloud.txt`，内容 `windows from cloud 2026-12-25`。
    - 首次全量同步把 1201 笔记 + 11 附件（1212 文件 / 13,169,143 B）拉到本地需数分钟（公网 HTTPS 逐文件拉取）；完成后增量同步可在数秒内完成。验证用 3 个文件随后已删除并清空回收站，本地同步目录恢复 1212 文件，云端 notes 统计仍为 `notes=1201, attachments=11, edges=1124, unresolved=320, backlinks=1120`。
- 判定行：

```
WIN6005_OPENDOCS_TEST_RDP verdict=PASS user=<windows-host>\<windows-user> session=9 entry=<windows-host>:3389 ts=2026-12-25T22:50:00+08:00
OPENDOCS_WIN6005_TEST verdict=PASS user=<windows-user> app=0.1.0 installer=NSIS installer_sha256=05e5fefce544b513abfd99515886d9b9f5f94fc08c51ff9f204b183e4028ff18 default_server=https://opendocs.ai4everyone.top login=admin vault=1201 notes_graph=PASS docx_edit=PASS versions=2 sync_upload=PASS sync_download=PASS local_files=1212 cloud_clean=PASS evidence=<evidence-dir>/windows-test/
```

- 证据目录 `<evidence-dir>/windows-test/`：`summary.json`、`artifacts/`（NSIS exe + zip）、`SHA256SUMS.txt`、`screenshots/`（01 登录桌面、03 桌面 OpenDocs 快捷方式、04 公网登录页、05 管理员登录成功、06 笔记列表、07 关系图谱、09 Word 编辑保存、11 同步后主界面）与 `logs/`（whoami、安装/卸载注册表、certutil 哈希、同步摘要、本地拉取校验、本地文件统计，均不含口令/token）。

## 5. 笔记 / Wikilink / 关系图谱验证（2026-12-25）

- 服务端 API：`opendocs/tests/test_notes.py` 15 项 + `test_api_e2e.py::test_15` 全过（本机与 <server-host> 均通过）：`/api/v1/notes/index` 鉴权、frontmatter、wikilink 别名/标题/嵌入/附件、普通 Markdown 本地链接、未解析、代码块忽略、backlinks、graph nodes/edges/degree、move 后缓存失效、多用户隔离。
- 真实 Chrome headless + CDP（`<local-tmp>/notes_ui_check.mjs`，种子笔记 Alpha/Beta/Gamma + pic.png，截图与结果 `<evidence-dir>/notes-graph/`）：

```
OPENDOCS_NOTES_UI verdict=PASS checks=17 failed=0
```

覆盖 17 项：登录、笔记列表、Markdown + wikilink 渲染、标签面板、XSS 安全（无 script 注入）、点击 `[[Beta|B note]]` 跳转 Beta、反向链接面板显示 Alpha、点击反向链接跳回 Alpha、编辑并保存生成新版本（versions=2）、未解析链接 `[[missing note]]` 确认后创建并打开、图谱统计（笔记 4 · 边 6 · 未解析 0）、Canvas 尺寸、未解析列表、图谱节点 hover tooltip + 点击节点跳转到 missing note 笔记、图谱搜索过滤（显示 1 节点）、切回文件视图正常、无 JS 异常/console error。

- 视觉截图：`01-notes-alpha.png`、`02-notes-beta.png`、`03-notes-edited.png`、`04-graph.png`；操作记录 `result.json`。
- 另修复笔记“新建笔记”主按钮文字与背景同色问题（`.btn-small.primary` 显式使用 `--primary-text`）。

## 5A. Obsidian 库合入与《关系图谱》验证（2026-12-25）

- 源库：用户上传 `obsidian_small.7z`（3,691,799 B，顶层目录 `<vault-root-dir>`）；解包后 1220 个文件（1201 篇 `.md` + 11 附件：6 png + 5 base + `.obsidian/` 8 个配置）。
- 导入目标：管理员账号个人文件夹根（去掉 `<vault-root-dir>/` 包装层，保留子目录 `塔式工作站采购/`、`PyTorch_CUDA_Triton_TileLang 常见精度问题/`、`game_theory/` 等），通过 HTTPS `PUT /api/v1/files/upload` 全量导入 **1212 个文件**（1201 md + 11 attachments，13,169,143 B，0 失败），保存于 3FS。
- `.obsidian/` 8 个隐藏配置未导入（OpenDocs 不持久化隐藏目录）；其 `graph.json` 默认口径已采纳：`showAttachments=false`、`showOrphans=true`、`hideUnresolved=false`（显示未解析幽灵节点）、`showArrow=false`。
- 2 个文件名 UTF-8 超 255 字节（3FS/Linux 单段上限），以可读前缀 + 哈希短名导入，并通过 frontmatter `title` + `aliases` 保留原长标题，原 `[[长标题]]` 链接继续解析（各自 backlinks=1）：
  - `我有很多个服务需要同时跑，希望不会相互影响，目前我已-a7fd657a.md`
  - `我的大部分应用都是不需要GPU的，我目前是在IDC租了一个机-f2499f63.md`
  映射与所有导入路径见 `<evidence-dir>/vault-import/summary.json` / `imported-paths.txt`。
- 图谱索引：`notes=1201`、`attachments=11`、`edges=1124`、`backlinks=1120`、`unresolved=320`（被引用附件 4 个进入 graph.nodes）；冷构建约 2s，命中缓存 0.03–0.12s。
- 关系图谱 UI 升级（`opendocs/web/notes.js` + `index.html`）：
  - 顶部视图按钮与画布 aria 改为「关系图谱」。
  - Obsidian 风格控件：搜索（标题/路径/标签/`tag:`/`path:`）、附件默认关、未解析默认开（由 `unresolved` 合成虚线幽灵节点与边，点击按未解析流程确认创建）、孤立节点默认开、箭头默认关、局部当前笔记 1-hop、重置视图/刷新、统计与未解析链接汇总列表。
  - 大数据集空间网格斥力布局（>300 节点局部斥力）、初始螺旋铺开、缩放感知标签预算（低缩放仅显示少量高连接度节点标签，放大后增加）、节点/边绘制按视口裁剪。
  - 未解析幽灵节点虚线空心绘制、边虚线、箭头绘制、点击节点跳转笔记/附件/未解析创建、tooltip 区分笔记/附件/未解析链接。
- 真实 Chrome headless + CDP 对公网 `https://opendocs.ai4everyone.top/`（管理员账号，读取 `<credential-file>`）验证：

```
VAULT_GRAPH_UI verdict=PASS checks=11 failed=0 graph_ms=101 out=<evidence-dir>/vault-import/
```

  覆盖：笔记列表 1201 项加载、图谱统计 `笔记 1201 · 边 1124 · 未解析 320`、画布尺寸、默认控件状态（附件关/未解析开/孤立开/箭头关/按钮=关系图谱）、未解析开关（显示节点 1481→1201）、附件开关、箭头开关、搜索 `00_人的需求`（显示 1 节点）、悬浮 tooltip 并点击跳转 `00_人的需求`（连接 190）成功、无 JS 异常/console error；暖启动笔记列表加载约 1.2s（冷启动首次含服务端索引构建约 8s）。
- 既有种子库 UI 回归仍 PASS：`OPENDOCS_NOTES_UI verdict=PASS checks=17 failed=0`。
- 证据：`<evidence-dir>/vault-import/`（`summary.json`、`vault-01-notes-list.png`、`vault-02-graph.png`、`vault-03-graph-search.png`、`result.json`、`vault_graph_check.mjs`）。

### 5A.1 左侧笔记列表多种排序（Obsidian 风格，2026-12-25）

- 排序菜单（搜索框右侧 ⇅ 按钮）：文件名 (A-Z)、文件名 (Z-A)、编辑时间 (从新到旧，默认)、编辑时间 (从旧到新)、创建时间 (从新到旧)、创建时间 (从旧到新)；分组分隔线 + 当前项 ✓（`aria-checked`）；选择持久化到 `opendocs_notes_sort` Cookie（1 年，SameSite=Lax），刷新后保持；不使用 localStorage/sessionStorage（静态门禁止）。
- 数据：`GET /api/v1/notes/index` 笔记项新增 `created_at`（文件创建时间）；`store.manifest` 同步暴露 `created_at`。已导入管理员账号的 1212 个文件用 7z 归档 `Modified` 时间回填 `files.updated_at`（UTC，1212/1212 命中，0 缺失），因此编辑时间排序反映 Obsidian 库原始修改时间；归档不含原始创建时间，`created_at` 保留导入时间（创建时间排序按该字段稳定排序）。
- 真实 Chrome headless + CDP 对公网 `https://opendocs.ai4everyone.top/`（管理员账号，1201 笔记）验证：

```
VAULT_SORT_UI verdict=PASS checks=19 failed=0 out=<evidence-dir>/vault-import/sort/
```

  覆盖：默认 `mtime_desc`（按钮 title/aria 与菜单 ✓）、菜单 6 项标签/2 条分隔线/展开状态、逐一选择 6 种排序后列表顺序与按同一口径计算的期望完全一致（含 1201 条）、选择写入 Cookie/刷新后保持、无 JS/console 错误；截图 `sort/notes-sort-menu.png`、结果 `sort/result.json`。
- 本地静态检查通过：`ids=90 js_ids=83 endpoints=21 css=22523 bytes notes.js=107872 bytes`；服务端/API 测试 101 项通过（store manifest 增 `created_at` 键已同步断言）。

## 6. 边界与未完成

- 公网入口已接入 `https://opendocs.ai4everyone.top/`（DNS → Let's Encrypt → <edge-host> Caddy `:18445` → <server-host> `:18110`）；内网直连 `http://<server-host>:18110` 仅建议内网调试。旧 `.183/.184` 边缘不再承载 Web 入口。
- Windows：已产出 NSIS 安装包与 x64 zip，并在 6005 Windows 测试用户安装实测；未做 Authenticode 签名（SmartScreen/UAC 显示未知发布者）；驱动/防火墙未改（仅 RDP 会话内测试）。
- Android Capacitor 工程已配置并通过静态检查，未产出 APK / 未真机验证。
- Linux/macOS OpenDocs 品牌包未产出（Electron 源码壳跨平台，Linux 可用开发模式运行）。
- `.docx` 编辑复用 Office 2019 网页版的 Word 模块与 LibreOffice 转换，只承诺基础 DOCX 导入导出往返；复杂对象（宏、修订、域、SmartArt、复杂版式）不保证无损，保真度缺口走本地 Word/WPS 编辑 + 同步回退。
- 端到端加密、移动端后台同步、企业 SSO/细粒度权限、实时 CRDT 协作不在本批实现范围。
- Windows 客户端本地同步依赖内置 CPython 3.12.10 embed 运行时（由 `platforms/desktop/scripts/prepare-win-runtime.mjs` 从官方 embeddable 发行包准备，构建缓存不进 Git）。
