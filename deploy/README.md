# OpenDocs 部署与运行

## 本地开发（<dev-host> 等无 3FS 写权限环境）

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
- 可在 <server-host>（`/usr/bin/soffice` 已装）上运行完整验证，或安装 LibreOffice 后用 `--soffice /usr/bin/soffice`（或 `OPEN_DOCS_SOFFICE`）指定。

## 生产（<server-host> + 3FS）

- 用户数据根：`<storage-root>`（`fuse.hf3fs`，source `hf3fs.research3fs`）；启动参数 `--require-mount --expect-fstype fuse.hf3fs --expect-source hf3fs.research3fs`，挂载异常时写操作返回 503，不回落到根盘。
- 服务状态：`/var/lib/opendocs`（SQLite 元数据库）。
- 模板 unit：`deploy/opendocs.service`（监听内网 `<server-host>:18110`，TLS/Cookie Secure 由边缘 Caddy 终结并透传）。
- 初始化账号（口令不落盘、不进 argv；用 `--password-stdin` 或交互输入）：

```bash
python3 -m opendocs.admin --db <state-dir>/opendocs.sqlite3 \
  create-user --username admin --password-stdin --admin
python3 -m opendocs.admin --db <state-dir>/opendocs.sqlite3 \
  setup-totp --username admin   # 输出 secret + otpauth URI，登录后用 code 启用
```

- 公网域名：`https://opendocs.ai4everyone.top/` 已接入（DNS A `<public-edge-ip>` → FRP docs443 → <edge-host> Caddy `:18445` → <server-host> `:18110`；现役边缘 `<edge-service>`；证书 `<edge-tls-dir>/opendocs.crt|key`）。
  - 发布工具：`deploy/publish_domain.py`；顺序固定 `--dns --apply` → `--cert --apply` → `--edge --apply`；只读状态 `--status`；移除边缘受管块 `--revert --i-approve`（DNS/证书保留）。
  - 受管 Caddy 块 marker `# BEGIN opendocs-edge-controller v1`，写前 validate、备份 `<caddy-config>.bak-opendocs-*`、重启后探测本域与 `file.ai4everyone.top` canary，失败自动回滚。
  - unit 的 `--trust-forwarded-proto` 让经 Caddy 的 HTTPS 请求（`X-Forwarded-Proto: https`）下发 Secure Cookie；内网 HTTP 直连不下发 Secure。
- 备份：`<state-dir>/opendocs.sqlite3` 可备份；用户数据块在 3FS，导出用 `/api/v1/export` 可完整打包。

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
