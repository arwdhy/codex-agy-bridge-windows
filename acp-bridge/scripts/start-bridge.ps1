[CmdletBinding()]
param(
    [int]$Port = 18789,
    [string]$BindHost = "127.0.0.1",
    [switch]$Restart,
    [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$BridgeRoot = Split-Path -Parent $PSScriptRoot
$Ctl = Join-Path $BridgeRoot "src\bridgeCtl.js"

if (-not $Foreground) {
    $task = Get-ScheduledTask -TaskName "AGY-Neon-ACP-Bridge" -ErrorAction SilentlyContinue
    if ($task -and $Port -eq 18789 -and $BindHost -eq "127.0.0.1") {
        if ($Restart) {
            & (Join-Path $PSScriptRoot "stop-bridge.ps1") -Port $Port -BindHost $BindHost
        }
        try {
            $h = Invoke-RestMethod -Uri "http://${BindHost}:${Port}/health" -TimeoutSec 2 -ErrorAction Stop
            if ($h.ok -eq $true -and $h.bridge -eq "agy-neon-codex-bridge") {
                Write-Host ("AGY Neon ACP Bridge is already running (PID " + $h.diagnostics.pid + ") at http://${BindHost}:${Port}/backend-api/codex") -ForegroundColor Green
                exit 0
            }
        } catch {
            # start via scheduled task
        }
        Start-ScheduledTask -TaskName "AGY-Neon-ACP-Bridge"
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 300
            try {
                $h = Invoke-RestMethod -Uri "http://${BindHost}:${Port}/health" -TimeoutSec 2 -ErrorAction Stop
                if ($h.ok -eq $true -and $h.bridge -eq "agy-neon-codex-bridge") {
                    Write-Host ("AGY Neon ACP Bridge started via Task Scheduler (PID " + $h.diagnostics.pid + ") on http://${BindHost}:${Port}/backend-api/codex") -ForegroundColor Green
                    exit 0
                }
            } catch {
                # wait
            }
        }
        throw "Failed to start AGY Neon ACP Bridge via scheduled task."
    }
}

$nodeArgs = @($Ctl, "start", "--host", $BindHost, "--port", "$Port")
if ($Restart) { $nodeArgs += "--restart" }
if ($Foreground) { $nodeArgs += "--foreground" }
& node @nodeArgs
if ($LASTEXITCODE -ne 0) { throw "Failed to start AGY Neon ACP Bridge." }
