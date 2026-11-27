#requires -Version 5.1
<#
.SYNOPSIS
  注册/更新 Windows 计划任务「AutoDocCrawler 每日维护」（每日 23:05）。
.DESCRIPTION
  触发规则与迁移前 ZCode 自动化完全一致：每天 23:05 执行一次。
  卸载：schtasks /Delete /TN "AutoDocCrawler 每日维护" /F
  查询：schtasks /Query /TN "AutoDocCrawler 每日维护" /V /FO LIST
#>
[CmdletBinding()]
param(
    [string]$TaskName = 'AutoDocCrawler 每日维护',
    [string]$StartTime = '23:05'
)

$ErrorActionPreference = 'Stop'
# 项目根解析：PSCommandPath/MyCommand.Path 三级上溯（不用 $PSScriptRoot——相对路径 -File 调用时其为空的 5.1 怪癖）
$scriptPath = if ($PSCommandPath) { $PSCommandPath } else { $MyInvocation.MyCommand.Path }
if ([string]::IsNullOrEmpty($scriptPath)) { throw '无法解析脚本自身路径' }
$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptPath))
$runner = Join-Path $root 'scripts\maintenance\run-maintenance.ps1'
if (-not (Test-Path -LiteralPath $runner)) {
    Write-Error "执行器缺失：$runner"
    exit 1
}

# 动作：以 SYSTEM 无关的当前用户身份运行；窗口隐藏；超时 4 小时（维护循环含测试机部署，可能长跑）
$action = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`""
# 存在性查询：schtasks 对不存在的任务返回非零 + stderr，需容错（ErrorActionPreference=Stop 下不能直接调）
$exists = $false
try { schtasks /Query /TN $TaskName 2>$null | Out-Null; if ($LASTEXITCODE -eq 0) { $exists = $true } } catch { $exists = $false }
if ($exists) {
    Write-Host "计划任务已存在，更新触发规则…"
    schtasks /Change /TN $TaskName /TR $action | Out-Null
} else {
    Write-Host "创建计划任务：$TaskName（每日 $StartTime）"
}
# 不加 /RL HIGHEST：维护执行器无需管理员权限（npm/git/ssh 均以当前用户身份运行），
# 且普通权限可免 UAC 提权直接注册；如需提权运行请手动加 /RL HIGHEST 并以管理员身份执行本脚本。
schtasks /Create /TN $TaskName /TR $action /SC DAILY /ST $StartTime /F |
    Select-String -Pattern 'SUCCESS|ERROR' -Context 0,1
if ($LASTEXITCODE -ne 0) { Write-Error "schtasks /Create 失败 exit=$LASTEXITCODE"; exit 1 }

Write-Host ""
Write-Host "== 注册完成，条目如下 =="
schtasks /Query /TN $TaskName /V /FO LIST |
    Select-String -Pattern 'TaskName|Next Run Time|Status|Schedule Type|Start Time|Task To Run'
