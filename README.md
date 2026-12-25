# OpenDocs（开放文档）

> 反锁定、本地优先的文档与同步工具（**规划中**）。

OpenDocs 对标 **Obsidian** 的本地优先与数据自由、**飞书 / 钉钉** 的多端同步与账号体系、**WPS / Office** 的 doc/docx 文档能力。核心承诺是**数据属于用户**：本地保留完整副本，云端只是同步、备份与中转层，格式开放，导出无损，存储可替换。

**当前状态**：规划 / 设计阶段。本仓目前只有规划文档，尚无产品代码、客户端安装包或线上服务。各项能力实现后以可复现的验证判定行为准，不把“设计完成”当作“已交付”。

- 文档站：<https://docs.ai4everyone.top/projects/opensource/software/open-docs.html>
- GitLab：<https://gitlab.miaochunhui.cn/mch/opendocs>
- GitHub：<https://github.com/miaochunhui/opendocs>

## 目标功能（首批）

1. **本地打开的文件自动同步到云端个人文件夹**
   - 监听同步目录；对打开过的文件提供“加入同步”入口（文件关联 / 最近文档 / 右键“同步到云盘”）。
   - 变更自动增量上传，其他设备自动拉取；忽略 `~$*.docx`、`.tmp`、隐藏文件；适配 Office 临时文件 + 原子重命名保存。
   - 分块去重、断点续传、重命名/移动不重传；双端离线冲突保留冲突副本与版本历史。
2. **支持编辑 doc、docx**
   - 优先复用仓内现成的 **Office 2019 网页版** Word 模块，完成 `.docx` 基础导入/导出与编辑保存。
   - `.doc` 先转换为 `.docx` 再编辑，原文件保留；始终原样保存用户原始 docx 字节与历史版本。
   - 复杂 Office 对象（宏、修订、域、SmartArt、复杂版式）不承诺逐对象无损往返；高保真场景保留“本地 Word/WPS 编辑 + 同步”回退路径，并按需评估 OnlyOffice / Collabora。
3. **多客户端登录与同步**
   - 桌面、移动与 Web 同一账号登录，设备列表、远程登出、离线编辑联网合并。
   - 账号体系参考云盘的口令 + TOTP 加固方式与飞书的本地账号/工作区形态；后续补 passkey / 2FA / 可选端到端加密。
4. **数据自由与可迁移**
   - 开放格式（Markdown / JSON / SQLite + 原始附件），一键完整导出与导入，包含目录结构、附件与版本历史。
   - 云端可替换（托管云 / S3 兼容 / WebDAV / 自托管），账号与存储解耦。

## 用户数据放在 3FS

- 云端个人文件夹的用户数据（原文件、附件、版本对象、回收站）落在 **3FS**：`<storage-mount>`（<server-host> 上挂载为 `fuse.hf3fs`，source `hf3fs.research3fs`）。
- 现有云盘（`mch/web` 的 `ops/file-drive/`）已验证该 3FS 挂载的原子落盘路径（临时文件 + `fsync` + `rename`，1 MiB 随机写/fsync/rename/读回 PASS），OpenDocs 复用这一存储与安全模式。
- 3FS 只是**云端存储层**；每台设备保留完整本地副本，离线可用。客户端不直接依赖挂载 3FS，而是通过同步 API 访问个人文件夹；3FS 掉挂载时写操作 fail-closed，不回落到本地根盘。

## 复用现有模块

原则：**不重复造 UI、存储与认证轮子**，在已有模块上补齐 OpenDocs 缺的身份、权限、版本与同步层。详细差异与接入方案见 [docs/module-reuse.md](docs/module-reuse.md)。

| 现成模块 | 来源（`mch/web`） | 复用内容 | 需补齐的缺口 |
| --- | --- | --- | --- |
| Office 2019 网页版 | `oss-alternatives/apps/office2019/` | Word/Excel/PPT 等零构建前端、文档 CRUD、DOCX/XLSX/PPTX 基础导入导出、PWA 壳 | 无账号/权限、无实时协作、复杂对象不保证往返 |
| 飞书网页复刻 | `oss-alternatives/apps/feishu/` | 工作区壳与消息/通讯录/云文档/日历/会议视图、本地账号形态、文档块级合并与冲突提示、HTML 清洗 | 无 SSO/MFA/细粒度权限、单进程广播、非 CRDT |
| 云盘（file-drive） | `ops/file-drive/` | 3FS/NFS/ZFS 存储抽象、原子上传、Range 下载、zip、回收站、TOTP 会话、CSRF、限速、审计、路径 jail | 单账号、仅 Web、无同步协议/版本/冲突副本 |
| feishu-clone / wechat-clone | `v8/feishu-clone.html`、`v8/wechat-clone.html` | 桌面 IM 交互与“本机只读采集 + 网页展示”参考 | 外置/演示页，仓内无可直接依赖的模块；仅作交互参考 |

## 文档

- [docs/requirements.md](docs/requirements.md)：首批功能需求、边界与验收口径。
- [docs/architecture.md](docs/architecture.md)：本地优先架构、3FS 数据布局、同步/编辑/登录/安全设计。
- [docs/module-reuse.md](docs/module-reuse.md)：现有模块能力、缺口与接入方案。

## 迭代方向

- **M0**：规划文档与模块复用审计（当前）。
- **M1**：3FS 个人文件夹服务、多用户认证、同步 API、桌面端目录监听与增量同步。
- **M2**：接入 Office 2019 Word 模块编辑 docx、doc 转换、版本历史与预览。
- **M3**：飞书工作区视图接入、移动端/Web 客户端、共享与实时协作。

## 边界

- 首批不做 IM / 审批 / 日历等完整组织协同套件，不做自研 docx 排版与公式计算引擎，不做全盘任意文件监听。
- 独立项目，与 Obsidian、飞书/钉钉、WPS/Microsoft Office 均无关联、无授权；相关名称仅作事实性描述。
