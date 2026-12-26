[CmdletBinding()]
param(
  [string]$InfisicalPath = $(if ($env:INFISICAL_CLI_PATH) { $env:INFISICAL_CLI_PATH } else { 'infisical' }),
  [string]$ProjectId = $env:INFISICAL_PROJECT_ID,
  [string]$EnvName = 'dev',
  [string]$SecretPath = '/',
  [switch]$EvalLlm
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($ProjectId)) {
  Write-Error 'Set INFISICAL_PROJECT_ID or pass -ProjectId <id>'
  exit 1
}

$resolvedInfisical = $null
if (Test-Path -LiteralPath $InfisicalPath) {
  $resolvedInfisical = $InfisicalPath
} else {
  $cmd = Get-Command $InfisicalPath -ErrorAction SilentlyContinue
  if ($cmd) {
    $resolvedInfisical = $cmd.Source
  }
}
if (-not $resolvedInfisical) {
  Write-Error "Infisical CLI not found: $InfisicalPath (set INFISICAL_CLI_PATH or add 'infisical' to PATH)"
  exit 1
}

function Get-InfisicalSecret {
  param([Parameter(Mandatory = $true)][string]$Name)
  $value = & $resolvedInfisical secrets get $Name `
    --projectId=$ProjectId `
    --env=$EnvName `
    --path=$SecretPath `
    --plain `
    --silent 2>$null
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($value)) {
    throw "Missing or unreadable secret in Infisical: $Name (env=$EnvName, path=$SecretPath)"
  }
  return $value.Trim()
}

$prevHotelKey = $env:AZZURO_HOTEL_API_KEY
$prevDeepSeekKey = $env:DEEPSEEK_API_KEY

try {
  $env:AZZURO_HOTEL_API_KEY = Get-InfisicalSecret -Name 'AZZURO_HOTEL_API_KEY'
  $env:DEEPSEEK_API_KEY = Get-InfisicalSecret -Name 'DEEPSEEK_API_KEY'

  if ($EvalLlm) {
    Write-Host 'Starting scripts/eval-llm.ts with secrets loaded in memory from Infisical...'
    & npx tsx scripts/eval-llm.ts
  } else {
    Write-Host 'Starting Azzurro Hotel Operations Engine with secrets loaded in memory from Infisical...'
    & npx tsx src/index.ts
  }
  exit $LASTEXITCODE
} finally {
  $env:AZZURO_HOTEL_API_KEY = $prevHotelKey
  $env:DEEPSEEK_API_KEY = $prevDeepSeekKey
}
