#requires -Version 5.1
<#
.SYNOPSIS
  AutoDocCrawler 每日维护任务 · Codex 执行器
.DESCRIPTION
  由 Windows 计划任务「AutoDocCrawler 每日维护」每日 23:05 触发，
  以非交互 `codex exec` 全权执行 scripts/maintenance/maintenance.prompt.md
  定义的维护循环（Phase A-I），行为与迁移前的 ZCode 自动化任务一致。

  执行链：计划任务(23:05) -> run-maintenance.ps1 -> codex exec(全权限) -> 维护循环
  日志：scripts/maintenance/logs/maintenance-YYYYMMDD-HHMMSS.log（gitignored）

.NOTES
  凭据：codex 认证（~/.codex/auth.json 或 OPENAI_API_KEY）、GitLab token、
  测试机 SSH 均由 codex 在循环内按提示词运行时读取，本脚本不触碰任何密钥。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
# 项目根解析：PSCommandPath/MyCommand.Path 三级上溯（不用 $PSScriptRoot——相对路径 -File 调用时其为空的 5.1 怪癖）
$scriptPath = if ($PSCommandPath) { $PSCommandPath } else { $MyInvocation.MyCommand.Path }
if ([string]::IsNullOrEmpty($scriptPath)) { throw '无法解析脚本自身路径' }
$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptPath))
$promptPath = Join-Path $root 'scripts\maintenance\maintenance.prompt.md'
$logDir = Join-Path $root 'scripts\maintenance\logs'

if (-not (Test-Path -LiteralPath $promptPath)) {
    Write-Error "提示词文件缺失：$promptPath（迁移不完整，任务中止）"
    exit 1
}
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logPath = Join-Path $logDir "maintenance-$stamp.log"

function Log([string]$msg) {
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg"
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    Write-Host $line
}

Log "==== AutoDocCrawler 维护任务开始（codex 执行器）===="
Log "项目根：$root"

# ---- 1) codex 认证预检（不读取、不回显任何密钥；缺认证则明确失败）----
$authFile = Join-Path $HOME '.codex\auth.json'
if (-not (Test-Path -LiteralPath $authFile) -and -not $env:OPENAI_API_KEY) {
    Log "codex 未认证：未找到 ~/.codex/auth.json 且未设置 OPENAI_API_KEY。"
    Log "请先执行 'codex login'（或设置 OPENAI_API_KEY 环境变量），本任务未执行。"
    Log "==== 任务中止（exit=1）===="
    exit 1
}
Log "codex 认证预检通过（auth.json 或 OPENAI_API_KEY 存在）"

# ---- 2) codex 可执行文件定位：PATH 优先，npx 兜底（免全局安装）----
$codexCmd = Get-Command codex -ErrorAction SilentlyContinue
if ($codexCmd) {
    $invoke = $codexCmd.Source
    $prefix = @()
    Log "codex 可执行文件：$invoke（PATH）"
} else {
    $invoke = 'npx'
    $prefix = @('--yes', '@openai/codex@latest')
    Log "codex 不在 PATH，使用 npx 兜底：npx --yes @openai/codex@latest"
}

# ---- 3) 执行（提示词按位置参数传入；全权限非交互，与原 ZCode 执行行为一致）----
$prompt = Get-Content -Raw -LiteralPath $promptPath -Encoding UTF8
$started = Get-Date
Log "开始执行 codex exec（工作目录=$root，全权限非交互）..."
try {
    & $invoke @prefix exec $prompt '-C' $root '--dangerously-bypass-approvals-and-sandbox' 2>&1 |
        ForEach-Object { Add-Content -LiteralPath $logPath -Value $_ -Encoding UTF8 }
    $exit = $LASTEXITCODE
} catch {
    $exit = 1
    Log "执行器异常：$($_.Exception.Message)"
}
if ($null -eq $exit) { $exit = 0 }
$mins = [math]::Round(((Get-Date) - $started).TotalMinutes, 1)
Log "==== 维护任务结束 exit=$exit 耗时=${mins}min 日志=$logPath ===="
exit $exit
