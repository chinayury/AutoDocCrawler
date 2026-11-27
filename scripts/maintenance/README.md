# AutoDocCrawler 每日维护任务（Codex 执行器）

> 2026-11-27 由 ZCode 自动化任务迁移至 Codex 执行。**项目路径、调度频率、执行参数与执行行为均与迁移前一致**（每日 23:05，非交互全权执行维护循环 Phase A–I）。

## 触发规则

| 项 | 值 |
|---|---|
| 调度 | 每天 23:05（`/SC DAILY /ST 23:05`，本机时区） |
| 计划任务名 | `AutoDocCrawler 每日维护`（Windows 任务计划程序） |
| 运行身份 | 当前用户，最高权限（`/RL HIGHEST`），隐藏窗口 |
| 执行链 | 计划任务 → `run-maintenance.ps1` → `codex exec --dangerously-bypass-approvals-and-sandbox`（全权限非交互）→ 维护循环 |

## 文件清单

| 文件 | 职责 |
|---|---|
| `maintenance.prompt.md` | 任务指令全文（与迁移前 ZCode 自动化逐字一致：MAINTENANCE-CYCLE Phase A–I + 项目参数 + 测试机门槛 + 提交措辞纪律 + 红线） |
| `run-maintenance.ps1` | 执行器：认证预检 → 定位 codex（PATH 优先，`npx @openai/codex` 兜底）→ 以项目根为工作目录非交互执行提示词 → 落日志、透传退出码 |
| `install-task.ps1` | 注册/更新 Windows 计划任务（幂等；重复执行安全） |
| `logs/` | 运行日志 `maintenance-YYYYMMDD-HHMMSS.log`（已 gitignore，含完整执行转录与退出码） |

## 安装 / 查询 / 卸载

```powershell
# 注册（或修复）计划任务——已由迁移过程自动执行过一次
powershell -ExecutionPolicy Bypass -File scripts\maintenance\install-task.ps1

# 查询下次运行时间与状态
schtasks /Query /TN "AutoDocCrawler 每日维护" /V /FO LIST

# 立即手动触发一次（验证用）
schtasks /Run /TN "AutoDocCrawler 每日维护"

# 卸载
schtasks /Delete /TN "AutoDocCrawler 每日维护" /F
```

## 前置依赖

1. **Codex 认证**（必需，未认证则任务中止并落明确日志）：
   - `codex login`（ChatGPT 账号），或
   - 设置环境变量 `OPENAI_API_KEY`（计划任务默认不继承交互式会话的环境变量；若用 key，请在「计划任务 → 属性 → 条件/环境」或用户级环境变量中固化）。
   - 本机未全局安装 codex CLI 时，执行器自动回退 `npx --yes @openai/codex@latest`（首次运行有下载耗时）。
2. **维护循环自身依赖**（由循环内按需使用，非本脚本职责）：Node ≥22.13.0、npm、GitLab token 文件、测试机 SSH 免密（`~/.ssh`）、`C:\Python314\python.exe`（paramiko 兜底）。

## 与迁移前 ZCode 自动化的关系

- 迁移前：ZCode 自动化 `automation-24f4d4b4-…`（cron `5 23 * * *`，同一提示词）。
- 迁移后：调度由 Windows 计划任务承担，执行由 Codex CLI 承担。
- **待办（需人工一步）**：在 ZCode 的 Automations 页面删除旧自动化条目，避免双轨执行。本仓库不持有 ZCode 自动化配置，无法由脚本代删。

## 安全说明

- 执行器使用 `--dangerously-bypass-approvals-and-sandbox`（全权限非交互）——这是与原 ZCode 执行行为一致的必要选择（维护循环需写仓库、跑测试、SSH 远程、git push）。风险等同于迁移前由 ZCode agent 在同一账户下执行；如需收敛权限，可将 `run-maintenance.ps1` 中的该旗标替换为 `-s workspace-write`（但 SSH 私钥读取与部分外部命令可能受限，需另行验证）。
- 执行器与循环均不读取、不回显任何密钥；认证预检只检查文件/环境变量存在性。
