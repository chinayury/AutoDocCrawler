#!/usr/bin/env python3
"""AutoDocCrawler v0.1.0 部署到 <test-server> 测试服务器（分阶段）。

用法：python deploy69.py prep|build|verify
凭据从既有部署脚本读取（不回显）。部署目录 /opt/autodoc-crawler，Docker Compose。
"""
import hashlib
import os
import re
import sys
import paramiko

# 凭据源：默认取本机既有 <test-server> 部署配置（只读、绝不回显）；可用 ADC_DEPLOY_CREDS 环境变量覆盖。
# 2026-11-11 更新：原 LicenseSystem 凭据源已不在本机，切至现存 69 配置；兼容 PASS/PASSWORD 两种变量名。
SRC = os.environ.get("ADC_DEPLOY_CREDS") or r"D:/AI-Tools/Zcode/.unigate-clone-test/scripts/deploy-config-69.py"
TARBALL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "adc-src.tar.gz")
REMOTE_DIR = "/opt/autodoc-crawler"

txt = open(SRC, encoding="utf-8").read()
def grab(name):
    m = re.search(rf'^{name}\s*=\s*["\']([^"\']+)["\']', txt, re.M)
    return m.group(1) if m else None

# 公钥候选（免密部署；用户一次性 ssh-copy-id 后生效）。均不存在时 paramiko 走默认 look_for_keys。
KEY_CANDIDATES = [os.path.expanduser(p) for p in
                  ("~/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/srv-221")]

def _new_ssh():
    s = paramiko.SSHClient()
    s.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    return s

def connect():
    host, user = grab("HOST"), grab("USER")
    # 密码优先凭据源（PASS/PASSWORD 字面量），缺省回退 UNIGATE_SSH_PASSWORD 环境变量；全程不回显
    pw = grab("PASS") or grab("PASSWORD") or os.environ.get("UNIGATE_SSH_PASSWORD", "")
    keys = [k for k in KEY_CANDIDATES if os.path.exists(k)]
    try:
        s = _new_ssh()
        s.connect(host, 22, user, key_filename=keys or None, timeout=20, banner_timeout=30, auth_timeout=30)
        return s
    except paramiko.AuthenticationException:
        if not pw:
            raise
    s = _new_ssh()
    s.connect(host, 22, user, pw, timeout=20, banner_timeout=30, auth_timeout=30)
    return s

def run(ssh, cmd, timeout=60):
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace").strip()
    e = err.read().decode("utf-8", "replace").strip()
    rc = out.channel.recv_exit_status()
    return rc, o, e

def stream(ssh, cmd):
    """长命令流式输出（构建用，不设超时）。"""
    _, out, err = ssh.exec_command(cmd)
    for line in iter(out.readline, ""):
        print(line.rstrip(), flush=True)
    rc = out.channel.recv_exit_status()
    e = err.read().decode("utf-8", "replace").strip()
    if e:
        print("[stderr]", e[-2000:], flush=True)
    return rc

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

def build(ssh):
    print("== 阶段2：构建并启动（约 5-10 分钟）==")
    rc = stream(ssh, f"cd {REMOTE_DIR} && docker compose up -d --build 2>&1 | tail -30")
    print(f"构建退出码={rc}")
    sys.exit(0 if rc == 0 else 1)

def verify(ssh):
    print("== 阶段3：部署后验证 ==")
    checks = [
        ("容器状态", "docker compose -f /opt/autodoc-crawler/docker-compose.yml ps --format '{{.Name}} {{.Status}}'"),
        ("健康检查", "curl -s http://127.0.0.1:8787/api/health"),
        ("首页", "curl -s -o /dev/null -w 'HTTP %{http_code}, %{size_download} bytes' http://127.0.0.1:8787/"),
        ("依赖自检", "docker compose -f /opt/autodoc-crawler/docker-compose.yml exec -T doc-crawler node run.mjs --selftest 2>&1 | tail -8"),
        ("端到端 fixture", "docker compose -f /opt/autodoc-crawler/docker-compose.yml exec -T doc-crawler node run.mjs --fixture 2>&1 | tail -6"),
        ("外网口探测", "curl -s -o /dev/null -w 'HTTP %{http_code}' http://<test-server>:8787/api/health"),
    ]
    for label, cmd in checks:
        rc, o, e = run(ssh, cmd, timeout=300)
        print(f"[{label}] rc={rc} {(o or e)[:300]}")
    print("验证完成")

def main():
    stage = sys.argv[1] if len(sys.argv) > 1 else "prep"
    ssh = connect()
    print(f"已连接 {grab('HOST')}")
    try:
        {"prep": prep, "build": build, "verify": verify}[stage](ssh)
    finally:
        ssh.close()

if __name__ == "__main__":
    main()
