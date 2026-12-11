#!/usr/bin/env python3
"""AutoDocCrawler 部署到测试服务器（分阶段）。

用法：python deploy69.py prep|build|verify
凭据从既有部署脚本读取（不回显）。部署目录 /opt/autodoc-crawler，Docker Compose。
"""
import hashlib
import json
import os
import re
import sys
from pathlib import Path
import paramiko

# 凭据源：一律经 ADC_DEPLOY_CREDS 环境变量提供（指向用户本机凭据配置文件路径，运行时读取、绝不回显、不硬编码）。
# 兼容 PASS/PASSWORD 两种变量名。
TARBALL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "adc-src.tar.gz")
REMOTE_DIR = "/opt/autodoc-crawler"
TEST_HOST = os.environ.get("ADC_DEPLOY_HOST", "").strip()

def grab(txt, name):
    m = re.search(rf'^{name}\s*=\s*["\']([^"\']+)["\']', txt, re.M)
    return m.group(1) if m else None

# 公钥候选（免密部署；用户一次性 ssh-copy-id 后生效）。均不存在时 paramiko 走默认 look_for_keys。
KEY_CANDIDATES = [os.path.expanduser(p) for p in
                  ("~/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/srv-221")]

def connect():
    src = os.environ.get("ADC_DEPLOY_CREDS")
    if not src:
        raise SystemExit("请设置 ADC_DEPLOY_CREDS")
    txt = Path(src).read_text(encoding="utf-8-sig")
    if not TEST_HOST:
        raise SystemExit("请设置 ADC_DEPLOY_HOST 为允许部署的测试机地址")
    if (grab(txt, "HOST"), grab(txt, "USER")) != (TEST_HOST, "root"):
        raise SystemExit("凭据源必须指定 ADC_DEPLOY_HOST 对应的测试机及部署账号")

    pw = grab(txt, "PASS") or grab(txt, "PASSWORD") or os.environ.get("UNIGATE_SSH_PASSWORD")
    keys = [k for k in KEY_CANDIDATES if os.path.exists(k)]
    s = paramiko.SSHClient()
    try:
        s.load_system_host_keys()
        s.set_missing_host_key_policy(paramiko.RejectPolicy())
        # Paramiko 在验证主机公钥后，依次尝试 SSH 密钥和密码认证。
        s.connect(TEST_HOST, 22, "root", key_filename=keys or None, password=pw,
                  timeout=20, banner_timeout=30, auth_timeout=30)
    except Exception:
        s.close()
        raise
    return s

def run(ssh, cmd, timeout=60):
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    rc = out.channel.recv_exit_status()
    return rc, o, e

def prep(ssh):
    print("== 阶段1：上传与准备 ==")
    local_sha = hashlib.sha256(open(TARBALL, "rb").read()).hexdigest()
    print(f"本地包 sha256={local_sha[:16]}…")
    sftp = ssh.open_sftp()
    sftp.put(TARBALL, "/tmp/adc-src.tar.gz")
    sftp.close()
    rc, o, e = run(ssh, "sha256sum /tmp/adc-src.tar.gz | cut -d' ' -f1")
    print(f"远端包 sha256={o[:16]}…  {'一致' if o == local_sha else '不一致！中止'}")
    if o != local_sha:
        sys.exit(1)

    cmds = [
        f"mkdir -p {REMOTE_DIR}",
        f"cd {REMOTE_DIR} && tar -xzf /tmp/adc-src.tar.gz",
        f"ls {REMOTE_DIR}",
        # 基础镜像本地已有 node:24-bookworm-slim，打上 Dockerfile 需要的 node:24-slim 标签，避免走网络拉取
        "docker image inspect node:24-slim >/dev/null 2>&1 || docker tag node:24-bookworm-slim node:24-slim",
        f"mkdir -p {REMOTE_DIR}/data {REMOTE_DIR}/output",
        # 部署级加密密钥：仅首次生成（重部署保留，密钥一旦有密文落库不可更换）；600 权限
        f"cd {REMOTE_DIR} && [ -f .env ] || (umask 077 && printf 'CONFIG_CRYPTO_KEY=%s\\nDC_CREDENTIAL_KEY=%s\\n' \"$(openssl rand -hex 32)\" \"$(openssl rand -hex 32)\" > .env)",
        f"stat -c '%a' {REMOTE_DIR}/.env",
        # 防火墙放行 8787（测试服务器内网访问）
        "firewall-cmd --permanent --add-port=8787/tcp >/dev/null 2>&1 && firewall-cmd --reload >/dev/null 2>&1 || echo '防火墙放行跳过（可能未启用 firewalld）'",
    ]
    for c in cmds:
        rc, o, e = run(ssh, c)
        tag = c.split("&&")[0][:60]
        print(f"  [{'OK' if rc == 0 else 'FAIL'}] {tag}" + (f" → {o[:200]}" if o and rc == 0 else f" → {e[:200]}" if rc else ""))
        if rc != 0 and "firewall" not in c and "inspect" not in c:
            sys.exit(1)
    print("准备完成")

def checked(ssh, label, cmd, timeout=300):
    rc, out, _ = run(ssh, cmd, timeout=timeout)
    if rc != 0:
        raise SystemExit(f"[{label}] 失败，退出码 {rc}")
    return out

def build(ssh):
    print("== 阶段2：构建并启动（约 5-10 分钟）==", flush=True)
    checked(ssh, "构建", f"cd {REMOTE_DIR} && docker compose up -d --build >/dev/null 2>&1", timeout=1800)
    print("[构建] 通过")

def check_health(ssh, address, version):
    label = f"{address} 健康检查"
    response = checked(ssh, label, f"curl --noproxy '*' -sS --max-time 10 --max-filesize 65536 "
                       f"-w '\\n%{{http_code}}' http://{address}:8787/api/health")
    body, _, status = response.rpartition("\n")
    if status != "200":
        raise SystemExit(f"[{label}] 未返回 HTTP 200")
    try:
        health = json.loads(body)
    except ValueError:
        raise SystemExit(f"[{label}] 响应不是有效 JSON") from None
    if not isinstance(health, dict) or not all(health.get(k) is True for k in ("ok", "db", "engine")):
        raise SystemExit(f"[{label}] 服务、数据库或引擎未就绪")
    if health.get("version") != version:
        raise SystemExit(f"[{label}] 服务版本与本机 package.json 不一致")
    print(f"[{label}] HTTP 200，版本 {version}")

def verify(ssh):
    print("== 阶段3：部署后验证 ==")
    root = Path(__file__).resolve().parents[2]
    version = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
    if not version or version != (root / "VERSION").read_text(encoding="utf-8").strip().removeprefix("v"):
        raise SystemExit("[版本] 本机 package.json 与 VERSION 不一致")

    compose = f"cd {REMOTE_DIR} && docker compose"
    container = checked(ssh, "容器状态", f"{compose} ps -q doc-crawler")
    if not re.fullmatch(r"[0-9a-f]{12,64}", container):
        raise SystemExit("[容器状态] 未找到运行中的 doc-crawler")
    image = checked(ssh, "容器镜像", "docker inspect --format '{{if .State.Running}}{{.Image}}{{end}}' " + container)
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise SystemExit("[容器状态] 无运行中的镜像")
    check_health(ssh, "127.0.0.1", version)
    check_health(ssh, TEST_HOST, version)
    status = checked(ssh, "首页", "curl --noproxy '*' -sS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/")
    if status != "200":
        raise SystemExit("[首页] 未返回 HTTP 200")
    print("[首页] HTTP 200")

    checked(ssh, "依赖自检", f"docker exec {container} node run.mjs --selftest >/dev/null 2>&1")
    print("[依赖自检] 通过")
    # CLI 即使得到 gated / 零章节也可能正常退出。丢弃式容器从空目录执行并读回本次产物。
    result = checked(ssh, "离线 fixture", f"docker run --rm --network none {image} sh -ec '"
                     "node run.mjs --fixture >/dev/null 2>&1; "
                     "grep -rq --include=\"*.md\" \"npm run fixture\" output; "
                     "cat output/_manifest.json'")
    try:
        manifest = json.loads(result)
    except ValueError:
        raise SystemExit("[离线 fixture] 台账不是有效 JSON") from None
    if (not isinstance(manifest, dict) or manifest.get("channel") != "crawl"
            or manifest.get("sections") != 3 or manifest.get("chapters") != 7
            or manifest.get("failures") != 0):
        raise SystemExit("[离线 fixture] 台账未达到 3 栏目、7 章节、零失败")
    print("[离线 fixture] 3 栏目、7 章节，已读回 Markdown 正文")
    print("验证完成")

def main():
    stage = sys.argv[1] if len(sys.argv) > 1 else "prep"
    ssh = connect()
    print(f"已连接 {TEST_HOST}")
    try:
        {"prep": prep, "build": build, "verify": verify}[stage](ssh)
    finally:
        ssh.close()

if __name__ == "__main__":
    main()
