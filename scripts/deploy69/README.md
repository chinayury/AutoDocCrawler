# deploy69 — <test-server> 测试服务器部署

AutoDocCrawler 到内网测试服务器（<test-server>，root，`/opt/autodoc-crawler`，Docker Compose）的分阶段部署工具。

## 用法

```bash
python scripts/deploy69/probe69.py            # 只读探测：连接、Docker、既有部署、端口、磁盘内存
python scripts/deploy69/deploy69.py prep      # 阶段1：上传部署包 → sha256 校验 → 解包 → 保留 .env → 放行防火墙
python scripts/deploy69/deploy69.py build     # 阶段2：docker compose up -d --build（约 5-10 分钟）
python scripts/deploy69/deploy69.py verify    # 阶段3：容器状态 / 健康检查 / 首页 / selftest / fixture 端到端 / 外网口
```

## 访问方式（二选一）

### A. SSH 公钥免密（推荐，一次性）

在本机终端执行（密码只在那一次输入，不进任何聊天/日志）：

```bash
cat ~/.ssh/id_ed25519.pub | ssh root@<test-server> "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

配置后部署自动走密钥认证（paramiko 依次尝试 `~/.ssh/id_ed25519`、`id_rsa`、`srv-221`）。

### B. 密码经环境变量

服务器 SSH 密码**不落任何文件**（历史脚本均为 `os.environ.get(...)` 注入）。运行时提供：

```bash
# Git Bash
UNIGATE_SSH_PASSWORD='<密码>' python scripts/deploy69/probe69.py
# PowerShell
$env:UNIGATE_SSH_PASSWORD = "<密码>"; python scripts/deploy69/deploy69.py prep
```

## 凭据源配置

- 凭据源文件路径一律经 `ADC_DEPLOY_CREDS` 环境变量提供（指向用户本机的凭据配置文件；路径与内容均不硬编码、不回显、不入库）。
- 凭据源只需含 `HOST` / `USER` 两个字面量（<test-server> / root）；密码优先读该文件的 `PASS`/`PASSWORD`，缺省回退 `UNIGATE_SSH_PASSWORD` 环境变量。
- **取值格式**：`grab()` 用正则 `^NAME\s*=\s*["']([^"']+)["']` 提取，故必须写成 `HOST = "<test-server>"`（**带引号**，等号两侧空格不限）；裸 `HOST=<test-server>` 不匹配会静默取空值。文件不存在时脚本直接 `FileNotFoundError`。
- 纯密钥免密场景：凭据源只写 `HOST` / `USER` 两行即可，无需 `PASS`/`PASSWORD`（paramiko 自动回退公钥）。

## 重建部署包

```bash
tar -czf scripts/deploy69/adc-src.tar.gz Dockerfile docker-compose.yml package.json package-lock.json run.mjs VERSION .dockerignore public fixture-site src
```

最小运行时集（与 Dockerfile 的选择性 COPY 对齐），**排除** `.env`、`data/`、`output/`、`node_modules/`、`tests/`、`docs/`——本地真实密钥与 SQLite 库绝不上服务器。该 tarball 已被 `.gitignore` 忽略（`scripts/deploy69/*.tar.gz`）。

## 数据安全（重部署不丢数据）

- 宿主机 `./data`（config.json + SQLite）与 `./output` 为绑定卷，镜像重建不动卷内数据；
- 宿主机 `.env`（`CONFIG_CRYPTO_KEY`/`DC_CREDENTIAL_KEY`）仅在**首次**部署生成，重部署原样保留——服务器存量密文始终可解；
- Dockerfile 为选择性 COPY（无 `COPY . .`），`.dockerignore` 同在包内，密钥不进镜像层。

## 更新记录

- 2026-11-24：凭据源取值格式（引号必需）写入 README；V5「曜岩·暖纸」管理后台经本工具三阶段落地 <test-server> 验证通过（probe/prep/build/verify 全绿，首页 217706 字节、业务脚本 md5 与本地一致）。
- 2026-11-11：凭据源切换 + TARBALL 路径改随脚本定位（`__file__` 相对）+ `PASS`/`PASSWORD` 兼容 + 公钥认证回退 + 本 README。
- 2026-11-07：初版（LicenseSystem 凭据源、固定绝对路径）。
