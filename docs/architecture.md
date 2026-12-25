# OpenDocs 架构设计（草案）

状态：MVP 已实现（2026-12-25；`opendocs/` 服务端 + `client/` 同步 CLI + `opendocs/web/` Web 客户端 + `platforms/` 全平台壳），验证见 [VERIFICATION.md](VERIFICATION.md)。目标是复用 `mch/web` 与 `mch/obsidian` 现有模块，以最小新增面完成“本地文件自动同步 + doc/docx 编辑 + 多客户端登录”，用户数据落 **3FS**。

## 1. 总览

```
┌──────────────── 客户端（桌面 / 移动 / Web）────────────────┐
│ 本地同步目录（完整本地副本）  SQLite 索引/日志               │
│ 周期扫描/watch + add 入口 + 分块增量同步引擎                 │
│ 文档编辑（嵌入 Office 2019 网页版 Word 模块 / 本地软件回退） │
└───────────────┬──────────────────────────┬────────────────┘
                │ 同步 API（HTTPS）         │ 登录/设备/会话
                ▼                          ▼
┌──────────────────── OpenDocs 服务层（<server-host>）────────────────────┐
│ 认证与设备（口令+TOTP/HMAC 会话/CSRF/限速/审计）                  │
│ 同步 API（manifest、版本、分块上传、冲突副本、锁）                  │
│ 文档服务（复用云盘上传下载/回收站 + 文档转换/LibreOffice 预览）     │
│ 存储适配层（3FS，复用 file-drive 的挂载校验/路径 jail/原子写）       │
└───────────────────────────────┬─────────────────────────────────┘
                                ▼
                  3FS：<storage-mount>（fuse.hf3fs）
                  用户数据：个人文件夹 / 版本 / 附件 / 回收站
```

**本地优先**：客户端持有完整副本并可离线编辑；云端保存权威同步副本与版本，但不是唯一可读副本。

## 2. 3FS 存储设计

- **挂载**：<server-host> 上 `<storage-mount>`，`expect_fstype=fuse.hf3fs`、`expect_source=hf3fs.research3fs`；沿用 `file-drive` 的启动前/请求期挂载校验，掉挂载 503、写操作 fail-closed。
- **建议目录布局**（最终路径与配额需与存储侧确认）：

```
<storage-root>/
  users/<user_id>/files/<original-path>          # 原文件与附件，保留原名
  users/<user_id>/versions/<doc_id>/<version>/   # 版本对象（分块或完整字节）
  users/<user_id>/trash/                         # 回收站（保留 30 天，可恢复）
  users/<user_id>/export/                        # 异步导出包
  meta/                                          # 可从 3FS 重建的索引快照
```

- **元数据**：同步索引/manifest 以 3FS 上的快照 + 可重建数据库维护；数据库损坏可从 3FS 用户数据与快照重建，避免把用户数据锁死在服务状态里。
- **落盘**：复用 `file-drive` 的 `O_CREAT|O_EXCL|O_NOFOLLOW` 临时文件 + `fsync` + `rename` 原子写；路径 jail 拒绝 `..`、NUL、隐藏段、符号链接跟随。
- **配额与清理**：每用户配额、版本保留周期、去重块引用计数清理、回收站过期清理；导出/预览临时目录放隔离区并清理。
- **客户端不直接挂载 3FS**：通过 HTTPS 同步 API 访问，避免把集群存储依赖扩散到用户设备。

## 3. 同步引擎（FR-1）

### 3.1 本地监听与触发（MVP 实现）

- 同步目录周期扫描：`client/opendocs_sync.py watch` 按间隔扫描同步根；`sync` 单次同步；后续可升级原生 `notify`（inotify / FSEvents / ReadDirectoryChangesW）watcher。
- “本地打开的文件”：`add <file>` 把打开/指定的文件复制进同步根并立即同步；桌面壳菜单提供选择同步文件夹与触发 sync/watch。
- 忽略规则：`~$*`、`*.tmp`、`*.swp`、隐藏文件/目录、符号链接；以内容哈希 + 大小/mtime 基线检测变更。

### 3.2 数据模型

- `file`：逻辑文件 ID、当前路径、版本游标、哈希、大小、mtime、owner。
- `version`：版本 ID、父版本、内容哈希、分块列表、创建时间/设备、来源（编辑/同步/恢复）。
- `block`：SHA-256 内容寻址分块（gear CDC 内容定义分块，`common.chunk_bytes`），去重与断点续传单位。
- `manifest`：目录树 + 文件版本游标；服务端权威，客户端缓存。
- `device`：设备 ID、名称、平台、最近同步游标、会话状态。
- `conflict`：冲突副本元数据，保留双方版本与来源设备。

### 3.3 流程

1. 客户端扫描/监听得到变更，等待稳定窗口，计算内容哈希与分块。
2. 向服务端查询/提交 manifest 增量；缺失分块上传（可断点续传），服务端校验 SHA-256 后入 3FS。
3. 服务端提交新版本并推进用户的 manifest 版本号；其他设备轮询/长连接获知后拉取缺失分块并原子落盘本地。
4. 客户端以 state 基线（version_id/内容哈希/mtime）识别自身写入与新变更，避免“自己写的变更”再次触发上传循环。
5. 冲突：基于版本游标做乐观并发；若本地基线版本落后且服务端已变更，不覆盖，生成冲突副本并在 UI 提示。

### 3.4 版本与回滚

- 每次成功提交生成不可变版本；回滚=以旧版本内容生成新版本，保留审计链。
- 版本保留策略可配（首版建议保留全部元数据 + 近 N 天完整块，老版本按策略裁剪）。

## 4. 文档编辑（FR-2）

### 4.1 首选方案：复用 Office 2019 网页版 Word 模块

- 来源：`mch/web` 的 `oss-alternatives/apps/office2019/`（`web/js/apps/word`、`web/js/core`、`server.py`）。
- 能力：零构建前端、Word 界面壳、基础 DOCX 导入导出、文档 CRUD、PWA 离线壳；与 OpenDocs 的文档保存接口对接。
- 集成方式：
  - 客户端内置编辑视图（桌面 WebView / 浏览器 iframe）加载 Word 模块；通过 OpenDocs 文档服务读取/保存 `.docx`。
  - 保存走“获取锁 → 写新版本 → 释放锁”的乐观并发；锁与 WOPI `lock/unlock` 语义对齐，后续可平滑换 OnlyOffice/Collabora。
  - 服务端原样保存原始 docx 字节；编辑产生的文件作为新版本存入 3FS。
- `.doc` 处理：调用服务端 LibreOffice headless 在隔离临时目录转换为 `.docx`，保留原 `.doc`，清理临时目录。
- 预览/缩略图：LibreOffice headless 异步转 PDF/PNG，生成失败回退下载。

### 4.2 保真度与边界

- Office 2019 模块的验收矩阵是“基础文件往返”，复杂对象不保证逐对象保真；页面与文档如实标注。
- 高保真需求走回退路径：用户用本地 Word/WPS/LibreOffice 编辑，OpenDocs 只负责同步与版本。
- 如果需要更强的 docx 保真/实时协作，再评估 OnlyOffice Docs / Collabora Online（WOPI）；不在首批自研排版引擎。

## 4A. 笔记、Wikilink 与关系图谱（FR-5）

- `opendocs/notes.py`：`NotesService(store).build_index(user_id)` 以 `store.manifest` + `store.read_content` 为数据源，解析笔记 frontmatter（title/aliases/tags）、wikilink/嵌入/普通本地 Markdown 链接（剔除代码块与行内代码），按相对路径 → 根路径 → basename/附件 → 别名解析目标，生成 outgoing、unresolved、backlinks、graph nodes/edges/degree 与 stats。
- 附件节点仅在链接解析到/embed 时进入 graph.nodes；`stats.attachments` 统计 live 非笔记文件总数。未解析链接不进入 graph，但返回 `unresolved` 列表供 UI 创建。
- 缓存键为 manifest 指纹（file_id/version_id/sha256/size），写操作（新建/编辑/move/delete）后自动失效；多用户隔离、LRU、线程锁。
- HTTP：`GET /api/v1/notes/index`（认证同 `/api/v1`）。笔记读取/保存/新建复用现有 files API；编辑带 `X-OpenDocs-Base-Version`，冲突 409 不覆盖。
- Web 前端：`opendocs/web/notes.js` + `app.js` 视图切换（文件/笔记/图谱）。Markdown 渲染全部基于 DOM `textContent` 构建（先转义后渲染，防 XSS）；wikilink 点击按 index 的 resolved_path 打开，未解析链接确认后在源目录/根创建并打开；反向链接/出链/标签面板随索引刷新。
- 关系图谱：零依赖 Canvas 力导向布局（确定性初始位置、弹簧-斥力迭代、DPR 适配、拖拽/背景平移/滚轮缩放、搜索过滤、附件/孤立节点/局部 1-hop、节点 hover tooltip 与点击跳转笔记、未解析链接列表创建）。配色兼容浅/深色主题。

## 5. 多客户端登录与安全（FR-3）

- **账号**：每用户独立账号；首批口令 + 6 位 TOTP（复用 `file-drive` 的会话密钥、HMAC cookie、CSRF、失败限速、TOTP 重放计数与审计实现），预留 OIDC / passkey / 2FA。
- **会话**：Web 使用 HttpOnly/SameSite/Secure cookie；桌面/移动用短期 access token + refresh token；设备列表与远程登出；TOTP 变更时吊销会话。
- **权限**：个人文件夹 ACL 隔离；后续共享/协作基于用户与角色模型扩展（飞书模块的本地账号与工作区形态可复用其 UI，但身份/权限面必须重新硬化）。
- **安全**：服务以最小权限运行并带 systemd 硬化；只绑定内网回源地址；HTTPS/HSTS 由边缘终结；凭据文件 0600 且路径/元数据可观测、值不进入日志。
- **E2EE**：首版不做；作为可选能力需同时解决多设备密钥恢复与云端预览/搜索/在线编辑的取舍。
- **审计**：登录、上传、下载、删除、恢复、远程登出写入审计；不记录文档内容与凭据值。

## 6. 服务端与部署

- 服务端优先沿用现有技术栈（Python 标准库 + 静态前端零构建）以复用 `office2019`、`feishu`、`file-drive` 代码；高并发同步 API 可按需引入更合适的服务层，但必须保持接口与判定行可验证。
- 部署：复用版本目录 + `current` 原子切换 + systemd 硬化 + 健康/静态验收 + 回滚模式；数据根与代码目录解耦。
- 网络：复用现有边缘（Caddy 双边缘 SNI）+ DNS/TLS 发布链；应用仅绑定内网回源地址。
- 可观测：`/healthz` 汇总服务、3FS 挂载、数据库与文档转换依赖状态；掉挂载 fail-closed。

## 7. 与现有模块的接入边界

详见 [module-reuse.md](module-reuse.md)。核心原则：

- **Office 2019** 提供文档编辑 UI 与基础格式导入导出，不负责身份/同步；OpenDocs 包在它外面的文档服务与同步层里。
- **飞书网页复刻** 提供工作区视图、本地账号形态与文档块级合并/冲突提示；其单 JSON、无 SSO/细粒度权限、单进程广播等边界不得直接当作生产实现，需替换为 OpenDocs 的账号/权限/存储层。
- **云盘 file-drive** 提供 3FS 存储读写、原子上传、Range、回收站、TOTP 认证与审计模式；扩展到多用户、同步协议与版本管理。
- **feishu-clone / wechat-clone** 仅作交互与“本机只读同步到网页”的参考；不把它们当代码依赖阻塞首批交付。

## 8. 验收与证据

每个里程碑必须以可复跑的判定行验收（示例，待实现后填写真实结果）：

- 同步：两台客户端双向同步、离线补齐、断点续传、冲突副本、临时文件过滤。
- 编辑：DOCX 新建/编辑/保存/重开往返；DOC 转换保留原件；版本可回滚。
- 登录：双端登录互相同步、远程登出失效、越权访问被拒、限速/TOTP 重放被拒。
- 导出：完整导出包不依赖 OpenDocs 可读，并可再导入还原。
- 存储：3FS 掉挂载 fail-closed；临时文件 + fsync + rename 原子写回读校验。
