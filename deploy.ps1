<#
.SYNOPSIS
  One-command deployment of Grenada Google Ads MCP to Cloudflare Workers.

.DESCRIPTION
  Creates the D1 database and KV namespaces, writes their ids into
  wrangler.jsonc, pushes the secrets, applies the migrations and deploys.

  Safe to re-run: existing resources are reused, and the encryption keys are
  only generated once (they are written to .deploy-keys.local.txt).

.EXAMPLE
  # Deploy with placeholder Google credentials (everything boots, Google calls fail):
  .\deploy.ps1

.EXAMPLE
  # Deploy with the real Google credentials:
  .\deploy.ps1 -GoogleClientId "123.apps.googleusercontent.com" `
               -GoogleClientSecret "GOCSPX-..." `
               -DeveloperToken "abc123"
#>
[CmdletBinding()]
param(
  [string]$GoogleClientId,
  [string]$GoogleClientSecret,
  [string]$DeveloperToken,
  [string]$WorkerName = "grenada-google-ads-mcp",
  [string]$DatabaseName = "grenada_google_ads_mcp",
  [switch]$SkipTests
)

# Windows PowerShell 5.1 wraps a native command's stderr in ErrorRecords, which
# would abort the script under "Stop" even when the command succeeded. Exit
# codes are checked explicitly instead.
$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot

function Step($text) { Write-Host "`n=== $text ===" -ForegroundColor Cyan }
function Ok($text)   { Write-Host "  OK  $text" -ForegroundColor Green }
function Warn($text) { Write-Host "  !!  $text" -ForegroundColor Yellow }
function Die($text)  { Write-Host "`nFAILED: $text" -ForegroundColor Red; exit 1 }

function Invoke-Wrangler {
  param([string[]]$WranglerArgs)
  $lines = & npx wrangler @WranglerArgs 2>&1 |
    ForEach-Object { $_.ToString() } |
    # PS 5.1 renders blank stderr lines as this placeholder; drop the noise.
    Where-Object { $_ -ne "System.Management.Automation.RemoteException" }
  return ($lines -join "`n")
}

# ---------------------------------------------------------------------------
Step "1/8  Checking Cloudflare authentication"

$who = Invoke-Wrangler @("whoami")
if ($who -match "Not logged in|CLOUDFLARE_API_TOKEN|non-interactive") {
  Write-Host $who
  Die @"
Not authenticated with Cloudflare.

Do ONE of these, then re-run this script:

  A) In an interactive terminal:
       npx wrangler login

  B) Create an API token at
       https://dash.cloudflare.com/profile/api-tokens
     using the 'Edit Cloudflare Workers' template, then:
       `$env:CLOUDFLARE_API_TOKEN = "<your-token>"
       .\deploy.ps1
"@
}
Ok "Authenticated"
Write-Host ($who -split "`n" | Select-String -Pattern "@|Account" | Select-Object -First 4)

# ---------------------------------------------------------------------------
Step "2/8  Running the test suite"

if ($SkipTests) {
  Warn "Skipped by request"
} else {
  & npx tsc --noEmit
  if ($LASTEXITCODE -ne 0) { Die "Typecheck failed. Fix it before deploying." }
  & npx vitest run
  if ($LASTEXITCODE -ne 0) { Die "Tests failed. Nothing was deployed." }
  Ok "Typecheck clean, tests green"
}

# ---------------------------------------------------------------------------
Step "3/8  Creating the D1 database"

$existingDbs = Invoke-Wrangler @("d1", "list", "--json")
$databaseId = $null
try {
  $parsed = $existingDbs | ConvertFrom-Json
  $match = $parsed | Where-Object { $_.name -eq $DatabaseName } | Select-Object -First 1
  if ($match) { $databaseId = $match.uuid }
} catch { }

if ($databaseId) {
  Ok "Reusing existing database '$DatabaseName' ($databaseId)"
} else {
  $created = Invoke-Wrangler @("d1", "create", $DatabaseName)
  Write-Host $created
  if ($created -match '"?database_id"?\s*[:=]\s*"([0-9a-f-]{36})"') {
    $databaseId = $Matches[1]
  } else {
    # Fall back to listing again; creation may have succeeded regardless.
    $again = Invoke-Wrangler @("d1", "list", "--json")
    try {
      $databaseId = ($again | ConvertFrom-Json | Where-Object { $_.name -eq $DatabaseName } | Select-Object -First 1).uuid
    } catch { }
  }
  if (-not $databaseId) { Die "Could not determine the D1 database id." }
  Ok "Created database ($databaseId)"
}

# ---------------------------------------------------------------------------
Step "4/8  Creating the KV namespaces"

function Get-KvId {
  param([string]$Binding)

  $title = "$WorkerName-$Binding"
  $list = Invoke-Wrangler @("kv", "namespace", "list")
  try {
    $json = $list | ConvertFrom-Json
    $found = $json | Where-Object { $_.title -eq $title } | Select-Object -First 1
    if ($found) { return $found.id }
  } catch { }

  $created = Invoke-Wrangler @("kv", "namespace", "create", $Binding)
  if ($created -match '"?id"?\s*[:=]\s*"([0-9a-f]{32})"') { return $Matches[1] }

  $list = Invoke-Wrangler @("kv", "namespace", "list")
  try {
    $found = ($list | ConvertFrom-Json) | Where-Object { $_.title -eq $title } | Select-Object -First 1
    if ($found) { return $found.id }
  } catch { }

  return $null
}

$oauthKvId = Get-KvId -Binding "OAUTH_KV"
if (-not $oauthKvId) { Die "Could not create or find the OAUTH_KV namespace." }
Ok "OAUTH_KV  $oauthKvId"

$cacheKvId = Get-KvId -Binding "CACHE_KV"
if (-not $cacheKvId) { Die "Could not create or find the CACHE_KV namespace." }
Ok "CACHE_KV  $cacheKvId"

# ---------------------------------------------------------------------------
Step "5/8  Writing the ids into wrangler.jsonc"

$configPath = Join-Path $PSScriptRoot "wrangler.jsonc"
$config = Get-Content $configPath -Raw

$config = $config -replace 'REPLACE_WITH_D1_DATABASE_ID', $databaseId
$config = $config -replace 'REPLACE_WITH_OAUTH_KV_ID', $oauthKvId
$config = $config -replace 'REPLACE_WITH_CACHE_KV_ID', $cacheKvId

Set-Content -Path $configPath -Value $config -Encoding utf8
Ok "wrangler.jsonc updated"

# ---------------------------------------------------------------------------
Step "6/8  Pushing the secrets"

$keysPath = Join-Path $PSScriptRoot ".deploy-keys.local.txt"

function New-Key {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return [Convert]::ToBase64String($bytes)
}

if (Test-Path $keysPath) {
  $saved = Get-Content $keysPath -Raw
  $tokenKey  = ([regex]::Match($saved, 'TOKEN_ENCRYPTION_KEY=(.+)')).Groups[1].Value.Trim()
  $cookieKey = ([regex]::Match($saved, 'MCP_COOKIE_ENCRYPTION_KEY=(.+)')).Groups[1].Value.Trim()
  Ok "Reusing the encryption keys from .deploy-keys.local.txt"
} else {
  $tokenKey = New-Key
  $cookieKey = New-Key
  @"
# Grenada Google Ads MCP - generated encryption keys
# KEEP THIS FILE. Losing TOKEN_ENCRYPTION_KEY makes every stored Google refresh
# token unreadable, and all users would have to reconnect.
# This file is git-ignored. Back it up somewhere safe.
TOKEN_ENCRYPTION_KEY=$tokenKey
MCP_COOKIE_ENCRYPTION_KEY=$cookieKey
"@ | Set-Content -Path $keysPath -Encoding utf8
  Ok "Generated new encryption keys -> .deploy-keys.local.txt (back this file up)"
}

if (-not $GoogleClientId)     { $GoogleClientId     = "PLACEHOLDER_GOOGLE_OAUTH_CLIENT_ID.apps.googleusercontent.com" }
if (-not $GoogleClientSecret) { $GoogleClientSecret = "PLACEHOLDER_GOOGLE_OAUTH_CLIENT_SECRET" }
if (-not $DeveloperToken)     { $DeveloperToken     = "PLACEHOLDER_DEVELOPER_TOKEN" }

$usingPlaceholders = $GoogleClientId -like "PLACEHOLDER*"

function Set-Secret {
  param([string]$Name, [string]$Value)
  $Value | & npx wrangler secret put $Name 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { Ok "secret $Name" } else { Die "Could not set secret $Name" }
}

Set-Secret -Name "GOOGLE_OAUTH_CLIENT_ID"     -Value $GoogleClientId
Set-Secret -Name "GOOGLE_OAUTH_CLIENT_SECRET" -Value $GoogleClientSecret
Set-Secret -Name "GOOGLE_ADS_DEVELOPER_TOKEN" -Value $DeveloperToken
Set-Secret -Name "TOKEN_ENCRYPTION_KEY"       -Value $tokenKey
Set-Secret -Name "MCP_COOKIE_ENCRYPTION_KEY"  -Value $cookieKey

if ($usingPlaceholders) {
  Warn "Google credentials are PLACEHOLDERS. The site will serve, but every Google call will fail until you replace them."
}

# ---------------------------------------------------------------------------
Step "7/8  Applying the D1 migrations"

$env:CI = "1"
$migrate = Invoke-Wrangler @("d1", "migrations", "apply", "DB", "--remote")
Write-Host $migrate
if ($migrate -match "ERROR") { Die "Migrations failed." }
Ok "Migrations applied"

# ---------------------------------------------------------------------------
Step "8/8  Deploying"

$deploy = Invoke-Wrangler @("deploy")
Write-Host $deploy
if ($deploy -match "ERROR") { Die "Deploy failed." }

$workerUrl = $null
if ($deploy -match "(https://[a-z0-9\-\.]+\.workers\.dev)") { $workerUrl = $Matches[1] }

if ($workerUrl) {
  # Point PUBLIC_BASE_URL at the live deployment so the OAuth metadata is exact.
  $config = Get-Content $configPath -Raw
  $config = $config -replace '"PUBLIC_BASE_URL": "[^"]*"', "`"PUBLIC_BASE_URL`": `"$workerUrl`""
  Set-Content -Path $configPath -Value $config -Encoding utf8

  Write-Host "`n  Re-deploying so PUBLIC_BASE_URL matches the live URL..." -ForegroundColor DarkGray
  $deploy2 = Invoke-Wrangler @("deploy")
  if ($deploy2 -match "ERROR") { Warn "Second deploy failed; the first one is still live." }
}

# ---------------------------------------------------------------------------
Write-Host "`n============================================================" -ForegroundColor Green
Write-Host " Deployed" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green

if ($workerUrl) {
  Write-Host ""
  Write-Host "  Site:          $workerUrl"
  Write-Host "  Health check:  $workerUrl/health"
  Write-Host "  MCP endpoint:  $workerUrl/mcp"
  Write-Host ""
  Write-Host "  Add this redirect URI to your Google Cloud OAuth client:" -ForegroundColor Yellow
  Write-Host "    $workerUrl/google/callback"
} else {
  Warn "Could not read the deployment URL from the output; check the log above."
}

Write-Host ""
Write-Host "  Next steps:"
if ($usingPlaceholders) {
  Write-Host "    1. Replace the Google credentials:"
  Write-Host "         .\deploy.ps1 -GoogleClientId '...' -GoogleClientSecret '...' -DeveloperToken '...'"
  Write-Host "    2. Add the redirect URI above in Google Cloud Console."
  Write-Host "    3. Open the site and connect your Google Ads account."
} else {
  Write-Host "    1. Add the redirect URI above in Google Cloud Console."
  Write-Host "    2. Open the site and connect your Google Ads account."
}
Write-Host ""
Write-Host "  Back up .deploy-keys.local.txt - it is the key to every stored token."
Write-Host ""
