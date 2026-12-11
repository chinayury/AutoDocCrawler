#!/usr/bin/env python3
"""探测 ADC_DEPLOY_HOST 指定的测试机连接与现状（凭据从既有部署脚本读取，不回显）。"""
from deploy69 import connect, run

CHECKS = [
    ("主机名", "hostname"),
    ("系统", "cat /etc/os-release | head -1"),
    ("Docker", "docker --version 2>/dev/null || echo none"),
    ("Compose", "docker compose version 2>/dev/null || docker-compose --version 2>/dev/null || echo none"),
    ("既有部署目录", "ls -d /opt/autodoc-crawler 2>/dev/null || echo 无"),
    ("8787占用", "ss -lnt | grep ':8787 ' || echo 空闲"),
    ("磁盘", "df -h / | tail -1"),
    ("内存", "free -g | sed -n 2p"),
]

if __name__ == "__main__":
    with connect() as ssh:
        for label, cmd in CHECKS:
            rc, out, _ = run(ssh, cmd, timeout=30)
            if rc != 0:
                raise SystemExit(f"[{label}] 失败，退出码 {rc}")
            print(f"[{label}] {out}")
    print("DONE")
