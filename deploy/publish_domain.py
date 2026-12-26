#!/usr/bin/env python3
"""OpenDocs domain publisher: DNS -> TLS cert -> edge Caddy managed block.

All hostnames/IPs/paths/SSH targets are environment-configurable (OPENDOCS_*),
so no internal topology is embedded in the repository. Order is fixed:
DNS -> cert on edges -> Caddy file references cert.
Credentials are read on the edge host via SSH and kept in memory only
(never printed / written / args). DNS/cert are retained on --revert.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import os
import pathlib
import shlex
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

DOMAIN = os.environ.get("OPENDOCS_DOMAIN", "opendocs.ai4everyone.top")
SUBDOMAIN = os.environ.get("OPENDOCS_SUBDOMAIN", DOMAIN.split(".")[0])
ZONE = os.environ.get("OPENDOCS_DNS_ZONE", ".".join(DOMAIN.split(".")[1:]))
DNS_VALUE = os.environ.get("OPENDOCS_DNS_VALUE", "").strip()
TTL = 600
BACKEND = os.environ.get("OPENDOCS_BACKEND", "127.0.0.1:18110")


def _parse_edges() -> list[tuple[str, str]]:
    raw = os.environ.get("OPENDOCS_EDGES", "edge1=127.0.0.1").strip()
    out = []
    for part in raw.split(","):
        if "=" in part:
            name, ip = part.split("=", 1)
            if name.strip() and ip.strip():
                out.append((name.strip(), ip.strip()))
    return out or [("edge1", "127.0.0.1")]


EDGES = _parse_edges()
EDGE_IP = EDGES[0][1]
EDGE_NAME = EDGES[0][0]
SECONDARY_EDGE_IP = EDGES[1][1] if len(EDGES) > 1 else EDGE_IP
EDGE_PORT = int(os.environ.get("OPENDOCS_EDGE_PORT", "18445"))
EDGE_SERVICE = os.environ.get("OPENDOCS_EDGE_SERVICE", "caddy")
EDGE_SSH_USER = os.environ.get("OPENDOCS_EDGE_SSH_USER", "root")
CADDY_BACKUP_DIR = os.environ.get("OPENDOCS_CADDY_BACKUP_DIR", "")
EDGE_SUDO_USER = os.environ.get("OPENDOCS_EDGE_SUDO_USER", "").strip()
CADDYFILE = os.environ.get("OPENDOCS_CADDYFILE", "/etc/caddy/Caddyfile")
CADDY_BIN = os.environ.get("OPENDOCS_CADDY_BIN", "/usr/bin/caddy")
CADDY_ENV = os.environ.get("OPENDOCS_CADDY_ENV", "/etc/opendocs/caddy.env")
TLS_DIR = os.environ.get("OPENDOCS_TLS_DIR", "/etc/opendocs/tls")
CERT_FILE = TLS_DIR + "/" + DOMAIN + ".crt"
KEY_FILE = TLS_DIR + "/" + DOMAIN + ".key"
DEPLOY_SCRIPT = os.environ.get("OPENDOCS_DEPLOY_SCRIPT", "/usr/local/sbin/deploy-opendocs-cert.sh")
ACME = os.environ.get("OPENDOCS_ACME", "/usr/local/bin/acme.sh")
ACME_ACCOUNT_CONF = os.environ.get("OPENDOCS_ACME_ACCOUNT_CONF", "/etc/acme/account.conf")
KEY = os.environ.get("OPENDOCS_SSH_KEY", os.path.expanduser("~/.ssh/id_ed25519"))
CANARY_DOMAIN = os.environ.get("OPENDOCS_CANARY_DOMAIN", "").strip()
BACKUP_PREFIX = "Caddyfile.bak-opendocs-"
MARKER = "opendocs-edge-controller"
BEGIN = "# BEGIN %s v1" % MARKER
END = "# END %s v1" % MARKER
BLOCK = """%s
%s:{$EDGE_PORT:%d} {
\tbind 127.0.0.1
\ttls %s %s
\tencode zstd gzip
\theader {
\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"
\t\tX-Content-Type-Options "nosniff"
\t\tX-Frame-Options "SAMEORIGIN"
\t\tReferrer-Policy "no-referrer"
\t}
\treverse_proxy http://%s {
\t\theader_up X-Forwarded-Proto https
\t\theader_up X-Forwarded-Port 443
\t\theader_up X-Real-IP {remote_host}
\t}
\trequest_body {
\t\tmax_size 100MB
\t}
}
%s
""" % (BEGIN, DOMAIN, EDGE_PORT, CERT_FILE, KEY_FILE, BACKEND, END)

CURL_FMT = "code=%{http_code}\\nredirect=%{redirect_url}\\n"


def iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def _sudo_prefix() -> list[str]:
    me = ""
    try:
        import getpass
        me = getpass.getuser()
    except Exception:
        pass
    if os.geteuid() == 0 or (me and me == EDGE_SUDO_USER):
        return []
    return ["sudo", "-n", "-u", EDGE_SUDO_USER] if EDGE_SUDO_USER else []


def sh(cmd: list[str], *, timeout: int = 120, stdin: bytes | None = None):
    try:
        p = subprocess.run(cmd, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        return 124, (exc.stdout or b"").decode(errors="replace"), "timeout after %ss" % timeout
    except OSError as exc:
        return 127, "", "exec error: %s" % exc
    return p.returncode, p.stdout.decode(errors="replace"), p.stderr.decode(errors="replace")


def ssh_cmd(ip: str, remote: str) -> list[str]:
    return _sudo_prefix() + [
        "ssh", "-T", "-i", KEY, "-o", "StrictHostKeyChecking=no",
        "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", EDGE_SSH_USER + "@" + ip, remote,
    ]


def rsh(ip: str, script: str, *, timeout: int = 180):
    return sh(ssh_cmd(ip, "sudo -n bash -s"), timeout=timeout, stdin=script.encode())


def rsh_data(ip: str, script: str, data: str, *, timeout: int = 180):
    return sh(ssh_cmd(ip, "sudo -n bash -c " + shlex.quote(script)), timeout=timeout, stdin=data.encode())


def _short(text: str, n: int = 300) -> str:
    return " ".join((text or "").split())[:n]


# --------------------------------------------------------------------- DNS


def _load_dns_keys() -> tuple[str, str]:
    rc, out, err = rsh(EDGE_IP, "grep -E '^SAVED_Tencent_Secret(Id|Key)=' " + shlex.quote(ACME_ACCOUNT_CONF), timeout=30)
    if rc != 0:
        raise RuntimeError("dns_creds_unreadable")
    sid = skey = ""
    for line in out.splitlines():
        if line.startswith("SAVED_Tencent_SecretId="):
            sid = line.split("=", 1)[1].strip().strip("'\"")
        elif line.startswith("SAVED_Tencent_SecretKey="):
            skey = line.split("=", 1)[1].strip().strip("'\"")
    if not sid or not skey:
        raise RuntimeError("dns_creds_missing")
    return sid, skey


def _hmac256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _tc_call(action: str, payload: dict, sid: str, skey: str) -> dict:
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    ts = int(time.time())
    date = dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime("%Y-%m-%d")
    ctype = "application/json; charset=utf-8"
    canonical_headers = "content-type:" + ctype + "\nhost:dnspod.tencentcloudapi.com\n"
    signed_headers = "content-type;host"
    canonical_request = ("POST\n/\n\n" + canonical_headers + "\n" + signed_headers + "\n"
                         + hashlib.sha256(body.encode()).hexdigest())
    scope = date + "/dnspod/tc3_request"
    sts = ("TC3-HMAC-SHA256\n" + str(ts) + "\n" + scope + "\n"
           + hashlib.sha256(canonical_request.encode()).hexdigest())
    k_date = _hmac256(("TC3" + skey).encode(), date)
    k_service = _hmac256(k_date, "dnspod")
    k_signing = _hmac256(k_service, "tc3_request")
    sig = hmac.new(k_signing, sts.encode(), hashlib.sha256).hexdigest()
    headers = {
        "Authorization": "TC3-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s" % (
            sid, scope, signed_headers, sig),
        "Content-Type": ctype, "Host": "dnspod.tencentcloudapi.com",
        "X-TC-Action": action, "X-TC-Timestamp": str(ts), "X-TC-Version": "2021-03-23",
    }
    req = urllib.request.Request("https://dnspod.tencentcloudapi.com/", data=body.encode(),
                                 headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        raise RuntimeError("dns_http_%s_%s" % (exc.code, action))
    except Exception as exc:
        raise RuntimeError("dns_network_%s" % action)
    resp = data.get("Response", {})
    if resp.get("Error"):
        raise RuntimeError("dns_api_%s" % action)
    return resp


def dns_apply(apply: bool) -> int:
    try:
        sid, skey = _load_dns_keys()
        recs = _tc_call("DescribeRecordList", {"Domain": ZONE, "Limit": 3000, "Offset": 0}, sid, skey).get("RecordList", [])
        same_name = [r for r in recs if str(r.get("Name", "")).lower() == SUBDOMAIN]
        a_recs = [r for r in same_name if str(r.get("Type", "")).upper() == "A"]
        if any(r.get("Value") == DNS_VALUE for r in a_recs):
            print("OPENDOCS_DNS verdict=PASS mode=%s added=0 existing=%d domain=%s value=%s ts=%s" % (
                "apply" if apply else "check", len(a_recs), DOMAIN, DNS_VALUE, iso()))
            return 0
        if a_recs:
            print("OPENDOCS_DNS verdict=FAIL reason=conflict_a_record domain=%s values=%s ts=%s" % (
                DOMAIN, json.dumps([r.get("Value") for r in a_recs]), iso()))
            return 1
        if same_name:
            print("OPENDOCS_DNS verdict=FAIL reason=conflict_record_types types=%s ts=%s" % (
                json.dumps([r.get("Type") for r in same_name]), iso()))
            return 1
        if not apply:
            print("OPENDOCS_DNS verdict=PASS mode=check would_add=1 domain=%s value=%s ts=%s" % (
                DOMAIN, DNS_VALUE, iso()))
            return 0
        _tc_call("CreateRecord", {
            "Domain": ZONE, "SubDomain": SUBDOMAIN, "RecordType": "A",
            "RecordLine": "默认", "Value": DNS_VALUE, "TTL": TTL,
        }, sid, skey)
        recs2 = _tc_call("DescribeRecordList", {"Domain": ZONE, "Limit": 3000, "Offset": 0}, sid, skey).get("RecordList", [])
        ok = any(str(r.get("Name", "")).lower() == SUBDOMAIN and r.get("Type") == "A"
                 and r.get("Value") == DNS_VALUE for r in recs2)
        print("OPENDOCS_DNS verdict=%s mode=apply added=%d existing=0 domain=%s value=%s ts=%s" % (
            "PASS" if ok else "FAIL", 1 if ok else 0, DOMAIN, DNS_VALUE, iso()))
        return 0 if ok else 1
    except Exception as exc:  # noqa: BLE001
        print("OPENDOCS_DNS verdict=FAIL reason=%s ts=%s" % (_short(str(exc), 160), iso()))
        return 1


def dns_status() -> dict:
    try:
        ips = sorted({ai[4][0] for ai in socket.getaddrinfo(DOMAIN, 443, socket.AF_INET, socket.SOCK_STREAM)})
    except Exception:
        ips = []
    return {"ok": DNS_VALUE in ips, "ips": ips}


# --------------------------------------------------------------------- cert

DEPLOY_HOOK = f"""#!/bin/bash
set -euo pipefail
R={TLS_DIR}
chmod 644 "$R/{DOMAIN}.crt"; chmod 600 "$R/{DOMAIN}.key"
systemctl restart {EDGE_SERVICE}
echo DEPLOY_OPENDOCS_CERT_OK
"""

CERT_SCRIPT = r"""set -euo pipefail
umask 077
export DOH_USE=4
D=__DOMAIN__
R=__TLS__
ACME=__ACME__
ACME_DIR=__ACME_DIR__
if [ -s "$ACME_DIR/${D}_ecc/${D}.cer" ]; then
  echo CERT_ISSUE_SKIP
else
  "$ACME" --issue -d "$D" --dns dns_tencent --keylength ec-256 \
      --server letsencrypt --dnssleep 90 2>&1 | tail -8
fi
TMP=$(mktemp /tmp/deploy-opendocs-cert.sh.tmp.XXXXXX)
trap 'rm -f "$TMP"' EXIT
cat > "$TMP" <<'EOS'
__DEPLOY_HOOK__EOS
chown root:root "$TMP"; chmod 700 "$TMP"
bash -n "$TMP"
grep -q 'DEPLOY_OPENDOCS_CERT_OK' "$TMP"
test "$(stat -c '%a|%U|%G' "$TMP")" = "700|root|root"
mv -f "$TMP" __DEPLOY__
trap - EXIT
test -x __DEPLOY__
"$ACME" --install-cert -d "$D" --ecc \
  --key-file "$R/opendocs.key" --fullchain-file "$R/opendocs.crt" \
  --reloadcmd __DEPLOY__ 2>&1 | tail -6
chmod 644 "$R/opendocs.crt"; chmod 600 "$R/opendocs.key"
openssl x509 -in "$R/opendocs.crt" -noout -subject -enddate -ext subjectAltName
echo CERT_INSTALL_OK
"""
for _ph, _val in (
    ("__DOMAIN__", shlex.quote(DOMAIN)),
    ("__TLS__", shlex.quote(TLS_DIR)),
    ("__ACME__", shlex.quote(ACME)),
    ("__ACME_DIR__", shlex.quote(os.path.dirname(ACME))),
    ("__DEPLOY_HOOK__", DEPLOY_HOOK),
    ("__SECONDARY__", SECONDARY_EDGE_IP),
    ("__DEPLOY__", shlex.quote(DEPLOY_SCRIPT)),
):
    CERT_SCRIPT = CERT_SCRIPT.replace(_ph, _val)


def cert_probe(ip: str) -> dict:
    script = r"""set -u
CRT=__CRT__; KEY=__KEY__
echo PROBE_BEGIN
if [ -s "$CRT" ]; then echo CRT_PRESENT=1; else echo CRT_PRESENT=0; fi
if [ -s "$KEY" ]; then echo KEY_PRESENT=1; else echo KEY_PRESENT=0; fi
if [ -s "$CRT" ]; then
  sha256sum "$CRT" | awk '{print "CRT_SHA="$1}'
  openssl x509 -in "$CRT" -noout -subject -enddate -ext subjectAltName 2>/dev/null || true
  openssl x509 -in "$CRT" -noout -checkend 0 >/dev/null 2>&1 && echo CERT_VALID=1 || echo CERT_VALID=0
fi
systemctl is-active __EDGE_SERVICE__ | sed 's/^/EDGE_ACTIVE=/'
"""
    script = script.replace("__CRT__", shlex.quote(CERT_FILE)).replace("__KEY__", shlex.quote(KEY_FILE)).replace("__EDGE_SERVICE__", shlex.quote(EDGE_SERVICE))
    try:
        rc, out, err = rsh(ip, script, timeout=40)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "reasons": ["probe_exception"], "detail": _short(str(exc), 160)}
    kv = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip()
        elif line.strip():
            kv.setdefault("text", "")
            kv["text"] += line.strip() + " "
    reasons = []
    if kv.get("CRT_PRESENT") != "1" or kv.get("KEY_PRESENT") != "1":
        reasons.append("missing_files")
    if kv.get("CERT_VALID") != "1":
        reasons.append("cert_invalid")
    if DOMAIN not in kv.get("text", ""):
        reasons.append("san_mismatch")
    if kv.get("EDGE_ACTIVE") != "active":
        reasons.append("edge_inactive")
    return {"ok": not reasons, "reasons": reasons, "sha": kv.get("CRT_SHA", ""),
            "detail": _short(kv.get("text", "") + " " + err, 220)}


def cert_status() -> dict:
    res = {}
    for name, ip in EDGES:
        res[name] = cert_probe(ip)
    shas = [v.get("sha") for v in res.values() if v.get("ok")]
    ok = all(v.get("ok") for v in res.values()) and len(set(shas)) == 1 and len(shas) == len(EDGES)
    return {"ok": ok, "edges": res}


def cert_apply() -> int:
    try:
        rc, out, err = rsh(EDGE_IP, CERT_SCRIPT, timeout=600)
    except Exception as exc:  # noqa: BLE001
        rc, out, err = 1, "", "cert-exception: %r" % exc
    st = cert_status()
    lines = [ln for ln in out.splitlines() if any(k in ln for k in (
        "CERT_ISSUE_SKIP", "CERT_INSTALL_OK", "DEPLOY_OPENDOCS_CERT_OK", "subject=", "notAfter", "DNS:", "error", "Error"))]
    ok = rc == 0 and st["ok"]
    for name, ip in EDGES:
        e = st["edges"][name]
        print("  cert %-8s present=%s %s" % (name, e["ok"], e.get("detail", "")))
    print("OPENDOCS_CERT verdict=%s host=%s cert=%s detail=%s ts=%s" % (
        "PASS" if ok else "FAIL", EDGE_IP, json.dumps({n: st["edges"][n]["ok"] for n, _ in EDGES}),
        _short(" | ".join(lines[-6:]) or (out + err).strip() + (" verify_fail=" + json.dumps(st) if not st["ok"] else ""), 700),
        iso()))
    return 0 if ok else 1


# --------------------------------------------------------------------- edge


def _marker_bounds(cfg: str):
    has_b, has_e = BEGIN in cfg, END in cfg
    if not has_b and not has_e:
        return None
    if cfg.count(BEGIN) != 1 or cfg.count(END) != 1:
        raise ValueError("marker count not exactly one")
    b = cfg.index(BEGIN)
    epos = cfg.index(END)
    if epos < b:
        raise ValueError("marker order invalid")
    e = epos + len(END)
    if b > 0 and cfg[b - 1] != "\n":
        raise ValueError("BEGIN marker not on its own line")
    if e < len(cfg) and cfg[e] != "\n":
        raise ValueError("END marker not on its own line")
    if e < len(cfg):
        e += 1
    return b, e


def block_of(cfg: str):
    b = _marker_bounds(cfg)
    return None if b is None else cfg[b[0]:b[1]]


def insert_block(cfg: str) -> tuple[str, bool]:
    b = _marker_bounds(cfg)
    if b is None:
        if cfg and not cfg.endswith("\n"):
            raise ValueError("Caddyfile must end with newline before managed block append")
        new = cfg + BLOCK
        return new, new != cfg
    new = cfg[:b[0]] + BLOCK + cfg[b[1]:]
    return new, new != cfg


def remove_block(cfg: str) -> tuple[str, bool]:
    b = _marker_bounds(cfg)
    if b is None:
        return cfg, False
    return cfg[:b[0]] + cfg[b[1]:], True


def read_remote(ip: str, path: str) -> str:
    rc, out, err = rsh(ip, "cat %s" % shlex.quote(path))
    if rc != 0:
        raise RuntimeError("read %s:%s failed rc=%s err=%s" % (ip, path, rc, _short(err, 200)))
    return out


def write_remote(ip: str, path: str, text: str, mode: str = "644") -> None:
    tmp = path + ".opendocs.tmp"
    rc, out, err = rsh_data(ip, "umask 077; cat > %s" % shlex.quote(tmp), text)
    if rc != 0:
        raise RuntimeError("upload %s:%s failed rc=%s err=%s" % (ip, path, rc, _short(err, 200)))
    rc, out, err = rsh(ip, "set -e; chmod %s %s; chown root:root %s; mv %s %s" % (
        mode, shlex.quote(tmp), shlex.quote(tmp), shlex.quote(tmp), shlex.quote(path)))
    if rc != 0:
        raise RuntimeError("install %s:%s failed out=%s err=%s" % (ip, path, _short(out, 160), _short(err, 200)))


def validate_edge(ip: str, text: str):
    tmp = "/tmp/Caddyfile.opendocs.validate"
    tmp_cfg = "/tmp/Caddyfile.opendocs.validate.cfg"
    try:
        rc, out, err = rsh_data(ip, "umask 077; cat > %s" % shlex.quote(tmp_cfg), text)
        if rc != 0:
            return False, "upload temp: " + _short(err, 200)
        rc, out, err = rsh(ip, "%s validate --config %s --adapter caddyfile --envfile %s" % (
            CADDY_BIN, shlex.quote(tmp_cfg), shlex.quote(CADDY_ENV)))
        try:
            rsh(ip, "rm -f %s" % shlex.quote(tmp_cfg))
        except Exception:  # noqa: BLE001
            pass
        return rc == 0, _short(out + err, 600)
    except Exception as exc:  # noqa: BLE001
        return False, "validate-exception: " + _short(str(exc), 300)


def restart_edge(ip: str):
    try:
        rc, out, err = rsh(ip, "set -e; systemctl restart " + shlex.quote(EDGE_SERVICE) + "; sleep 2; systemctl is-active " + shlex.quote(EDGE_SERVICE))
    except Exception as exc:  # noqa: BLE001
        return False, _short("restart-exception: %r" % exc, 200)
    active = any(ln.strip() == "active" for ln in out.splitlines())
    return rc == 0 and active, _short(out + err, 300)


def _probe_url(ip: str, domain: str, port: int, path: str) -> dict:
    url = "https://%s:%d%s" % (domain, port, path)
    resolve = "%s:%d:127.0.0.1" % (domain, port)
    cmd = "curl -sk --max-time 8 --resolve %s -o /dev/null -w %s %s" % (
        shlex.quote(resolve), shlex.quote(CURL_FMT), shlex.quote(url))
    try:
        rc, out, err = rsh(ip, cmd, timeout=25)
    except Exception as exc:  # noqa: BLE001
        return {"code": 0, "detail": _short(str(exc), 100)}
    code = 0
    for ln in out.splitlines():
        if ln.startswith("code=") and ln[5:].strip().isdigit():
            code = int(ln[5:].strip())
    return {"code": code, "detail": _short(err, 160)}


def probe_canary(ip: str) -> dict:
    if not CANARY_DOMAIN:
        return {"ok": True, "code": 0, "detail": "skipped"}
    p = _probe_url(ip, CANARY_DOMAIN, EDGE_PORT, "/healthz")
    return {"ok": p["code"] == 200, "code": p["code"], "detail": p["detail"]}


def probe_edge(ip: str) -> dict:
    p = _probe_url(ip, DOMAIN, EDGE_PORT, "/api/v1/health")
    return {"ok": p["code"] == 200, "code": p["code"], "detail": p["detail"]}


def probe_backend(ip: str) -> dict:
    cmd = "curl -sS --max-time 5 -o /dev/null -w %s %s" % (
        shlex.quote(CURL_FMT), shlex.quote("http://%s/api/v1/health" % BACKEND))
    try:
        rc, out, err = rsh(ip, cmd, timeout=20)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "code": 0, "detail": _short(str(exc), 120)}
    code = 0
    for ln in out.splitlines():
        if ln.startswith("code=") and ln[5:].strip().isdigit():
            code = int(ln[5:].strip())
    return {"ok": code == 200, "code": code, "detail": _short(err, 120)}


def probe_public() -> dict:
    url = "https://%s/api/v1/health" % DOMAIN
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "OpenDocsDomainProbe/1"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = json.loads(resp.read().decode())
            return {"ok": resp.status == 200 and bool(body.get("ok")), "code": resp.status,
                    "detail": _short(json.dumps(body), 160)}
    except urllib.error.HTTPError as exc:
        return {"ok": False, "code": exc.code, "detail": "http_error"}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "code": 0, "detail": _short(str(exc), 160)}


def backup_remote(ip: str, bak: str) -> bool:
    rc, out, err = rsh(ip, "set -e; cp -a %s %s; cmp -s %s %s; echo BACKUP_OK" % (
        shlex.quote(CADDYFILE), shlex.quote(bak), shlex.quote(CADDYFILE), shlex.quote(bak)))
    return rc == 0 and "BACKUP_OK" in out


def restore_remote(ip: str, bak: str, original: str) -> bool:
    rc, out, err = rsh(ip, "set -e; cp -a %s %s; echo RESTORE_COPY_OK" % (
        shlex.quote(bak), shlex.quote(CADDYFILE)))
    if rc != 0 or "RESTORE_COPY_OK" not in out:
        return False
    try:
        if read_remote(ip, CADDYFILE) != original:
            return False
    except Exception:  # noqa: BLE001
        return False
    ok, _ = restart_edge(ip)
    return ok


def edge_apply() -> int:
    cs = cert_status()
    if not cs["ok"]:
        print("OPENDOCS_EDGE verdict=FAIL reason=cert_precondition detail=%s ts=%s" % (
            _short(json.dumps(cs, ensure_ascii=False), 300), iso()))
        return 1
    for name, ip in EDGES:
        bp = probe_backend(ip)
        if not bp["ok"]:
            print("OPENDOCS_EDGE verdict=FAIL reason=backend_unreachable host=%s detail=%s ts=%s" % (
                name, _short(bp.get("detail", ""), 200), iso()))
            return 1
        can = probe_canary(ip)
        if not can["ok"]:
            print("OPENDOCS_EDGE verdict=FAIL reason=canary_precheck host=%s detail=%s ts=%s" % (
                name, _short(can.get("detail", ""), 200), iso()))
            return 1
    stamp = dt.datetime.now().strftime("%Y%m%dT%H%M%S%z")
    records = []
    for name, ip in EDGES:
        bak = (CADDY_BACKUP_DIR.rstrip("/") + "/" if CADDY_BACKUP_DIR else os.path.dirname(CADDYFILE).rstrip("/") + "/") + BACKUP_PREFIX + stamp
        try:
            cfg = read_remote(ip, CADDYFILE)
            new_cfg, changed = insert_block(cfg)
        except Exception as exc:  # noqa: BLE001
            print("OPENDOCS_EDGE verdict=FAIL host=%s stage=read error=%s ts=%s" % (
                name, _short(str(exc), 200), iso()))
            return 1
        if not changed:
            pr = probe_edge(ip)
            print("OPENDOCS_EDGE host=%s unchanged=1 block=ok probe=%s ts=%s" % (name, pr["code"], iso()))
            records.append({"name": name, "ip": ip, "changed": False, "ok": pr["ok"]})
            continue
        ok, detail = validate_edge(ip, new_cfg)
        if not ok:
            print("OPENDOCS_EDGE verdict=FAIL host=%s stage=validate detail=%s ts=%s" % (
                name, _short(detail, 400), iso()))
            return 1
        if not backup_remote(ip, bak):
            print("OPENDOCS_EDGE verdict=FAIL host=%s stage=backup ts=%s" % (name, iso()))
            return 1
        try:
            write_remote(ip, CADDYFILE, new_cfg, "644")
        except Exception as exc:  # noqa: BLE001
            print("OPENDOCS_EDGE verdict=FAIL host=%s stage=write error=%s ts=%s" % (
                name, _short(str(exc), 200), iso()))
            return 1
        rec = {"name": name, "ip": ip, "changed": True, "backup": bak, "cfg": cfg, "attempted": True}
        records.append(rec)
        rok, rdetail = restart_edge(ip)
        pe = probe_edge(ip) if rok else {"ok": False, "code": 0, "detail": rdetail}
        can = probe_canary(ip) if rok else {"ok": False, "code": 0, "detail": rdetail}
        rec["ok"] = bool(rok and pe["ok"] and can["ok"])
        rec["detail"] = "restart=%s probe=%s canary=%s" % (rok, pe, can)
        if not rec["ok"]:
            restored = restore_remote(ip, bak, cfg)
            restored_can = probe_canary(ip) if restored else {"ok": False}
            print("OPENDOCS_EDGE verdict=FAIL host=%s stage=probe detail=%s restored=%s canary=%s ts=%s" % (
                name, _short(rec["detail"], 360), restored, restored_can, iso()))
            # rollback earlier changed edges
            for prev in records[:-1]:
                if prev.get("changed") and prev.get("attempted"):
                    restore_remote(prev["ip"], prev["backup"], prev["cfg"])
            return 1
        print("OPENDOCS_EDGE host=%s updated=1 backup=%s probe=%s canary=%s ts=%s" % (
            name, bak, pe["code"], can["code"], iso()))
    pub = probe_public()
    ok = all(r.get("ok") for r in records) and pub["ok"]
    print("OPENDOCS_EDGE verdict=%s hosts=%d updated=%d canary=ok public=%s detail=%s ts=%s" % (
        "PASS" if ok else "FAIL", len(EDGES), sum(1 for r in records if r.get("changed")),
        pub["code"], _short(pub.get("detail", ""), 200), iso()))
    return 0 if ok else 1


def edge_revert() -> int:
    stamp = dt.datetime.now().strftime("%Y%m%dT%H%M%S%z")
    ok_all = True
    for name, ip in EDGES:
        bak = (CADDY_BACKUP_DIR.rstrip("/") + "/" if CADDY_BACKUP_DIR else os.path.dirname(CADDYFILE).rstrip("/") + "/") + BACKUP_PREFIX + stamp
        try:
            cfg = read_remote(ip, CADDYFILE)
            new_cfg, changed = remove_block(cfg)
        except Exception as exc:  # noqa: BLE001
            print("OPENDOCS_REVERT host=%s verdict=FAIL error=%s" % (name, _short(str(exc), 160)))
            ok_all = False
            continue
        if not changed:
            print("OPENDOCS_REVERT host=%s unchanged=1" % name)
            continue
        ok, detail = validate_edge(ip, new_cfg)
        if not ok or not backup_remote(ip, bak):
            print("OPENDOCS_REVERT host=%s verdict=FAIL stage=validate_or_backup %s" % (name, _short(detail, 200)))
            ok_all = False
            continue
        try:
            write_remote(ip, CADDYFILE, new_cfg, "644")
            rok, _ = restart_edge(ip)
            can = probe_canary(ip)
        except Exception as exc:  # noqa: BLE001
            rok, can = False, {"ok": False, "detail": str(exc)}
        good = rok and can.get("ok")
        if not good:
            restore_remote(ip, bak, cfg)
        print("OPENDOCS_REVERT host=%s removed=%s backup=%s canary=%s restored_on_fail=%s" % (
            name, good, bak, can.get("code"), not good))
        ok_all = ok_all and good
    print("OPENDOCS_REVERT verdict=%s dns=retained cert=retained ts=%s" % (
        "PASS" if ok_all else "FAIL", iso()))
    return 0 if ok_all else 1


def status() -> int:
    d = dns_status()
    cs = cert_status()
    edges = {}
    for name, ip in EDGES:
        try:
            cfg = read_remote(ip, CADDYFILE)
            b = block_of(cfg)
            state = "ok" if b == BLOCK else ("absent" if b is None else "stale")
        except Exception as exc:  # noqa: BLE001
            state = "read_error:" + _short(str(exc), 80)
        pe = probe_edge(ip)
        can = probe_canary(ip)
        edges[name] = {"block": state, "probe": pe, "canary": can}
    pub = probe_public()
    ok = (d["ok"] and cs["ok"] and all(e["block"] == "ok" and e["probe"]["ok"] and e["canary"]["ok"]
                                      for e in edges.values()) and pub["ok"])
    print("OPENDOCS_STATUS verdict=%s domain=%s dns=%s cert=%s edges=%s public=%s detail=%s ts=%s" % (
        "PASS" if ok else "FAIL", DOMAIN, json.dumps(d), cs["ok"],
        json.dumps({n: {"block": e["block"], "probe": e["probe"]["code"], "canary": e["canary"]["code"]}
                    for n, e in edges.items()}), pub["code"],
        _short(pub.get("detail", ""), 160), iso()))
    return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Publish OpenDocs domain")
    p.add_argument("--dns", action="store_true")
    p.add_argument("--cert", action="store_true")
    p.add_argument("--edge", action="store_true")
    p.add_argument("--status", action="store_true")
    p.add_argument("--revert", action="store_true")
    p.add_argument("--apply", action="store_true")
    p.add_argument("--i-approve", action="store_true")
    a = p.parse_args(argv)
    rc = 0
    if a.status:
        rc = status()
    elif a.revert:
        if not a.i_approve:
            print("OPENDOCS_REVERT verdict=FAIL reason=need_i_approve ts=%s" % iso())
            return 2
        rc = edge_revert()
    else:
        if not (a.dns or a.cert or a.edge):
            p.error("choose --dns/--cert/--edge/--status/--revert")
        if a.dns:
            rc |= dns_apply(a.apply)
        if a.cert:
            if not a.apply:
                print("OPENDOCS_CERT verdict=FAIL reason=need_apply ts=%s" % iso())
                rc |= 2
            else:
                rc |= cert_apply()
        if a.edge:
            if not a.apply:
                print("OPENDOCS_EDGE verdict=FAIL reason=need_apply ts=%s" % iso())
                rc |= 2
            else:
                rc |= edge_apply()
    return rc


if __name__ == "__main__":
    sys.exit(main())
