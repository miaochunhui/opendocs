# 现有模块复用评估

日期：2026-12-25。评估对象为 `mch/web` 仓内与线上已上线的模块；目标是复用而不是重写，同时明确每个模块不能直接生产化的边界。

## 1. Office 2019 网页版

- **位置**：`mch/web` → `oss-alternatives/apps/office2019/`
- **线上**：<https://office2019.ai4everyone.top/>（开发 <https://office2019-dev.ai4everyone.top/>）；文档页《Office 2019 网页版（生产 / 开发）》。
- **现成能力**
  - 浏览器里的 Word / Excel / PowerPoint / OneNote / Outlook / Access / Publisher 界面与功能壳；零构建前端、Python 标准库后端。
  - 文档 CRUD API（`/api/documents` 创建/读取/覆盖/删除/复制），请求上限 64 MiB、最多 500 文档。
  - DOCX / XLSX / PPTX 基础导入导出；版本历史；PWA 离线壳；服务端自检与浏览器验收。
  - 保真度台账 97 项（done 60 / excluded 37 / partial 0 / missing 0），固定矩阵 72/72 PASS。
- **明确边界**
  - 无账号/权限：公开入口，任何能访问的人可读写文档。
  - 无多人实时协作；复杂对象（宏、修订、域、页眉页脚、图表、SmartArt 等）不保证往返；Access/Publisher 为轻量实现。
- **OpenDocs 复用方式**
  - 复用 Word 模块（`web/js/apps/word`、`web/js/core`）作为 `.docx` 编辑器；在其外包 OpenDocs 的用户认证、个人文件夹、文档锁/版本与同步 API。
  - `.doc` 先用 LibreOffice headless 转为 `.docx`（原 `.doc` 保留），再进入 Word 模块编辑。
  - 原样保存用户 docx 字节与历史版本到 3FS；高保真缺口保留“本地软件编辑 + 同步”回退。
  - **不直接复用**其无鉴权的数据接口作为公网存储接口。

## 2. 飞书网页复刻

- **位置**：`mch/web` → `oss-alternatives/apps/feishu/`
- **线上**：<https://feishu.ai4everyone.top/>（开发 <https://feishu-dev.ai4everyone.top/>）；文档页《飞书网页复刻》。
- **现成能力**
  - 飞书 7.x 桌面布局协作工作台：消息（messenger）、通讯录（contacts）、日历（calendar）、云文档（docs）、会议（meetings）、工作台（workbench）。
  - 零构建 ES modules（22 个前端模块）+ Python 标准库后端；单 JSON 工作区状态，原子写盘；服务端 HTML 白名单清洗；CSP 安全头。
  - 本地账号形态；实时事件（单进程内存广播）；文档协同为块级合并 + 冲突提示；WebRTC 信令与点对点会议。
  - 测试判定行覆盖 PERMISSION / REALTIME / RTC / RELAY / browser 自检。
- **明确边界**
  - 无 SSO、企业目录同步、MFA、细粒度数据权限；API 本身不做鉴权/多租户，仅适合匿名演示工作区。
  - 文档协同不是字符级 CRDT，并发同段落需人工选版本；无版本历史/回收站；附件上限 25 MB/文件、512 MB/工作区。
  - 实时广播单进程；多实例需外部消息总线；会议无 TURN 中继。
- **OpenDocs 复用方式**
  - 复用工作区壳与视图（消息/通讯录/云文档/日历/工作台）作为后续协作界面；首批只接“云文档/文件”与账号设备面。
  - 复用本地账号的 UI 与结构，但身份、会话、MFA、设备管理、文件夹 ACL 改由 OpenDocs 账号服务实现（参考云盘 TOTP 加固模式）。
  - 文档协同的块级合并/冲突提示可作过渡；需要实时协作时再评估 CRDT（如 Yjs/Automerge）或 OnlyOffice/Collabora。
  - 单 JSON 状态替换为多用户服务端存储 + 3FS 用户数据；实时广播在多实例时为外部消息总线。

## 3. 云盘（file-drive）

- **位置**：`mch/web` → `ops/file-drive/`；入口 <https://file.ai4everyone.top/>；文档页《云盘（统一文件云盘）》。
- **现成能力**
  - 统一管理 NFS / 3FS / ZFS 存储；3FS 根 `<storage-mount>`（`fuse.hf3fs`，source `hf3fs.research3fs`），已验证 1 MiB 随机写/fsync/rename/读回。
  - 上传：`O_CREAT|O_EXCL|O_NOFOLLOW` 临时文件 + `fsync` + `rename` 原子落盘；单请求上限 20 GiB；浏览器进度。
  - 下载/预览：单段 Range 与 416、目录流式 zip、图片/视频同源 `/media` 预览与安全白名单、魔数校验、专用 CSP。
  - 管理：新建目录、重命名、删除到各存储回收站（保留 30 天，可恢复/彻底删除）、只读存储边界。
  - 认证与安全：账号 + 口令 + 6 位 TOTP，HMAC 会话 cookie（HttpOnly/SameSite=Lax/Secure）、CSRF、失败限速、TOTP 重放计数、审计不含秘密；fd/openat 路径 jail、符号链接拒绝、挂载健康 fail-closed；systemd 硬化。
  - 测试：WEBCHECK / BROWSER_CHECK / integration / auth / deploy / publish 自检与真实浏览器验收。
- **明确边界**
  - 单账号（管理员账号）；仅 Web 界面；无多用户/个人文件夹 ACL/配额。
  - 无同步协议、无版本历史、无冲突副本；写入面为整根（靠 protected 前缀兜底）。
- **OpenDocs 复用方式**
  - 复用 3FS 挂载校验、原子落盘、路径 jail、Range/zip/回收站、TOTP 会话/CSRF/限速/审计等实现作为云端个人文件夹服务的基础。
  - 扩展：多用户账号与个人文件夹 ACL、按用户配额、manifest 同步 API、版本对象/冲突副本、导出包、挂载 fail-closed 保持不变。
  - 用户数据（原文件、版本、回收站）落 3FS，元数据索引可重建。

## 3.5 Obsidian 全平台复刻

- **位置**：`mch/obsidian`（本地 `/path/to/obsidian`）；文档页 <https://docs.ai4everyone.top/projects/opensource/obsidian.html>。
- **现成能力**：同一份零框架前端 + Electron 桌面壳（`platforms/desktop/`：`main.cjs`、`preload.cjs`、`vault-fs.mjs`，含路径校验/符号链接拒绝/原子写与 node:test）+ Capacitor Android 壳（`platforms/android/`：`sync-web.mjs`、Gradle 工程与构建链）；Linux/Windows/macOS 构建产物与 Android debug APK 已产出；MIT 许可。
- **复用方式（OpenDocs `platforms/`）**
  - 桌面壳：复用其 Electron 主进程结构、`contextBridge` 预加载安全边界、`vault-fs` 本地文件安全原语与 node:test；改为加载 OpenDocs 服务（`OPENDOCS_SERVER`，默认 `http://127.0.0.1:18100`），菜单提供同步文件夹选择并通过 `client/opendocs_sync.py` 触发 `sync`/`watch`。
  - Android 壳：复用其 Capacitor 工程结构、`sync-web.mjs` 与 Gradle 构建链；`appId=top.ai4everyone.opendocs`、`appName=OpenDocs`，从 `opendocs/web` 复制前端并支持 `OPENDOCS_SERVER` 远程入口，增加 `INTERNET` 权限（LAN cleartext 仅开发用）。
  - 保留 MIT 归属说明；本地 IndexedDB vault 不复用（OpenDocs 用 3FS 云端个人文件夹 + 本地同步 CLI）。
  - **笔记/图谱语义复用**：OpenDocs 的 `opendocs/notes.py` 与 `opendocs/web/notes.js` 按 Obsidian 复刻的 wikilink/别名/标题块锚点/嵌入/frontmatter/tags/反向链接/关系图谱口径实现（`parseWikiInner`、链接解析优先级、图谱节点/边与局部 1-hop、节点点击打开等），但以云个人文件夹为数据源、零依赖 Canvas 自绘；未直接复制其 931 行 `graph.js`/3676 行 `markdown.js`（避免耦合其本地 vault API 与 CSS）。
- **边界**：Windows/macOS 未签名、Android 未真机运行等边界沿用其验证口径；OpenDocs 侧壳层的实际验证以 `docs/VERIFICATION.md` 为准。

## 4. feishu-clone / wechat-clone（参考页）

- **位置**：v8 导航页 `v8/feishu-clone.html`、`v8/wechat-clone.html`。
- **现状**
  - `feishu-clone`：导航摘要“飞书 1:1 复刻：Windows/网页端每小时同步”；当前为线上外置页，仓内无独立源（在 v8 页面按钮债登记中），不作为代码依赖。
  - `wechat-clone`：主要是真实 Windows 微信客户端数据只读采集与网页展示项目的长期运行记录/日志，体量大、偏参考，不是可复用库。
- **OpenDocs 复用方式**
  - 仅借鉴其“本机数据只读采集 + 网页展示”的同步/展示思路与 IM 交互样式。
  - 不作为首批交付依赖；若后续需要更深入的 IM/桌面盖壳能力，再单独评估其可用实现与边界。

## 5. 组合建议

| OpenDocs 能力 | 直接复用 | 新增/改造 |
| --- | --- | --- |
| 本地文件自动同步 | `notify` 监听（新增）、云盘 3FS 原子写/Range/回收站、稳定窗口与重命名处理 | 同步引擎（分块去重、manifest、版本、冲突副本）、桌面客户端 |
| doc/docx 编辑 | Office 2019 Word 模块与基础 DOCX 导入导出、PWA 壳 | 文档服务对接 3FS、文档锁/版本、doc→docx 转换、预览缩略图 |
| 多客户端登录 | 云盘口令+TOTP/会话/CSRF/限速/审计、飞书本地账号 UI | 多用户账号、设备列表/远程登出、token 刷新、个人文件夹 ACL |
| 协作工作台（后续） | 飞书工作区视图（消息/通讯录/日历/云文档/会议/工作台） | 权限模型、持久化存储、多实例广播、CRDT/实时协作评估 |
| 3FS 用户数据 | 云盘 3FS 挂载/读写/回收站/安全边界 | 目录布局、配额、版本对象与导出、元数据重建 |

## 6. 风险提醒

- Office 2019 与飞书网页复刻都是演示性质的复刻实现，其页面已明确“无账号/权限”等边界；不能把“页面已上线、测试 PASS”误当成能直接承载真实用户数据与权限。
- 首批应先打通“3FS 个人文件夹 + 多用户登录 + 同步引擎 + 基础 docx 编辑”，不要一上来接完整飞书协同套件。
- 所有复用模块的实现与验收以 `mch/web` 内对应生成器/测试为准；本仓只记录对接契约与差异。
