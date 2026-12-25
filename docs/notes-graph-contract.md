# OpenDocs 笔记 / Wikilink / 关系图谱契约（v1）

目标：在 OpenDocs 个人文件夹（3FS 同步）上补齐 Obsidian 式 Markdown 笔记、`[[wikilink]]` 超链接跳转、反向链接与关系图谱；复用 Obsidian 全平台复刻（`/path/to/obsidian/web/js/{graph,markdown,model}.js`）的语义/交互口径，但不直接依赖其浏览器模块。

## 1. 后端 `opendocs/notes.py`（席位 N）

```python
class NotesError(Exception):
    def __init__(self, status: int, code: str, message: str = ""): ...

class NotesService:
    def __init__(self, store, *, cache_size: int = 16): ...
    def build_index(self, user_id: str) -> dict: ...
```

- 数据源：`store.manifest(user_id)` 的 live entries + `store.read_content(user_id, path)`；只读；不改 store/3FS。缓存按 manifest 指纹（entries 的 file_id/current_version_id/sha256/size）失效，线程安全，LRU（多用户隔离）。
- 笔记文件：扩展名 `.md` / `.markdown`（不区分大小写）；其余 live 文件作为附件候选（仅在链接解析到或作为 embed 目标时进入 graph.nodes）。
- 解析（在去掉 frontmatter、fenced code ```/~~~、inline code 后）：
  - Wikilink：`[[target#heading|alias]]`、`![[embed]]`、`[[target#^block]]`；`target` 可空表示自链接。
  - Markdown 链接/图片：`[text](url)` / `![alt](url)`；忽略 `http(s):`、`mailto:`、`data:`、纯 `#anchor`；URL 先 `urllib.parse.unquote`，去 query/fragment；本地 .md 链接计入；图片/附件链接按 embed 处理。
  - 解析顺序：① 相对源笔记目录路径（有扩展或无扩展补 `.md/.markdown`）② 从根路径（同样补扩展）③ 按 basename（无扩展去匹配 notes，保留扩展匹配附件；大小写不敏感；多候选优先同目录，再短路径字母序）④ 别名字符串匹配笔记。
  - 未解析链接进入 `unresolved`，不进入 graph.nodes/edges。
  - Frontmatter：简化 YAML（`title`、`aliases`/`alias`、`tags` 支持 inline `[a, b]` 与块列表 `- a`），去掉引号；标题优先级：frontmatter title > 首个 `# ` 标题 > 文件名去扩展。
  - Tags：frontmatter tags + 正文 `#tag`（前为行首或空白、非标题 `# `、支持中文/数字/`_/-//`）。
- 返回 JSON（`/api/v1/notes/index` 直接返回）：

```json
{
  "version": 1,
  "stats": {"notes": 2, "attachments": 1, "edges": 3, "unresolved": 1, "backlinks": 3},
  "notes": [{
    "path": "notes/a.md", "title": "A", "aliases": ["AA"], "tags": ["tag"],
    "size": 123, "sha256": "…", "version_id": "…", "created_at": "…", "updated_at": "…",
    "outgoing": [{"target": "b", "raw": "[[b]]", "resolved_path": "notes/b.md",
                  "kind": "note|attachment|null", "heading": "", "block": "",
                  "alias": "B", "embed": false}],
    "unresolved": [{"target": "missing", "raw": "[[missing]]", "heading": "", "block": "", "alias": "", "embed": false}],
    "backlinks": [{"from": "notes/b.md", "from_title": "B", "alias": "A", "heading": "", "embed": false}]
  }],
  "graph": {
    "nodes": [
      {"id": "notes/a.md", "path": "notes/a.md", "title": "A", "kind": "note", "tags": ["tag"], "aliases": ["AA"], "degree": 2, "size": 123},
      {"id": "img.png", "path": "img.png", "title": "img.png", "kind": "attachment", "tags": [], "aliases": [], "degree": 1, "size": 10}
    ],
    "edges": [
      {"source": "notes/a.md", "target": "notes/b.md", "kind": "note", "embed": false, "alias": "", "heading": ""}
    ]
  },
  "unresolved": [{"from": "notes/a.md", "from_title": "A", "target": "missing", "raw": "[[missing]]", "heading": "", "block": "", "alias": "", "embed": false}]
}
```

- `outgoing` 可按出现顺序保留（相同的 target/raw/heading/alias/embed 可去重）；`graph.edges` 按 `(source,target)` 去重（保留首条元数据）；`degree` 按 graph.edges 的无向计数；`backlinks` 去重 `(from,heading,alias,embed)`。
- 排序：notes 按 path 升序；nodes 按 path 升序；edges 按 (source,target)；unresolved 按 (from,target)。
- 测试 `opendocs/tests/test_notes.py` 覆盖以上规则（含中文文件名、别名、相对路径、`.md` 省略扩展、embed/附件、未解析、frontmatter/tags、代码块忽略、缓存失效/多用户隔离、backlinks、graph degree）。

## 2. HTTP API（主代理 `app.py`）

- `GET /api/v1/notes/index`（需认证，Bearer 或 Cookie；Cookie 写操作才需 CSRF）→ 直接返回 `NotesService.build_index(user_id)`。
- 笔记读取/编辑/新建复用现有文件 API：
  - 读取：`GET /api/v1/files/download?path=<urlencoded>`；元数据：`GET /api/v1/files/meta?path=`；版本：`GET /api/v1/files/versions?path=`。
  - 保存：`PUT /api/v1/files/upload?path=<urlencoded>` body=UTF-8 文本，Header `X-OpenDocs-Base-Version: <current_version_id>`（新建不传）；409 冲突时提示冲突不覆盖。
  - 新建笔记：`PUT /api/v1/files/upload?path=<target>.md`（内容可空）；若用户点未解析链接，默认在链接目标原相对位置创建（无 `/` 时创建在根；已有 `.md` 后缀不重复追加）。
  - 删除/移动/回收站复用现有 files 接口。

## 3. Web 客户端 `opendocs/web/`（席位 W）

只改 `opendocs/web/**`（含 index.html/app.js/style.css 或新增 notes.js；零依赖零构建零 CDN；不碰后端/其他目录/push）。严格用 `textContent`/转义防 XSS，不把 token 存 localStorage；沿用现有 cookie 会话 + `X-CSRF-Token`（app.js 已有 request/state.csrf/notify 机制）。

必需功能：
1. **入口**：顶部/文件区可见「笔记」「图谱」入口（按钮或视图切换），文件列表中 `.md/.markdown` 行有「打开笔记」入口；返回文件视图不丢登录态。保持现有文件/Word/设备/主题功能与静态检查通过。
2. **笔记视图**：
   - 左侧笔记列表（按标题/路径搜索过滤、新建笔记按钮）；点击打开笔记。
   - 中间渲染 Markdown（安全：先转义 HTML，再渲染标题/段落/粗斜体/行内与围栏代码/列表/引用/水平线/链接/图片/换行；`[[target|alias]]`、`[[target#heading]]`、`![[embed]]` 渲染为可点击链接；外部链接安全 target=_blank；附件图片链接显示可点击/图片预览需安全 URL）。
   - **超链接跳转**：点击 wikilink / 本地 md 链接 → 按 `/api/v1/notes/index` 的 `outgoing.resolved_path` 打开目标笔记；若无解析结果，弹确认后按规则创建新 `.md` 文件并打开；`#heading` 可尝试滚动到对应标题；`![[attachment]]` 跳转/提示下载；所有链接点击不能触发页面跳走丢失会话。顶部提供“编辑/预览”切换；编辑为 textarea，保存按钮（含 base_version，409 冲突提示并重新加载元数据/冲突不覆盖）；新建笔记（输入名称，保存 `.md`）。
   - 右侧/下方显示当前笔记的 **反向链接**（backlinks，点击跳转来源笔记）、**出链**（outgoing，含未解析状态）、标签；显示当前内容来源路径与版本提示。
   - 笔记保存成功后刷新 index 与列表/反向链接（并发出请求）。
3. **左侧笔记列表排序（Obsidian 风格）**：
   - 搜索框右侧排序按钮弹出菜单（分组+勾选）：文件名 (A-Z)、文件名 (Z-A)、编辑时间 (从新到旧，默认)、编辑时间 (从旧到新)、创建时间 (从新到旧)、创建时间 (从旧到新)。
   - 文件名按标题用 `localeCompare('zh-CN', {numeric:true, sensitivity:'base'})` 排序；时间按 ISO 8601 字符串排序（新→旧或旧→新），相等时以标题/路径升序作稳定 tie-break。
   - 选择写入同名 Cookie `opendocs_notes_sort`（Path=/; Max-Age=1y; SameSite=Lax）并在刷新/重开后恢复；不得使用 localStorage/sessionStorage（Web 静态门禁止）。
4. **图谱视图**：
   - 从 `/api/v1/notes/index` 的 `graph` 渲染关系图谱（Canvas 优先，或 SVG）：确定性/稳定力导向布局，节点大小按 degree、颜色按 kind/标签/分组，显示边；支持鼠标拖动节点、滚轮缩放、拖背景平移、点击节点跳转到对应笔记（打开笔记视图；附件节点提示/打开文件）；悬停高亮节点与相邻边/显示标题。
   - 工具栏：搜索过滤（节点标题/路径/标签/`tag:`/`path:`）、显示/隐藏附件（kind=attachment，Obsidian `showAttachments` 默认关）、显示/隐藏未解析幽灵节点（由 `index.unresolved` 合成虚线节点/边，Obsidian `hideUnresolved=false` 默认开，点击创建笔记）、显示/隐藏孤立节点（Obsidian 默认开）、箭头开关（Obsidian `showArrow` 默认关）、局部/全局（局部仅当前笔记 1-hop 邻居）、重置视图；统计 notes/edges/unresolved；未解析链接列表（汇总+可点击创建/跳转）。
   - 空状态（无笔记）提示新建第一篇笔记；图谱自适应尺寸/resize；适配深色主题；避免内存泄漏（重复切换/刷新时重建/清理旧监听与 RAF）。
   - 大数据集（Obsidian 库导入，>1000 节点）：力导向斥力使用空间网格局部计算，低缩放时仅显示高连接度节点标签（放大后增加）；节点/边绘制与命中测试保持 O(n+e)。
5. 静态检查：`node --check opendocs/web/app.js`（及新增 js）；`python3 opendocs/web/static_check.py` 通过（如新增 id/endpoint 需同步其规则且不削弱既有检查）；补充针对笔记/图谱的静态自测（若 static_check 支持）。
6. 完成后返回一行 `DONE web-notes tests=PASS` 或 `FAIL web-notes reason=...`。
