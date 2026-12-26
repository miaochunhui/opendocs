# OpenDocs 部署与运行

## 本地开发（无专用存储挂载环境）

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

`.docx/.doc` 编辑依赖 LibreOffice（`soffice`）。本机没有 `soffice` 时：
- 其它功能（同步、文件、导出、登录）正常；
- 文档编辑接口返回 `503 conversion_unavailable`；
- 可在装有 LibreOffice 的主机上运行完整验证，或安装 LibreOffice 后用 `--soffice /usr/bin/soffice`（或 `OPEN_DOCS_SOFFICE`）指定。

## 生产/自托管部署

- 部署脚本 `deploy/install.py` 读取 `OPENDOCS_*` 环境变量（参考 `deploy/opendocs.env.example`）：
  `OPENDOCS_DATA_ROOT`、`OPENDOCS_STORAGE_ROOT`、`OPENDOCS_HOST`、`OPENDOCS_PORT`、
  `OPENDOCS_MOUNT_ROOT`、`OPENDOCS_REQUIRE_MOUNT`、`OPENDOCS_EXPECT_FSTYPE`、`OPENDOCS_EXPECT_SOURCE`、
  `OPENDOCS_TRUST_FORWARDED_PROTO`；`deploy/opendocs.service` 是模板，由安装脚本渲染。
  `--apply` 必须显式设置 `OPENDOCS_HOST` 与 `OPENDOCS_STORAGE_ROOT`，未设置会 fail-closed 拒绝覆盖现有部署。
- 数据根 `OPENDOCS_STORAGE_ROOT` 可落在专用挂载（如 `fuse.hf3fs`）上；配置了挂载校验时，挂载异常返回 503 且不回落到根盘。
- 服务状态目录默认 `/var/lib/opendocs`（SQLite 元数据库与管理员口令文件，0600 root）。
- 公网域名发布由 `deploy/publish_domain.py` 负责（环境变量配置：`OPENDOCS_DOMAIN`、`OPENDOCS_BACKEND`、
  `OPENDOCS_EDGES`、`OPENDOCS_CADDYFILE`、`OPENDOCS_TLS_DIR`、`OPENDOCS_ACME`、`OPENDOCS_DEPLOY_SCRIPT` 等）；
  顺序固定 `--dns --apply` → `--cert --apply` → `--edge --apply`；只读状态 `--status`；
  移除边缘受管块 `--revert --i-approve`（DNS/证书保留）。
  - 受管 Caddy 块 marker `# BEGIN opendocs-edge-controller v1`，写前 validate、备份、重启后探测本域与可选 canary，失败自动回滚。
  - `OPENDOCS_TRUST_FORWARDED_PROTO=1` 让经反向代理的 HTTPS 请求（`X-Forwarded-Proto: https`）下发 Secure Cookie。
- 初始化账号（口令不落盘、不进 argv；用 `--password-stdin` 或交互输入）：

```bash
python3 -m opendocs.admin --db <state-dir>/opendocs.sqlite3 \
  create-user --username admin --password-stdin --admin
python3 -m opendocs.admin --db <state-dir>/opendocs.sqlite3 \
  setup-totp --username admin   # 输出 secret + otpauth URI，登录后用 code 启用
```

- 备份：SQLite 元数据库可备份；用户数据可用 `/api/v1/export` 完整打包。

## 多端同步客户端

```bash
python3 client/opendocs_sync.py --server http://127.0.0.1:18100 \
  login --username alice --device laptop
python3 client/opendocs_sync.py sync --root ~/OpenDocs
python3 client/opendocs_sync.py watch --root ~/OpenDocs
```

## 状态口径

- 本地测试使用临时存储根 + `require_mount=False`；3FS 挂载 fail-closed 由单独测试覆盖。
- 上线前必须在 <server-host> 上以真实 3FS 跑完整验收（含 `.docx` 真实转换与双客户端同步）；未执行的平台/功能不会在文档里写成已上线。
