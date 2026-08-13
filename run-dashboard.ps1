$ErrorActionPreference = 'Stop'
$toolRoot = $PSScriptRoot
$cliPath = Join-Path $toolRoot 'bin\label-job.js'
Set-Location -LiteralPath $toolRoot
$Host.UI.RawUI.WindowTitle = 'LABEL-JOB-DASHBOARD'
try {
    Write-Host '正在启动多任务可视化控制台……' -ForegroundColor Cyan
    & node $cliPath dashboard
    if ($LASTEXITCODE -ne 0) {
        Write-Host "控制台异常退出，状态码：$LASTEXITCODE" -ForegroundColor Red
    }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
}
