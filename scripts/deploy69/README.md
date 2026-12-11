# deploy69 — 测试服务器部署

AutoDocCrawler 到内网测试服务器（root，`/opt/autodoc-crawler`，Docker Compose）的分阶段部署工具。目标地址通过 `ADC_DEPLOY_HOST` 运行时提供，不写入仓库。

## 用法

先设置目标测试机地址，再执行探测或部署：

```bash
export ADC_DEPLOY_HOST='<test-server>'
export ADC_DEPLOY_CREDS='<本机凭据文件路径>'

python scripts/deploy69/probe69.py            # 只读探测：连接、Docker、既有部署、端口、磁盘内存
python scripts/deploy69/deploy69.py prep      # 阶段1：上传部署包 → sha256 校验 → 解包 → 保留 .env → 放行防火墙
python scripts/deploy69/deploy69.py build     # 阶段2：docker compose up -d --build（约 5-10 分钟）
python scripts/deploy69/deploy69.py verify    # 阶段3：容器、HTTP 探针、依赖自检、隔离 fixture
```

在待部署版本的工作区重建部署包后，依次运行三个阶段并检查退出码。构建失败时，可在测试机的 `/opt/autodoc-crawler` 下运行 `docker compose build doc-crawler` 查看构建错误。

`verify` 使用本机 `package.json` 和 `VERSION` 确定期望版本，并检查以下条件。任一检查失败即以非零状态退出。

- Compose 服务正在运行。测试机的环回地址和内网地址均须返回 HTTP 200，健康响应的版本须符合期望，`ok`、`db` 和 `engine` 均须为布尔值 `true`。管理首页须返回 HTTP 200。
- 运行中的服务容器执行 `node run.mjs --selftest` 成功。
- 使用该容器实际运行的镜像创建一次性容器，仅保留环回网络，不挂载部署目录。运行离线 fixture 后检查新生成的台账和 Markdown 正文，预期为 3 个栏目、7 个章节、零失败。容器退出时 Docker 自动回收其测试数据。

## 访问方式（二选一）

部署和探测均限定目标为 `root@${ADC_DEPLOY_HOST}:22`。两种认证方式均从本机 `~/.ssh/known_hosts` 校验服务器公钥。首次连接时，先从测试机控制台或管理员处核对 SSH 主机公钥指纹，再使用 OpenSSH 登录保存匹配的记录。服务器公钥变更时，需按相同方式核实新指纹并更新本机记录。

### A. SSH 公钥免密（推荐，一次性）

在本机终端执行（密码只在那一次输入，不进任何聊天/日志）：

```bash
cat ~/.ssh/id_ed25519.pub | ssh root@${ADC_DEPLOY_HOST} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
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
- 凭据源只需含 `HOST` / `USER` 两个字面量；`HOST` 必须与 `ADC_DEPLOY_HOST` 一致，`USER` 必须为 `root`。密码优先读该文件的 `PASS`/`PASSWORD`，缺省回退 `UNIGATE_SSH_PASSWORD` 环境变量。
- `HOST = "<test-server>"` 与 `USER = "root"` 各占一行，值需带引号。目标或账号缺失、不匹配时，脚本在连接前退出。
- 纯密钥免密场景：凭据源只写 `HOST` / `USER` 两行即可，无需 `PASS`/`PASSWORD`（paramiko 自动回退公钥）。

## 重建部署包

```bash
tar -czf scripts/deploy69/adc-src.tar.gz Dockerfile docker-compose.yml package.json package-lock.json run.mjs VERSION LICENSE .dockerignore public fixture-site src scripts/patch-cheerio-select.mjs
```

最小运行时集（与 Dockerfile 的选择性 COPY 对齐），**排除** `.env`、`data/`、`output/`、`node_modules/`、`tests/`、`docs/`——本地真实密钥与 SQLite 库绝不上服务器。`scripts/patch-cheerio-select.mjs` 随包提供，确保 `npm ci` 的兼容补丁可执行。该 tarball 已被 `.gitignore` 忽略（`scripts/deploy69/*.tar.gz`）。

## 数据安全（重部署不丢数据）

- 宿主机 `./data`（config.json + SQLite）与 `./output` 为绑定卷，镜像重建不动卷内数据；
- 宿主机 `.env`（`CONFIG_CRYPTO_KEY`/`DC_CREDENTIAL_KEY`）仅在**首次**部署生成，重部署原样保留——服务器存量密文始终可解；
- Dockerfile 为选择性 COPY（无 `COPY . .`），`.dockerignore` 同在包内，密钥不进镜像层。

## 更新记录

- 2026-11-24：凭据源取值格式（引号必需）写入 README；V5「曜岩·暖纸」管理后台经本工具三阶段落地 <test-server> 验证通过（probe/prep/build/verify 全绿，首页 217706 字节、业务脚本 md5 与本地一致）。
- 2026-11-11：凭据源切换 + TARBALL 路径改随脚本定位（`__file__` 相对）+ `PASS`/`PASSWORD` 兼容 + 公钥认证回退 + 本 README。
- 2026-11-07：初版（LicenseSystem 凭据源、固定绝对路径）。
