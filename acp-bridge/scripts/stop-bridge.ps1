[CmdletBinding()]
param(
    [int]$Port = 18789,
    [string]$BindHost = "127.0.0.1"
)

$ErrorActionPreference = "Stop"
$BridgeRoot = Split-Path -Parent $PSScriptRoot
$Ctl = Join-Path $BridgeRoot "src\bridgeCtl.js"

$task = Get-ScheduledTask -TaskName "AGY-Neon-ACP-Bridge" -ErrorAction SilentlyContinue
if ($task -and $task.State -eq "Running") {
    Stop-ScheduledTask -TaskName "AGY-Neon-ACP-Bridge" -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
}

& node $Ctl "stop" "--host" $BindHost "--port" "$Port"
if ($LASTEXITCODE -ne 0) { throw "Failed to stop AGY Neon ACP Bridge." }
