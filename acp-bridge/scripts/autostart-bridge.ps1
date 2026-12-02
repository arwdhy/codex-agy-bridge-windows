[CmdletBinding()]
param(
    [int]$Port = 18789,
    [string]$BindHost = "127.0.0.1",
    [switch]$Remove,
    [switch]$Status,
    [switch]$StartNow
)

$ErrorActionPreference = "Stop"
$TaskName = "AGY-Neon-ACP-Bridge"
$BridgeRoot = Split-Path -Parent $PSScriptRoot
$DaemonJs = Join-Path $BridgeRoot "src\daemonEntry.js"

if ($Status) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Host "Autostart task '$TaskName': NOT INSTALLED" -ForegroundColor Yellow
        exit 0
    }
    Write-Host ("Autostart task '$TaskName': INSTALLED (State: " + $task.State + ")") -ForegroundColor Green
    exit 0
}

if ($Remove) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        if ($task.State -eq "Running") {
            Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 400
        }
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed Windows logon autostart task '$TaskName'." -ForegroundColor Green
    } else {
        Write-Host "Autostart task '$TaskName' is not installed." -ForegroundColor Yellow
    }
    exit 0
}

$nodeCmd = Get-Command node -ErrorAction Stop
$nodeExe = $nodeCmd.Source
$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
$argLine = "--headless `"$nodeExe`" `"$DaemonJs`" --host $BindHost --port $Port"

$action = New-ScheduledTaskAction -Execute $conhost -Argument $argLine -WorkingDirectory $BridgeRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description "Silent background Windows ACP bridge for Codex Desktop + Antigravity Gemini 4 Neon" `
    -Force | Out-Null

Write-Host "Registered Windows logon autostart task '$TaskName' (silent conhost headless)." -ForegroundColor Green

if ($StartNow) {
    $existing = Get-ScheduledTask -TaskName $TaskName
    if ($existing.State -eq "Running") {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }
    Start-ScheduledTask -TaskName $TaskName
    $deadline = (Get-Date).AddSeconds(10)
    $healthy = $false
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 300
        try {
            $resp = Invoke-RestMethod -Uri "http://${BindHost}:${Port}/health" -TimeoutSec 2 -ErrorAction Stop
            if ($resp.ok -eq $true -and $resp.bridge -eq "agy-neon-codex-bridge") {
                $healthy = $true
                Write-Host ("AGY Neon ACP Bridge running via Task Scheduler (PID " + $resp.diagnostics.pid + ") at http://${BindHost}:${Port}/backend-api/codex") -ForegroundColor Green
                break
            }
        } catch {
            # keep waiting
        }
    }
    if (-not $healthy) {
        throw "Autostart task was started but bridge did not become healthy at http://${BindHost}:${Port}/health."
    }
}
