# OpenDocs 落地实现规范（v1，2026-12-25）

本规范是并行实现的唯一接口契约。代码放 `/path/to/opendocs`，Python 3.14 / stdlib only（前端零构建、零 CDN）。所有模块通过 `opendocs.*` 导入；测试命令在仓库根执行 `python3 -m unittest discover -s opendocs/tests -v`（客户端测试在 `client/tests`）。

## 1. 目录与写集

```
opendocs/
  __init__.py, common.py          # 已由主代理完成，勿改
  auth.py                         # 席位 A
  admin.py                        # 席位 A
  storage.py                      # 席位 B（物理 3FS 存储层）
  store.py                        # 席位 C（元数据/版本/回收站/同步事件/导出）
  office_bridge.py                # 席位 D（Office 2019 Word 集成 + 桥接）
  vendor/office2019/              # 席位 D（从 mch/web 复制并按规范改造）
  app.py                          # 主代理（HTTP API/静态/装配）
  web/                            # 席位 F（OpenDocs Web 客户端）
  tests/test_auth.py              # 席位 A
  tests/test_storage.py           # 席位 B
  tests/test_store.py             # 席位 C
  tests/test_office.py            # 席位 D
  tests/test_api_e2e.py           # 主代理
deploy/                           # 主代理
client/                           # 席位 E（桌面同步 CLI + 测试）
```

禁止修改他人写集；禁止改 `tests/` 之外已有测试；不联网、不装依赖、不 push。

## 2. 通用约定

- 所有错误类型携带 `.status`（int）、`.code`（str）、`.message`（str）。
- 路径一律经 `common.safe_rel_path()` 校验；空字符串表示个人文件夹根。
- 时间使用 `common.now_iso()`（UTC ISO `YYYY-MM-DDTHH:MM:SSZ`）；ID 用 `common.new_id()`（32 位 hex）。
- 内容寻址：块 `sha256` 为 64 位小写 hex；整文件 `sha256` 同样。
- SQLite：使用 `common.connect_db(path)`；表建立用 `CREATE TABLE IF NOT EXISTS`；写事务用 `BEGIN IMMEDIATE`。
- 凭据/口令/OTP/token 不写日志、不进异常消息、不出现在响应中（登录响应里的 token 除外）。

## 3. 席位 A：`opendocs/auth.py` + `opendocs/admin.py`

### 3.1 数据表（库路径由构造参数传入，如 `<data_root>/opendocs.sqlite3`）

- `users(id TEXT PK, username TEXT UNIQUE COLLATE NOCASE, password_hash TEXT, is_admin INTEGER, totp_enabled INTEGER DEFAULT 0, totp_secret TEXT, totp_pending_secret TEXT, totp_last_counter INTEGER DEFAULT -1, created_at TEXT, updated_at TEXT)`
- `devices(id TEXT PK, user_id TEXT, name TEXT, platform TEXT, client TEXT, created_at TEXT, last_seen_at TEXT, revoked_at TEXT)`
- `sessions(id TEXT PK, user_id TEXT, device_id TEXT, token_hash TEXT UNIQUE, refresh_hash TEXT UNIQUE, csrf_token TEXT, created_at TEXT, expires_at TEXT, refresh_expires_at TEXT, revoked_at TEXT)`
- `login_failures(username TEXT, ip TEXT, at REAL)`（保留 1 小时用于限速）

口令：PBKDF2-HMAC-SHA256，随机 16 字节 salt，迭代 ≥ 200000，存 `pbkdf2_sha256$<iters>$<salt_hex>$<hash_hex>`；比较用 `hmac.compare_digest`。TOTP：RFC 6238 SHA1 / 6 位 / 30 秒 / 容差 ±1 步；base32 secret（无 padding 大写）；重放保护记录 `totp_last_counter`（counter 必须 > 上次）。`otpauth_uri = otpauth://totp/OpenDocs:<username>?secret=<secret>&issuer=OpenDocs&algorithm=SHA1&digits=6&period=30`。

### 3.2 `AuthService` 接口（位置参数/关键字按此实现）

```python
class AuthError(Exception):
    def __init__(self, status: int, code: str, message: str = ""): ...

class AuthService:
    def __init__(self, db_path: str, *, session_ttl: int = 7*86400, access_ttl: int = 3600,
                 max_failures: int = 5, failure_window: int = 300, now=None): ...
    def create_user(self, username: str, password: str, *, is_admin: bool = False) -> dict
        # 返回 {id, username, is_admin, totp_enabled, created_at}；用户名 3-32 位 [A-Za-z0-9_.-]；口令 >= 8；重名 -> AuthError(409,'user_exists')
    def set_password(self, user_id: str, password: str) -> None
    def get_user(self, user_id: str) -> dict | None
    def get_user_by_name(self, username: str) -> dict | None
    def list_users(self) -> list[dict]
    def setup_totp(self, user_id: str, account_label: str | None = None) -> dict  # {secret, otpauth_uri}
    def enable_totp(self, user_id: str, code: str) -> bool   # code 不匹配 -> AuthError(400,'totp_invalid')
    def disable_totp(self, user_id: str) -> bool
    def login(self, username: str, password: str, *, totp: str | None = None,
              device_name: str = "", platform: str = "", client: str = "web", ip: str = "") -> dict
        # 成功: {user, device, access_token, refresh_token, csrf_token, expires_at}
        # 失败: 401 invalid_credentials / 429 rate_limited / 401 totp_required / 401 totp_invalid
        # 每次成功登录创建新 device（名默认 client 或 'device'）和 session；token 随机 urlsafe(32)，DB 只存 sha256
    def authenticate(self, token: str) -> dict
        # 支持 access_token 或 refresh？只接受 access_token；返回 {user, session:{id,device_id,csrf_token,expires_at}, device}；过期/吊销 -> AuthError(401,'invalid_token')
        # 同时更新 device.last_seen_at
    def authenticate_refresh(self, refresh_token: str) -> dict  # 返回同 authenticate 结构（session）
    def refresh(self, refresh_token: str) -> dict  # 轮换：旧 refresh 失效，返回 {access_token, refresh_token, csrf_token, expires_at}
    def logout(self, token: str) -> None  # 吊销该 token 所属 session（幂等）
    def logout_device(self, user_id: str, device_id: str) -> bool  # 吊销设备及其全部 session；返回是否找到
    def list_devices(self, user_id: str) -> list[dict]  # 每项 {id,name,platform,client,created_at,last_seen_at,revoked_at,active}
    def rename_device(self, user_id: str, device_id: str, name: str) -> dict
    def change_password(self, user_id: str, old_password: str, new_password: str) -> None  # 旧口令错 -> 401 invalid_credentials；成功后吊销该用户其他 session? 保留当前由调用方决定；简单实现：吊销全部 session
    def cleanup_expired(self) -> int
    def verify_password(self, user_id: str, password: str) -> bool
```

- `admin.py`：`python3 -m opendocs.admin --db <path> --secret <path> create-user --username U --password-stdin|--password P [--admin]`、`list-users`、`set-password`、`setup-totp`（输出 secret+otpauth URI）、`disable-totp`、`delete-user`（危险，仅显式 `--yes`）。`--secret` 可忽略但保留参数兼容；口令不打印。
- 测试 `opendocs/tests/test_auth.py` 覆盖：创建/重名/弱口令、登录/登出、refresh 轮换、过期、失败限速、TOTP  enrolling/enable/login/replay、设备列表/吊销、改密后旧 token 失效、token 不在 DB 明文。可用 `now` 注入或 `--` 不依赖真实 sleep。

## 4. 席位 B：`opendocs/storage.py`

```python
class StorageError(Exception):
    def __init__(self, status: int, code: str, message: str = ""): ...

class StorageBackend:
    def __init__(self, root: str, *, require_mount: bool = False,
                 expect_fstype: str | None = None, expect_source: str | None = None): ...
    def health(self) -> dict  # {ok:bool, root, mounted:bool|None, fstype, source, reason?}
    def check_ready(self) -> None  # 不满足 -> StorageError(503,'storage_unavailable', reason)
    def _user_dir(self, user_id: str) -> str  # 校验 user_id 仅 [a-f0-9]{16,64} 或安全字母数字下划线，防穿越
    def write_block(self, user_id: str, sha256: str, data: bytes) -> dict  # 校验 sha；写 <root>/users/<uid>/blocks/<aa>/<sha>；已存在且哈希正确则返回 {sha256,size,existed:True}；原子写；上限 8MiB -> 413 block_too_large
    def read_block(self, user_id: str, sha256: str) -> bytes  # 不存在 -> 404 block_not_found
    def block_size(self, user_id: str, sha256: str) -> int | None
    def block_exists(self, user_id: str, sha256: str) -> bool
    def write_user_file(self, user_id: str, rel: str, data: bytes) -> str  # 物理辅助（export 等），路径 jail
    def read_user_file(self, user_id: str, rel: str) -> bytes
    def delete_block(self, user_id: str, sha256: str) -> bool
    def blocks_used(self, user_id: str) -> tuple[int, int]  # (数量, 字节)
    def temp_dir(self, user_id: str, prefix: str = "tmp") -> str  # <root>/users/<uid>/.tmp/<prefix>-... ，创建 0700
```

- 挂载检查：读 `/proc/self/mountinfo`，找到包含 `root` 的最长挂载点；`fstype`/`source` 与期望不符（若提供）或未挂载（`require_mount=True` 且挂载点为 `/` 或不在 mountinfo）→ `health.ok=False` / `check_ready` 抛 503。写操作前调用 `check_ready`（fail-closed）。测试用临时目录 + `require_mount=False`。
- 路径安全：块路径只由 user_id + 校验过的 sha 组成；`write_user_file/read_user_file` 用 `safe_rel_path` + realpath 前缀校验，拒绝 symlink 穿越。
- 测试 `tests/test_storage.py`：块写读/幂等/哈希不符/超限、路径穿越拒绝、原子写无残留、挂载失败 fail-closed（构造 fake mountinfo 或 `require_mount=True` + 临时目录触发不可用）、并发写同一块、user 隔离。

## 5. 席位 C：`opendocs/store.py`

```python
class StoreError(Exception):
    def __init__(self, status: int, code: str, message: str = ""): ...

class FileStore:
    def __init__(self, db_path: str, backend: StorageBackend, *, trash_retention_days: int = 30, now=None): ...
    # 表：files, versions, blocks_meta, sync_events, user_counters, office_docs?（office 表由 D 建，勿冲突）
    # files: id PK, user_id, path, kind('file'|'folder'), size, sha256, current_version_id,
    #        deleted_at TEXT NULL, trash_batch TEXT NULL, created_at, updated_at, UNIQUE(user_id,path) 仅 live 由应用逻辑保证（用部分索引 WHERE deleted_at IS NULL）
    # versions: id PK, user_id, file_id, seq INTEGER, sha256, size, blocks_json, source, device_id, created_at
    # sync_events: gen INTEGER (用户内单调), user_id, path, action('upsert'|'delete'), kind, file_id, version_id, sha256, size, created_at, PRIMARY KEY(user_id, gen)
    # user_counters: user_id PK, gen INTEGER
    def list_dir(self, user_id: str, path: str = "") -> list[dict]  # 直接子项（folder/file），排序 folder 先再 name；path 不存在/是文件 -> StoreError(404/400)
    def stat(self, user_id: str, path: str) -> dict
    def get_file_by_path(self, user_id: str, path: str, *, include_deleted: bool = False) -> dict | None
    def mkdir(self, user_id: str, path: str) -> dict  # 自动创建父目录；已存在 folder 幂等返回；路径是 file -> 409 path_conflict
    def create_file_version(self, user_id: str, path: str, *, blocks: list[dict], size: int, sha256: str,
                            device_id: str = "", source: str = "sync", base_version_id: str | None = None,
                            allow_conflict: bool = True) -> dict
        # blocks: [{"sha256":..., "size":...}]；校验 sha256 格式/blocks 存在/总大小匹配/整文件 sha 匹配（重算拼接哈希，小文件可接受）
        # 自动 mkdir -p 父目录
        # 情况：
        #   live file 存在：
        #     若 base_version_id == current_version_id 或 (base_version_id is None 且 force_new 不适用于默认？)
        #       -> 约定：base_version_id 必须显式等于 current_version_id 才允许覆盖；None 视为“新建/未基于当前版本”：
        #          若文件已存在且 sha 相同 -> 返回 {"status":"unchanged","file":..., "version":...}
        #          否则视为冲突（见下）
        #     冲突：若 allow_conflict=True -> 生成冲突副本路径 `<stem> (conflict <device_id[:8] or 'remote'> <UTC YYYYMMDD-HHMMSS>).<ext>`（无扩展名则不加点；重名追加 -2），
        #           为副本创建新 file + version，返回 {"status":"conflict","conflict_path":..., "file":<冲突副本 file>, "version":..., "current_version_id":...}
        #           若 allow_conflict=False -> StoreError(409,'conflict', ...)
        #   live path 不存在（从未创建或已进回收站）：创建新 file + version -> {"status":"committed","file":...,"version":...}
        #   sha 与当前相同且 base 匹配 -> {"status":"unchanged","file":current,"version":current_version}
        # 每次 new version 更新 files 当前字段、写 sync_events upsert（父目录新建也写 folder upsert 事件）
    def read_content(self, user_id: str, path: str, *, version_id: str | None = None,
                     start: int = 0, end: int | None = None) -> bytes  # 按 blocks 拼接；支持 Range [start,end)；越界 clamp；版本不属于该文件/不存在 -> 404/400
    def version_meta(self, user_id: str, path: str, version_id: str | None = None) -> dict
    def list_versions(self, user_id: str, path: str) -> list[dict]  # 新到旧；{id,seq,sha256,size,source,device_id,created_at,current}
    def restore_version(self, user_id: str, path: str, version_id: str, *, device_id: str = "") -> dict  # 用旧版本 blocks 建新版本(status committed)
    def upload_simple(self, user_id: str, path: str, data: bytes, *, device_id: str = "", source: str = "web",
                      base_version_id: str | None = None) -> dict  # 内部 common.chunk_bytes 分块 + backend.write_block + create_file_version
    def move(self, user_id: str, from_path: str, to_path: str) -> dict  # 文件或目录；目标存在 -> 409 destination_exists；自动建目标父目录；更新 path（含后代）；写 delete 旧 + upsert 新事件；返回 {"moved":[{"from":..,"to":..}]}
    def delete_path(self, user_id: str, path: str) -> dict  # 逻辑删除（文件夹连同后代），共享 trash_batch；写 delete 事件；返回 {"deleted":[paths], "batch_id":...}
    def list_trash(self, user_id: str) -> list[dict]  # 每项 {id, path, name, kind, size, deleted_at, batch_id, restorable}
    def restore_trash(self, user_id: str, *, batch_id: str | None = None, path: str | None = None) -> dict  # 恢复批次/单项；冲突路径自动改 `<stem> (restored <YYYYMMDD-HHMMSS>)`；写 upsert 事件；返回 {"restored":[{"from":old,"to":new}]}
    def purge_trash(self, user_id: str, *, batch_id: str | None = None, all: bool = False) -> dict  # 删 files/versions（阻断仍被其它 live/版本引用的块）；返回 {"purged": N}
    def list_changes(self, user_id: str, since: int = 0) -> dict  # {"cursor": latest_gen, "changes":[...按 gen 升序...]}；since 大于 latest 按 latest 处理
    def manifest(self, user_id: str) -> dict  # {"cursor":..., "entries":[{file_id,path,name,kind,current_version_id,sha256,size,updated_at}]} 仅 live，folder+file
    def export_zip(self, user_id: str) -> bytes  # zip: files/<path> 当前内容 + history/<path>/<version_id>.bin + manifest.json（含 entries/versions）；不包含 trash
    def usage(self, user_id: str) -> dict  # {"files":N,"folders":N,"versions":N,"bytes":...}
    def gc_blocks(self, user_id: str) -> int  # 可选：清未引用块
```

- 事件 `gen` 每个用户从 1 递增；`cursor` = 最新 gen。文件版本创建、move、delete、restore、mkdir 都要产生事件。冲突副本本身也产生 upsert 事件。
- 测试 `tests/test_store.py`：覆盖上传/版本/去重/不变提交、冲突副本、Range、恢复旧版本、mkdir/list/stat/move/delete/trash restore/purge、export 内容、changes/manifest 增量、多用户隔离、删除后重建路径、文件名冲突命名、并发 commit（线程）不产生重复 live path。用临时目录 + `StorageBackend(tmp, require_mount=False)`。

## 6. 席位 D：`opendocs/office_bridge.py` + `opendocs/vendor/office2019/`

- 从 `mch/web` 复制到 `opendocs/vendor/office2019/`：
  - `office_formats.py`
  - `web/` 全部静态资源（`index.html`、`css/`、`js/`、`icons/`、`seed/`、`manifest.webmanifest`、`sw.js`）
  - 不要复制 `server.py`/tests/tools（除非需要参考）。
- 对 vendor `web/js/core/api.js` 最小改造：所有 `/api/...` 请求改到 `/office-api/...`（常量 `API_BASE='/office-api'`），以免与 OpenDocs API 冲突；`main.js` 里 service worker 注册与 `/api/health` 文案可改到 `/office-api/`；保证 Word 模块仍可加载（`#/word/<id>` 路由）。
- `office_formats.py` 依赖 `soffice`（PATH 或环境变量 `OPEN_DOCS_SOFFICE`）；本机（<dev-host>）无 soffice，<server-host> 有 `/usr/bin/soffice`。转换失败须抛清晰错误；测试在无 soffice 时对真实转换用例 `skipUnless`，核心用 monkeypatch 测试；主代理会在 <server-host> 跑真实转换验证。
- `OfficeService(db_path: str, store: FileStore, vendor_dir: str, *, soffice: str | None = None, now=None)`：

```python
class OfficeError(Exception):
    def __init__(self, status: int, code: str, message: str = ""): ...

# 表（自建）：office_docs(id TEXT PK, user_id TEXT, kind TEXT, name TEXT, payload_json TEXT, file_id TEXT NULL,
#                        file_path TEXT NULL, base_version_id TEXT NULL, created_at TEXT, updated_at TEXT)
class OfficeService:
    def __init__(self, db_path: str, store: FileStore, vendor_dir: str, *, soffice: str | None = None,
                 max_payload_bytes: int = 4*1024*1024, max_docs_per_user: int = 500, now=None): ...
    def list_docs(self, user_id: str, kind: str | None = None) -> list[dict]  # meta: {id,kind,name,created_at,updated_at,size,file_path,linked}
    def create_doc(self, user_id: str, kind: str, name: str, payload: dict | None = None) -> dict  # 返回 {document:{id,kind,name,created_at,updated_at,payload,...}}；kind 仅允许 'word'（本产品首版）
    def get_doc(self, user_id: str, doc_id: str) -> dict  # {document}
    def update_doc(self, user_id: str, doc_id: str, *, name: str | None = None, payload: dict | None = None) -> dict
        # 更新 payload/name；若 doc 已关联 file_path（linked）：
        #   调用 office_formats.export_docx(payload) 导出 bytes；用 store 写新版本（先写 blocks 或 store.upload_simple，source='editor', device_id='web'，base_version_id=当前文件 current_version_id 若存在；如文件已被外部改则生成冲突副本不覆盖）→ 记录新 file_path（若冲突则更新链接到冲突副本路径？约定：更新 base_version_id/current_version_id 并保持 file_path 原路径仅在 committed/unchanged；冲突时把 doc.file_path 指向 conflict_path 并返回 document 加 conflict_path 字段）
        #   export 失败（无 soffice）-> OfficeError(503,'conversion_unavailable')，payload 仍已保存？约定：先保存 payload 到 DB，再导出；导出失败时返回错误但文档 payload 更新已提交。测试可断言。
    def delete_doc(self, user_id: str, doc_id: str) -> None  # 只删 office doc 记录，不动个人文件夹文件
    def duplicate_doc(self, user_id: str, doc_id: str) -> dict
    def open_file_for_edit(self, user_id: str, path: str, *, device_id: str = "web") -> dict
        # 仅支持 .docx（不区分大小写）和 .doc：
        #   读取文件 bytes（store.read_content）；.doc -> office_formats/converter 转 .docx（用 soffice --headless --convert-to docx），新 .docx 路径 = 同目录 `<stem>.docx`（若已存在则复用/若内容不同则加序号？约定：若不存在用 store.upload_simple 创建；若存在且是同一文件源可复用；为简单：若目标路径已存在，则用 `<stem>-converted.docx` 避免覆盖，原 .doc 保留）
        #   import_docx(docx_bytes) -> payload；创建 office_docs 记录（kind='word', name=basename(file_path), file_path=实际 docx 路径, file_id=对应 file.id, base_version_id=current version id）
        #   返回 {doc_id, kind:'word', file_path, converted: bool, office_url:'/office/#/word/<doc_id>'}
        # .docx 直接关联原路径（不新建）
    def create_blank_docx(self, user_id: str, path: str, *, device_id: str = "web") -> dict
        # path 必须 .docx 且不存在；生成默认 word payload（单页空正文）export_docx -> store 写新文件（用 store.upload_simple 或 blocks）-> 建 office doc 关联；返回同 open_file_for_edit
    def export_docx(self, user_id: str, doc_id: str) -> bytes
    def import_docx_file(self, user_id: str, filename: str, data: bytes) -> dict  # 解析 .docx 为 payload，创建未关联的 office doc（office-api /import 用）
    def convert_doc_to_docx(self, data: bytes, filename: str = "input.doc") -> bytes  # 用 soffice headless 转 docx；无 soffice -> OfficeError(503,'conversion_unavailable')
    # 供 app.py 使用：vendor 静态目录路径 vendor_dir = <repo>/opendocs/vendor/office2019
```

默认 word payload 结构参考 office2019 `web/js/apps/word.js` 的 `createPayload`（如 `{"schema":1,"pages":[{"body":"<p><br></p>","header":"","footer":""}],"page":{...},"view":"page","zoom":100,"settings":{...},"template":"blank"}`，请从源码确认）。
- 测试 `tests/test_office.py`：create/get/update/delete/duplicate；linked docx edit 用 monkeypatch `export_docx`/`import_docx`（无需 soffice）验证保存生成新版本、冲突副本；`.doc` 转换 mock；真实 soffice 转换/往返用例 `@unittest.skipUnless(shutil.which('soffice'), ...)`（本地跳过、<server-host> 实跑）。

## 7. HTTP API（主代理 `app.py` 实现，客户端/前端按此对接）

基座：`/api/v1`；JSON UTF-8；错误 `{"error": "<code>", "message": "..."}`。认证二选一：
- `Authorization: Bearer <access_token>`（CLI/桌面）；或
- Cookie `opendocs_session=<access_token>`（Web 登录设置 `HttpOnly; SameSite=Lax; Path=/`，HTTPS 时加 `Secure`）。Cookie 认证的 POST/PUT/DELETE/PATCH 必须带 `X-CSRF-Token`（否则 403 `csrf_failed`）。
除 `POST /api/v1/auth/login`、`POST /api/v1/auth/refresh`、`GET /api/v1/health`、`GET /api/v1/config` 外都需要认证。

- `POST /api/v1/auth/login` 请求 `{username,password,totp?,device_name?,platform?,client?}` → 200 `{user,device,access_token,refresh_token,csrf_token,expires_at}` + Set-Cookie；错误 401/429。
- `GET /api/v1/auth/me` → `{user, device, csrf_token}`。
- `POST /api/v1/auth/refresh` `{refresh_token}` → 200 `{access_token,refresh_token,csrf_token,expires_at}`。
- `POST /api/v1/auth/logout` → `{ok:true}`，清 cookie。
- `POST /api/v1/auth/totp/setup` → `{secret,otpauth_uri}`；`POST /api/v1/auth/totp/enable` `{code}` → `{ok:true,totp_enabled:true}`；`POST /api/v1/auth/password` `{old_password,new_password}` → `{ok:true}`。
- `GET /api/v1/devices` → `{devices:[...]}`；`DELETE /api/v1/devices/<device_id>` → `{ok:true, revoked:bool}`。
- `GET /api/v1/files?path=` → `{path, entries:[...]}`；`GET /api/v1/files/meta?path=` → `{entry}`。
- `POST /api/v1/files/mkdir` `{path}` → 201 `{entry}`。
- `PUT /api/v1/files/upload?path=P`（raw body；可选 `X-OpenDocs-Base-Version`）→ 201 `{status,file,version}` / 200 unchanged / 409 `{error:"conflict", conflict_path, file, version, current_version_id}`。
- `PUT /api/v1/blocks/<sha256>`（raw body）→ 201 `{sha256,size,existed}`；错误 400 hash_mismatch / 413 block_too_large。
- `POST /api/v1/files/commit` `{path,blocks:[{sha256,size}],size,sha256,base_version_id?,device_id?,source?}` → 201 committed / 200 unchanged / 409 conflict。
- `GET /api/v1/files/download?path=P[&version=ID]` → bytes，支持单段 `Range`（206/416），响应头 `Accept-Ranges: bytes`、`X-OpenDocs-Version`、`X-OpenDocs-Sha256`、`Content-Disposition: attachment; filename*=UTF-8''<quoted>`；HEAD 支持。
- `GET /api/v1/files/versions?path=P` → `{file, versions}`；`POST /api/v1/files/restore` `{path,version_id}` → 201 `{file,version}`。
- `POST /api/v1/files/move` `{from,to}` → 200 `{moved}`；`POST /api/v1/files/delete` `{path}` → 200 `{deleted,batch_id}`。
- `GET /api/v1/trash` → `{items}`；`POST /api/v1/trash/restore` `{batch_id?|path?}` → `{restored}`；`POST /api/v1/trash/purge` `{batch_id?|all?}` → `{purged}`。
- `GET /api/v1/export` → zip bytes（`Content-Disposition: attachment`）。
- `GET /api/v1/sync/changes?since=N` → `{cursor,changes}`；`GET /api/v1/sync/manifest` → `{cursor,entries}`。
- `GET /api/v1/health`（免认证）→ `{ok, version, storage:{ok, mounted, reason?}, time}`；`GET /api/v1/config`（免认证）→ `{version, max_upload_bytes, max_block_bytes, features:{office:true}}`。
- `POST /api/v1/docs/open` `{path}` → 200 `{doc_id,kind,file_path,converted,office_url}`；`POST /api/v1/docs/new` `{path}` → 201 同形。
- Office API（前缀 `/office-api`；`/office/` 静态由 app.py 服务 vendor web）：
  - `GET /office-api/health`、`GET /office-api/config`（免认证）
  - `GET /office-api/documents[?kind=word]`、`POST /office-api/documents`、`GET|PUT|DELETE /office-api/documents/<id>`、`POST /office-api/documents/<id>/duplicate`、`POST /office-api/import?kind=word`、`GET /office-api/documents/<id>/export?format=docx`（认证同 `/api/v1`，Office UI 用 cookie）。
  - 响应形状沿用 office2019：list `{documents,count}`；get/create/update/duplicate `{document}`；delete `{deleted,id}`；import `{document}`；export 二进制。

## 8. 席位 E：`client/opendocs_sync.py`（可执行 CLI）+ `client/opendocs_common.py`（可选）+ `client/tests/`

```bash
python3 -m client.opendocs_sync [--server URL] [--state-dir DIR] login --username U --password P [--totp CODE] [--device NAME]
python3 client/opendocs_sync.py ... status
python3 client/opendocs_sync.py ... sync --root DIR
python3 client/opendocs_sync.py ... watch --root DIR [--interval 1.0] [--once]
python3 client/opendocs_sync.py ... add FILE --root DIR   # 复制单个文件到同步根并立即同步（“本地打开的文件”入口）
python3 client/opendocs_sync.py ... export --out FILE.zip
python3 client/opendocs_sync.py ... logout
```
- 默认 `--server http://127.0.0.1:18100`；`--state-dir` 默认 `~/.config/opendocs`；state 文件 0600：`config.json`（server、access_token、refresh_token、device_id、username、user）与 `sync-<roothash>.json`（或并入 config：cursor、files[{path,version_id,sha256,size,mtime_ns,local_sha}]）。**token 不打印**。
- HTTP：urllib.request；JSON；Bearer；401 时尝试 refresh 并重试一次；错误转 `ClientError`。
- 同步算法（`sync --root DIR`）：
  1. 忽略 `.opendocs/`、隐藏文件/目录（段以 `.` 开头）、`~$*`、`*.tmp`、`*.swp`；不跟随符号链接。
  2. 拉 `GET /api/v1/sync/changes?since=cursor`；对 upsert：若不是本地未同步修改则下载 `/api/v1/files/download?path=...` 到临时文件后 `os.replace` 原子落盘（创建父目录；删除本地多余？以远端为准）；对 delete：删除本地文件/空目录（若本地未修改）。
  3. 扫描本地：对比 state 基线（mtime_ns+size+sha256）发现本地新建/修改；用 `GET /api/v1/files/download` 或直接基于 state 判断本地修改；新/改文件：按 `common.chunk_bytes`（client 可 `from opendocs.common import chunk_bytes`，需把仓库根加入 sys.path）分块 → 对每块 `PUT /api/v1/blocks/<sha>`（幂等）→ `POST /api/v1/files/commit`（base_version_id=state 中 version_id，新文件 None；device_id=登录设备 id）。409 冲突：从响应 `conflict_path` 更新 state（本地内容已作为冲突副本存在云端；本地文件保持原内容并记录当前版本为冲突副本版本？约定：若服务端返回 409 且 `conflict_path`，用下载冲突副本或把本地文件重命名为冲突名？最简单：把本地原文件改名为本地冲突副本名 `<stem> (conflict <device> <ts>).ext` 并把取回的原路径远端版本写到原路径；state 更新两文件；保证不丢数据）。实现可先做：server 已生成冲突副本；client 下载原路径当前版本覆盖本地原路径，同时把本地修改内容保存为本地冲突副本路径（与 conflict_path 同名或匹配），并把 state 记录；测试验证不丢内容。
  4. 本地删除（state 有、磁盘无）：调用 `POST /api/v1/files/delete`（若远端也变了，服务端可能冲突；简单处理：重新下载远端文件，不丢数据）。
  5. 更新 state（cursor 用最后 manifest/changes cursor，files 记录服务器 version_id/sha/size/local mtime/sha）。
- `watch`：循环 `sync`，捕获 Ctrl-C 优雅退出；`--once` 便于测试。`add`：复制文件到 root 后 `sync`。
- 测试 `client/tests/test_client.py`：chunker 确定性/边界、忽略规则、配置 0600、state 读写、用 `http.server` fake 或真实 API 桩测试 login/sync/冲突；核心要求可注入 transport；主代理 e2e 会启真实 server 测两个客户端同步。
- 写集：`client/**`；不改 `opendocs/**`。

## 9. 席位 F：`opendocs/web/`（OpenDocs 壳）

- 文件：`index.html`、`app.js`、`style.css`（零依赖、零构建、无外部 CDN；响应式+深色可选）。
- 功能（按 §7 API）：
  - 登录页：用户名、口令、TOTP（可选）、设备名；`POST /api/v1/auth/login` 后进主界面；刷新用 `/api/v1/auth/me` 恢复；登出。
  - 文件：当前目录列表（文件夹/文件、大小、时间）、面包屑、进入目录、上传（`PUT /api/v1/files/upload?path=` 带 CSRF 头）、新建文件夹、下载链接、删除、回收站（列表/恢复/清空）、版本（列表/恢复）、导出（下载 `/api/v1/export`）。
  - 文档：`.docx`/`.doc` 行有“编辑”按钮 → `POST /api/v1/docs/open` → 新窗口打开 `office_url`；顶部“新建 Word”按钮 → 输入文件名 → `POST /api/v1/docs/new`（path 在当前目录）→ 打开 `office_url`。
  - 设备：列表 + 远程登出（`DELETE /api/v1/devices/<id>`）；当前用户显示。
  - 状态栏：调用 `/api/v1/health` 显示存储健康。
  - 所有动态文本用 `textContent` 或转义，防 XSS；不把 token 存 localStorage（仅 cookie 会话，csrf 从 login/me 响应保存在内存）。
- 主代理会把 `opendocs/web/` 静态服务在 `/`；office 在 `/office/`，API 在 `/api/v1/`、`/office-api/`。
- 测试：无 Node 测试框架要求；提供至少静态检查脚本或自测（主代理浏览器手测/HTTP 拉取）。

## 10. 验收与交付格式

每个席位在返回前：
- 只改自己写集；新增测试并全过：
  - A: `python3 -m unittest opendocs.tests.test_auth -v`
  - B: `python3 -m unittest opendocs.tests.test_storage -v`
  - C: `python3 -m unittest opendocs.tests.test_store -v`
  - D: `python3 -m unittest opendocs.tests.test_office -v`
  - E: `python3 -m unittest discover -s client/tests -v`
  - F: 语法检查（`node --check opendocs/web/app.js`）并确认页面可加载（无需服务端）。
- 返回仅一行判定：`DONE <seat> tests=PASS` 或 `FAIL <seat> reason=...`，并附失败证据/关键文件列表（≤10 行）。
- 不要 push；主代理统一验收、集成、推送。
