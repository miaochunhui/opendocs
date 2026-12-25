# OpenDocs 验证记录

日期：2026-12-25。只记录实际执行过的验证；未执行或未覆盖的内容在"边界"里如实列出。

## 1. 本地（<dev-host>，Python 3.14.4，无 `soffice`）

```bash
cd /path/to/opendocs
python3 -m unittest opendocs.tests.test_auth opendocs.tests.test_storage \
  opendocs.tests.test_store opendocs.tests.test_office opendocs.tests.test_notes opendocs.tests.test_api_e2e
# Ran 100 tests ... OK (skipped=3，均为需 soffice 的真实转换用例)

python3 -m unittest discover -s client/tests
# Ran 26 tests ... OK

cd platforms/desktop && node --test tests/
# tests 19 / pass 19 / fail 0

node --check opendocs/web/app.js && node --check opendocs/web/notes.js
python3 opendocs/web/static_check.py
# OK: web static checks passed (ids=86, js_ids=79, endpoints=21, css=20910 bytes, app.js=40685 bytes, notes.js=95923 bytes)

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

## 2. <server-host>（<server-host>，Python 3.10.12，LibreOffice 7.3.7.2）

```bash
rsync ... ./ <server-host>:/tmp/opendocs-verify/
ssh <server-host> 'cd /tmp/opendocs-verify && python3 -m unittest \
  opendocs.tests.test_auth opendocs.tests.test_storage opendocs.tests.test_store \
  opendocs.tests.test_office opendocs.tests.test_notes opendocs.tests.test_api_e2e'
# Ran 100 tests ... OK   （含真实 soffice 的 DOCX 往返、.doc→.docx、API docx 新建/编辑保存、linked move/trash、notes API e2e）

ssh <server-host> 'cd /tmp/opendocs-verify && python3 -m unittest discover -s client/tests'
# Ran 26 tests ... OK
```

## 3. 生产部署验证（<server-host> + 真实 3FS）

- 服务：`systemd` `opendocs.service` active，监听内网 `<server-host>:18110`，`--require-mount --expect-fstype fuse.hf3fs --expect-source hf3fs.research3fs`，`ProtectSystem=strict` / `ReadWritePaths=/var/lib/opendocs <storage-root>`。
- 当前内网入口为 HTTP，因此 unit 未启用 `--secure-cookie`（否则浏览器不会在 HTTP 回传 Secure cookie）；接入 HTTPS 反向代理后再启用。
- 用户数据根：`<storage-root>`（真实 `fuse.hf3fs` 挂载）。
- 部署判定：`OPENDOCS_DEPLOY_APPLY verdict=PASS`，`/api/v1/health` 返回 `{"ok":true,"storage":{"ok":true,"mounted":true}}`。
- 管理员初始化：`BOOTSTRAP_ADMIN verdict=PASS`（口令仅存 root 0600 文件 `<state-dir>/admin-password`，本页与日志不记录值）。
- 生产冒烟（`deploy/smoke_prod.py`）：

```json
{"verdict":"PASS","storage_ok":true,"mounted":true,"on_3fs":true,"docx_ok":true,"problems":[]}
```

验证内容：真实登录 → 上传文件到个人文件夹（落 3FS 用户 blocks）→ 下载/字节比对 → Range 206 → 导出 zip 校验 → `GET /api/v1/notes/index` 返回 200（notes/graph）→ Office 2019 Word 模块新建 docx、读取、修改正文保存（生成新版本）→ 导出 docx 校验 → 删除/清空回收站 → 登出。生产 `/notes.js`、`/app.js`、`/` 均 200，`/api/v1/notes/index` 现读 `version=1 stats={notes:0,attachments:3,...}`（opendocs 测试账号无笔记文件）。

## 4. Windows 6005 实测（优先平台）

主机 `<windows-host>`（`<windows-host>:3389`，内网优先；回退 `<rdp-relay>:6005`），Windows Server 2022 Datacenter。

- 本地测试用户：Enabled；组 `Remote Desktop Users` + `Users`；使用测试口令（凭据只记路径 `<windows-credential-file>`，0600，不写值）；profile `C:\Users\<windows-user>` 已创建。
- RDP 登录：**PASS**（`whoami=<windows-host>\opendocs`，session `11` active，2026-12-25）。
- 客户端产物：`<local-tmp>/opendocs-win-dist/OpenDocs-0.1.0-win.zip`，164,464,878 B，sha256 `a1324bcdf1cde3482514b22c14cd44f19916510dfe963da79f0e73f58daa5d6f`；Electron x64，含内置 CPython 3.12.10 embed 运行时（Windows 用户无系统 Python 也可本地同步）。
- 实测流程（RDP 桌面，Xvfb + xfreerdp + xdotool；截图证据 `<evidence-dir>`）：
  1. 启动 `OpenDocs.exe --server http://<server-host>:18110`，以测试账号/测试口令登录 → 显示存储正常、已登录 opendocs。
  2. 点击「新建 Word」创建 `win-test.docx` → 打开 Office 2019 Word 模块新窗口 → 输入 `OpenDocs Windows 6005 test` → 自动保存（Cookie + CSRF）→ 服务端生成新版本（2 个版本，4,778→4,799 B）。
  3. 重启应用后保持登录状态；`Documents\OpenDocs\win-local.txt` 通过 `Ctrl+S` 触发同步（界面登录态自动 provision 0600 同步状态 + 内置 Python 执行 `client/opendocs_sync.py`）→ 上传到 3FS 云端个人文件夹（33 B）。
  4. 通过 API 在云端创建 `from-cloud.txt`（22 B），再次 `Ctrl+S` → 拉取到 `C:\Users\<windows-user>\Documents\OpenDocs\from-cloud.txt`，内容一致。
- 判定行：

```
WIN6005_OPENDOCS_RDP verdict=PASS user=<windows-host>\opendocs groups="Remote Desktop Users,Users" session=11 entry=<windows-host>:3389 ts=2026-12-25T13:51:07+08:00
OPENDOCS_WIN_6005 verdict=PASS user=<windows-user> app=0.1.0 server=http://<server-host>:18110 login=PASS docx_edit=PASS versions=2 sync_upload=PASS sync_download=PASS evidence=<evidence-dir>
```

- 文档站 remote-login 页同步更新：`v8/remote-login.html` v28→v29（发布后重钉 v8 expect_current；`verify_v8` / `V8_LINKCHECK` PASS）。

## 5. 笔记 / Wikilink / 关系图谱验证（2026-12-25）

- 服务端 API：`opendocs/tests/test_notes.py` 15 项 + `test_api_e2e.py::test_15` 全过（本机与 <server-host> 均通过）：`/api/v1/notes/index` 鉴权、frontmatter、wikilink 别名/标题/嵌入/附件、普通 Markdown 本地链接、未解析、代码块忽略、backlinks、graph nodes/edges/degree、move 后缓存失效、多用户隔离。
- 真实 Chrome headless + CDP（`<local-tmp>/notes_ui_check.mjs`，种子笔记 Alpha/Beta/Gamma + pic.png，截图与结果 `<evidence-dir>`）：

```
OPENDOCS_NOTES_UI verdict=PASS checks=17 failed=0
```

覆盖 17 项：登录、笔记列表、Markdown + wikilink 渲染、标签面板、XSS 安全（无 script 注入）、点击 `[[Beta|B note]]` 跳转 Beta、反向链接面板显示 Alpha、点击反向链接跳回 Alpha、编辑并保存生成新版本（versions=2）、未解析链接 `[[missing note]]` 确认后创建并打开、图谱统计（笔记 4 · 边 6 · 未解析 0）、Canvas 尺寸、未解析列表、图谱节点 hover tooltip + 点击节点跳转到 missing note 笔记、图谱搜索过滤（显示 1 节点）、切回文件视图正常、无 JS 异常/console error。

- 视觉截图：`01-notes-alpha.png`、`02-notes-beta.png`、`03-notes-edited.png`、`04-graph.png`；操作记录 `result.json`。
- 另修复笔记“新建笔记”主按钮文字与背景同色问题（`.btn-small.primary` 显式使用 `--primary-text`）。

## 6. 边界与未完成

- 公开域名/DNS/TLS/边缘 Caddy 路由尚未接入：当前生产服务仅在内网 `<server-host>:18110` 可达（HTTP，LAN）。
- Windows：已产出并实测 x64 zip；未构建 NSIS 安装包，未签名；驱动/防火墙未改（仅 RDP 会话内测试）。
- Android Capacitor 工程已配置并通过静态检查，未产出 APK / 未真机验证。
- Linux/macOS OpenDocs 品牌包未产出（Electron 源码壳跨平台，Linux 可用开发模式运行）。
- `.docx` 编辑复用 Office 2019 网页版的 Word 模块与 LibreOffice 转换，只承诺基础 DOCX 导入导出往返；复杂对象（宏、修订、域、SmartArt、复杂版式）不保证无损，保真度缺口走本地 Word/WPS 编辑 + 同步回退。
- 端到端加密、移动端后台同步、企业 SSO/细粒度权限、实时 CRDT 协作不在本批实现范围。
- Windows 客户端本地同步依赖内置 CPython 3.12.10 embed 运行时（由 `platforms/desktop/scripts/prepare-win-runtime.mjs` 从官方 embeddable 发行包准备，构建缓存不进 Git）。
