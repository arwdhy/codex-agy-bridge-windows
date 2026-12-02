[CmdletBinding()]
param(
    [int]$Port = 18789,
    [string]$BindHost = "127.0.0.1"
)

$ErrorActionPreference = "Stop"
$BridgeRoot = Split-Path -Parent $PSScriptRoot

& (Join-Path $PSScriptRoot "autostart-bridge.ps1") -Remove
& (Join-Path $PSScriptRoot "stop-bridge.ps1") -Port $Port -BindHost $BindHost

$cfgResult = & node (Join-Path $BridgeRoot "src\configureCodex.js") --remove
if ($LASTEXITCODE -ne 0) { throw "Failed to remove agy-neon-bridge Codex configuration." }

Write-Host "Rollback complete. Native Codex OpenAI config, auth, and GPT models were restored:" -ForegroundColor Green
Write-Host $cfgResult
