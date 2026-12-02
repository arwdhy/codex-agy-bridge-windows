[CmdletBinding()]
param(
    [int]$Port = 18789,
    [string]$BindHost = "127.0.0.1"
)

$ErrorActionPreference = "Continue"
$HealthUrl = "http://${BindHost}:${Port}/health"
$CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$ConfigToml = Join-Path $CodexHome "config.toml"
$NeonProfile = Join-Path $CodexHome "neon.config.toml"

Write-Host "=== AGY Neon ACP Bridge Status ===" -ForegroundColor Cyan
try {
    $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
    Write-Host "Bridge:    RUNNING (PID $($resp.diagnostics.pid)) at http://${BindHost}:${Port}/backend-api/codex" -ForegroundColor Green
    Write-Host ("Mode:      " + $resp.mode)
    Write-Host ("Models:    " + ($resp.models -join ", "))
    Write-Host ("Upstream:  " + $(if ($resp.upstream) { $resp.upstream } else { "none" }))
    Write-Host ("Proxy:     " + $(if ($resp.proxy) { $resp.proxy } else { "direct" }))
    Write-Host ("AGY Found: " + $resp.antigravityBinaryFound)
    Write-Host ("Sessions:  " + $resp.diagnostics.state.sessions)
    try {
        $u = Invoke-RestMethod -Uri "http://${BindHost}:${Port}/usage" -TimeoutSec 2 -ErrorAction Stop
        Write-Host ("AGY 5h:    turns=$($u.window5h.turns), handoffs=$($u.window5h.handoffs), totalTokens=$($u.window5h.totalTokens) (cached=$($u.window5h.cachedTokens))")
        Write-Host ("AGY 7d:    turns=$($u.window7d.turns), handoffs=$($u.window7d.handoffs), totalTokens=$($u.window7d.totalTokens)")
        if ($u.activeTurns -and $u.activeTurns.Count -gt 0) {
            foreach ($t in $u.activeTurns) {
                $ctxInfo = if ($null -ne $t.contextUsed -and $t.contextSize) { "$($t.contextUsed)/$($t.contextSize) ($($t.contextPercent)%)" } else { "pending" }
                Write-Host ("Active:    $($t.model) [$($t.state), $($t.ageSeconds)s, handoffs=$($t.handoffs), ctx=$ctxInfo]") -ForegroundColor Cyan
            }
        }
        Write-Host ("Usage UI:  http://${BindHost}:${Port}/usage/ui")
    } catch {
        # older bridge instance without /usage
    }
} catch {
    Write-Host "Bridge:    STOPPED (no response at $HealthUrl)" -ForegroundColor Yellow
}

$cfgText = if (Test-Path $ConfigToml) { Get-Content $ConfigToml -Raw } else { "" }
$hasProvider = $cfgText -match "agy-neon-bridge managed provider"
$hasDesktopRoute = $cfgText -match "(?m)^\s*openai_base_url\s*=.*#\s*agy-neon-bridge"
$hasUnmanagedBaseUrl = ($cfgText -match "(?m)^\s*openai_base_url\s*=") -and (-not $hasDesktopRoute)
$hasProfile = Test-Path $NeonProfile
$task = Get-ScheduledTask -TaskName "AGY-Neon-ACP-Bridge" -ErrorAction SilentlyContinue
$taskStatus = if ($task) { "INSTALLED ($($task.State))" } else { "NOT INSTALLED" }

Write-Host ("config.toml Desktop Hybrid route:          " + $hasDesktopRoute)
Write-Host ("config.toml [model_providers.antigravity]: " + $hasProvider)
Write-Host ("config.toml unmanaged openai_base_url:     " + $hasUnmanagedBaseUrl)
Write-Host ("neon.config.toml CLI profile present:      " + $hasProfile)
Write-Host ("Windows logon autostart task:              " + $taskStatus)
