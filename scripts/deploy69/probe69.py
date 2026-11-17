#!/usr/bin/env python3
"""探测 <test-server> 连接与现状（凭据从既有部署脚本读取，不回显）。"""
import os
import re, sys
import paramiko

# 凭据源：默认取本机既有 69 部署配置（只读、不回显）；可用 ADC_DEPLOY_CREDS 环境变量覆盖。
SRC = os.environ.get("ADC_DEPLOY_CREDS") or r"D:/AI-Tools/Zcode/.unigate-clone-test/scripts/deploy-config-69.py"
txt = open(SRC, encoding="utf-8").read()
def grab(name):
    m = re.search(rf'^{name}\s*=\s*["\']([^"\']+)["\']', txt, re.M)
    return m.group(1) if m else None

HOST, USER = grab("HOST"), grab("USER")
PW = grab("PASS") or grab("PASSWORD") or os.environ.get("UNIGATE_SSH_PASSWORD", "")
if not (HOST and USER):
    print("无法读取 HOST/USER"); sys.exit(1)

import os as _os
KEY_CANDIDATES = [_os.path.expanduser(p) for p in
                  ("~/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/srv-221")]

ssh = paramiko.SSHClient()
ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
keys = [k for k in KEY_CANDIDATES if _os.path.exists(k)]
try:
    ssh.connect(HOST, 22, USER, key_filename=keys or None, timeout=20, banner_timeout=30, auth_timeout=30)
except paramiko.AuthenticationException:
    if not PW:
        print("公钥认证未授权且无密码（设 UNIGATE_SSH_PASSWORD 或先 ssh-copy-id）"); sys.exit(1)
    ssh.connect(HOST, 22, USER, PW, timeout=20, banner_timeout=30, auth_timeout=30)

def run(cmd):
    _, out, err = ssh.exec_command(cmd, timeout=30)
    return out.read().decode("utf-8", "replace").strip(), err.read().decode("utf-8", "replace").strip()

for label, cmd in [
    ("主机名", "hostname"),
    ("系统", "cat /etc/os-release | head -1"),
    ("Docker", "docker --version 2>/dev/null || echo none"),
    ("Compose", "docker compose version 2>/dev/null || docker-compose --version 2>/dev/null || echo none"),
    ("既有部署目录", "ls -d /opt/autodoc-crawler 2>/dev/null || echo 无"),
    ("8787占用", "ss -lnt | grep ':8787 ' || echo 空闲"),
    ("磁盘", "df -h / | tail -1"),
    ("内存", "free -g | sed -n 2p"),
]:
    out, err = run(cmd)
    print(f"[{label}] {out or err}")

ssh.close()
print("DONE")
