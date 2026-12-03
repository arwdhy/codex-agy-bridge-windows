[CmdletBinding()]
param(
    [int]$Port = 18789,
    [string]$BindHost = "127.0.0.1",
    [ValidateSet("desktop", "isolated")]
    [string]$Mode = "desktop",
    [ValidateSet("gemini-4-neon", "gemini-4-neon-high", "gemini-4-neon-xhigh")]
    [string]$DefaultModel = "gemini-4-neon",
    [switch]$SkipTests,
    [switch]$SkipModelCheck,
    [switch]$NoAutostart,
    [switch]$NoStart
)

$ErrorActionPreference = "Stop"
$BridgeRoot = Split-Path -Parent $PSScriptRoot
$BaseUrl = "http://${BindHost}:${Port}/backend-api/codex"

foreach ($cmd in @("node", "npm", "codex")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "Required command '$cmd' was not found on PATH."
    }
}

$nodeVer = (& node --version).Trim()
$verMatch = [regex]::Match($nodeVer, "\d+\.\d+\.\d+")
if (-not $verMatch.Success -or ([version]$verMatch.Value -lt [version]"22.15.0")) {
    throw "Node.js >= 22.15.0 is required (found $nodeVer)."
}

$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
$agyFallback = Join-Path $env:LOCALAPPDATA "agy\bin\agy.exe"
$agyExe = if ($agyCmd) { $agyCmd.Source } elseif (Test-Path $agyFallback) { $agyFallback } else { throw "Antigravity CLI (agy.exe) not found." }
Write-Host "Using Antigravity CLI: $agyExe" -ForegroundColor Cyan

if (-not $SkipModelCheck) {
    Write-Host "Checking live Antigravity models (requires Google login)..." -ForegroundColor Cyan
    $previousErrorAction = $ErrorActionPreference
    try {
        # Windows PowerShell 5.1 treats redirected native stderr as PowerShell errors.
        # agy writes progress there even when it exits successfully.
        $ErrorActionPreference = "Continue"
        $modelsOut = & $agyExe models 2>$null | Out-String
        $modelsExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    if ($modelsExitCode -ne 0) { throw "agy models failed. Run 'agy' to sign in with your Google account first." }
    if ($modelsOut -notmatch "gemini-4-neon-high") {
        throw "gemini-4-neon-high was not found in your live 'agy models' catalog."
    }
    Write-Host "Confirmed Gemini 4 Neon is available in your signed-in Antigravity account." -ForegroundColor Green
}

Push-Location $BridgeRoot
try {
    npm ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed in acp-bridge." }
    if (-not $SkipTests) {
        npm test
        if ($LASTEXITCODE -ne 0) { throw "acp-bridge tests failed; aborting installation." }
    }
} finally {
    Pop-Location
}

$effort = if ($DefaultModel -eq "gemini-4-neon-xhigh") { "xhigh" } else { "high" }
$cfgResult = & node (Join-Path $BridgeRoot "src\configureCodex.js") --mode $Mode --base-url $BaseUrl --model $DefaultModel --effort $effort
if ($LASTEXITCODE -ne 0) { throw "Failed to configure Codex Neon bridge route." }
Write-Host "Codex configured (mode=$Mode):" -ForegroundColor Green
Write-Host $cfgResult

if (-not $NoAutostart) {
    & (Join-Path $PSScriptRoot "autostart-bridge.ps1") -Port $Port -BindHost $BindHost -StartNow:(-not $NoStart)
} elseif (-not $NoStart) {
    & (Join-Path $PSScriptRoot "start-bridge.ps1") -Port $Port -BindHost $BindHost -Restart
}

Write-Host "`nUsage:" -ForegroundColor Cyan
if ($Mode -eq "desktop") {
    Write-Host "  Codex Desktop:         Restart Codex Desktop and select 'Gemini 4 Neon' and choose its reasoning effort in the model picker."
    Write-Host "  GPT-6.2 Sol / Astra:   Select directly in Codex Desktop (transparently forwarded to OpenAI)."
}
Write-Host "  Codex CLI (Neon):      codex -p neon  |  codex -p neon -m gemini-4-neon-xhigh"
Write-Host "  One-click rollback:    .\acp-bridge\scripts\rollback-neon.ps1"
