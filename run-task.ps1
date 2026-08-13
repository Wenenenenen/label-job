param(
    [string]$TaskId = ''
)

$ErrorActionPreference = 'Stop'
$toolRoot = $PSScriptRoot
$profilesRoot = Join-Path $toolRoot 'jobs'
$configTemplate = Join-Path $toolRoot 'task-config.example.json'
$promptTemplate = Join-Path $toolRoot 'original-prompt.example.md'
$legacyConfigPath = Join-Path $toolRoot 'task-config.json'
$legacyPromptPath = Join-Path $toolRoot 'original-prompt.md'
$cliPath = Join-Path $toolRoot 'bin\label-job.js'

Set-Location -LiteralPath $toolRoot

function Save-TaskConfig {
    param(
        [string]$Path,
        [object]$Config
    )
    $Config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $Path -Encoding UTF8
}

function Initialize-TaskProfile {
    param([string]$NewTaskId)

    if ($NewTaskId -notmatch '^\d+$') {
        throw '任务分包 ID 必须全部由数字组成。'
    }
    $profileDirectory = Join-Path $profilesRoot $NewTaskId
    if (Test-Path -LiteralPath $profileDirectory) {
        throw "任务配置已经存在：$profileDirectory"
    }
    New-Item -ItemType Directory -Path $profileDirectory -Force | Out-Null
    $configPath = Join-Path $profileDirectory 'task-config.json'
    $promptPath = Join-Path $profileDirectory 'original-prompt.md'
    Copy-Item -LiteralPath $configTemplate -Destination $configPath
    Copy-Item -LiteralPath $promptTemplate -Destination $promptPath
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $config.task_id = $NewTaskId
    $config.prompt_file = 'original-prompt.md'
    $config.build = [PSCustomObject]@{
        type = 'auto'
        entry = ''
        seed = $null
    }
    $config.automation = [PSCustomObject]@{
        open_page_after_round = $true
        package_when_passed = $true
    }
    Save-TaskConfig -Path $configPath -Config $config
    Write-Host ''
    Write-Host "已创建独立任务配置：$profileDirectory" -ForegroundColor Green
    Write-Host '请填写配置和原始 Prompt，保存后再次双击 run-task.cmd。' -ForegroundColor Yellow
    Start-Process notepad.exe -ArgumentList $configPath
    Start-Process notepad.exe -ArgumentList $promptPath
}

function Import-LegacyProfile {
    if (-not (Test-Path -LiteralPath $legacyConfigPath)) { return }
    try {
        $legacyConfig = Get-Content -LiteralPath $legacyConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $legacyTaskId = [string]$legacyConfig.task_id
        if ($legacyTaskId -notmatch '^\d+$') { return }
        $profileDirectory = Join-Path $profilesRoot $legacyTaskId
        if (Test-Path -LiteralPath $profileDirectory) { return }
        New-Item -ItemType Directory -Path $profileDirectory -Force | Out-Null
        $profileConfigPath = Join-Path $profileDirectory 'task-config.json'
        $profilePromptPath = Join-Path $profileDirectory 'original-prompt.md'
        if (-not [System.IO.Path]::IsPathRooted([string]$legacyConfig.task_root)) {
            $legacyConfig.task_root = [System.IO.Path]::GetFullPath((Join-Path $toolRoot ([string]$legacyConfig.task_root)))
        }
        if (-not [string]::IsNullOrWhiteSpace([string]$legacyConfig.assets_directory) -and
            -not [System.IO.Path]::IsPathRooted([string]$legacyConfig.assets_directory)) {
            $legacyConfig.assets_directory = [System.IO.Path]::GetFullPath((Join-Path $toolRoot ([string]$legacyConfig.assets_directory)))
        }
        $legacyConfig.prompt_file = 'original-prompt.md'
        if ($null -ne $legacyConfig.automation -and
            $legacyConfig.automation.PSObject.Properties.Name -contains 'capture_claude_window') {
            $legacyConfig.automation.PSObject.Properties.Remove('capture_claude_window')
        }
        Save-TaskConfig -Path $profileConfigPath -Config $legacyConfig
        if (Test-Path -LiteralPath $legacyPromptPath) {
            Copy-Item -LiteralPath $legacyPromptPath -Destination $profilePromptPath
        } else {
            Copy-Item -LiteralPath $promptTemplate -Destination $profilePromptPath
        }
        Write-Host "已将原有任务迁移为独立配置：$legacyTaskId" -ForegroundColor Green
    } catch {
        Write-Host "原有根目录配置未能自动迁移：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Select-TaskProfile {
    $profileIds = @(
        Get-ChildItem -LiteralPath $profilesRoot -Directory -ErrorAction SilentlyContinue |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'task-config.json') } |
            Select-Object -ExpandProperty Name |
            Sort-Object
    )
    Write-Host ''
    Write-Host '可启动的独立任务：' -ForegroundColor Cyan
    if ($profileIds.Count -eq 0) {
        Write-Host '- 暂无任务' -ForegroundColor DarkGray
    } else {
        foreach ($id in $profileIds) { Write-Host "- $id" }
    }
    Write-Host '- N：新建任务' -ForegroundColor Green
    while ($true) {
        $choice = (Read-Host '请输入任务 ID，或输入 N 新建任务').Trim()
        if ($choice -match '^(?i:n|new)$') { return 'NEW' }
        if ($profileIds -contains $choice) { return $choice }
        Write-Host '输入无效，请输入上面列出的任务 ID 或 N。' -ForegroundColor Yellow
    }
}

try {
    New-Item -ItemType Directory -Path $profilesRoot -Force | Out-Null
    Import-LegacyProfile

    if ([string]::IsNullOrWhiteSpace($TaskId)) {
        $TaskId = Select-TaskProfile
    }
    if ($TaskId -eq 'NEW') {
        $newTaskId = (Read-Host '请输入新任务的分包 ID').Trim()
        Initialize-TaskProfile -NewTaskId $newTaskId
        return
    }
    if ($TaskId -notmatch '^\d+$') {
        throw '任务分包 ID 必须全部由数字组成。'
    }

    $profileDirectory = Join-Path $profilesRoot $TaskId
    $configPath = Join-Path $profileDirectory 'task-config.json'
    $promptPath = Join-Path $profileDirectory 'original-prompt.md'
    if (-not (Test-Path -LiteralPath $configPath)) {
        throw "没有找到任务 $TaskId 的独立配置。请不带参数双击 run-task.cmd 后选择 N 新建。"
    }
    if (-not (Test-Path -LiteralPath $promptPath)) {
        Copy-Item -LiteralPath $promptTemplate -Destination $promptPath
        Write-Host '缺少原始 Prompt 文件，已重新生成并打开。' -ForegroundColor Yellow
        Start-Process notepad.exe -ArgumentList $promptPath
        return
    }

    $Host.UI.RawUI.WindowTitle = "LABEL-JOB-MONITOR-$TaskId"
    Write-Host "正在启动任务 $TaskId 的自动作业流程……" -ForegroundColor Cyan
    Write-Host "独立配置目录：$profileDirectory" -ForegroundColor DarkGray
    & node $cliPath auto $configPath
    $exitCode = $LASTEXITCODE
    Write-Host ''
    if ($exitCode -eq 0) {
        Write-Host "任务 $TaskId 已正常结束。" -ForegroundColor Green
    } else {
        Write-Host "任务 $TaskId 未完成，退出码：$exitCode" -ForegroundColor Red
        Write-Host '请查看上方错误信息；本窗口不会自动关闭。' -ForegroundColor Yellow
    }
} catch {
    Write-Host ''
    Write-Host '启动器发生错误：' -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
    Write-Host '本窗口不会自动关闭。' -ForegroundColor Yellow
}
