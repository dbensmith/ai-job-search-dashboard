<#
.SYNOPSIS
  Windows wrapper for the dashboard deploy bootstrap (app/scripts/setup.sh).

.DESCRIPTION
  The bash setup script assumes a POSIX shell. On Windows this wrapper does the
  local harness work around it: put the mise shims on PATH, trust the mise
  configs, install the pinned app tools, then run `mise run setup` with the
  1Password source and finish with `mise run settings` + `mise run preflight`.

  Source values come from `op run --env-file app/.env`, the same mechanism the
  deploy tasks use: `app/.env` holds `op://` references (populated from the
  committed `app/.env.example` template), and `op` resolves them into environment
  variables for the setup process only. No `op read` calls, nothing printed,
  nothing written to disk in resolved form.

.PARAMETER TargetVault
  1Password vault setup writes the canonical deploy items to.
  Defaults to $env:OP_VAULT_BOOTSTRAP, else ai-job-search-bootstrap.
  Created by setup if missing.

.PARAMETER SourceVault
  Vault holding an existing item to reference from app/.env.

.PARAMETER SourceItem
  Item name or ID in -SourceVault whose credential/hostname/allowed_emails
  fields the template references. Used only to populate
  app/.env from the template when app/.env does not exist yet.

.PARAMETER Hostname
  Dashboard hostname. Overrides the app/.env reference.

.PARAMETER Emails
  Comma-separated Access sign-in emails. Overrides the app/.env reference.

.PARAMETER Repo
  GitHub owner/name to write settings to. Defaults to this clone's repo.

.PARAMETER SkipPreflight
  Do not run `mise run settings` and `mise run preflight` afterwards.

.PARAMETER DryRun
  Print the steps without running them.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File app\scripts\setup.ps1 -TargetVault ops-ai-job-search-bootstrap -SourceVault ops-ai-job-search -SourceItem <item-id>

.EXAMPLE
  Copy-Item app\.env.example app\.env   # fill in the op:// references by hand
  powershell -ExecutionPolicy Bypass -File app\scripts\setup.ps1 -TargetVault ops-ai-job-search-bootstrap
#>
[CmdletBinding()]
param(
    [string] $TargetVault,
    [string] $SourceVault,
    [string] $SourceItem,
    [string] $Hostname,
    [string] $Emails,
    [string] $Repo,
    [switch] $SkipPreflight,
    [switch] $DryRun
)

$ErrorActionPreference = 'Stop'

$appRoot = Split-Path $PSScriptRoot -Parent
$repoRoot = Split-Path $appRoot -Parent
$envFile = Join-Path $appRoot '.env'
$templateFile = Join-Path $appRoot '.env.example'

if (-not $TargetVault) {
    $TargetVault = $env:OP_VAULT_BOOTSTRAP
}
if (-not $TargetVault) {
    $TargetVault = 'ai-job-search-bootstrap'
}
$env:OP_VAULT_BOOTSTRAP = $TargetVault

$shims = Join-Path $env:LOCALAPPDATA 'mise\shims'
if (Test-Path $shims) {
    $env:PATH = "$shims;$env:PATH"
}

function Invoke-Step([string] $Name, [scriptblock] $Block) {
    if ($DryRun) {
        Write-Host "DRY-RUN: $Name"
        return
    }
    Write-Host "==> $Name"
    & $Block
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed with exit code $LASTEXITCODE"
    }
}

Invoke-Step 'Trust mise configs' {
    foreach ($cfg in @((Join-Path $repoRoot 'mise.toml'), (Join-Path $appRoot 'mise.toml'))) {
        if (Test-Path $cfg) { mise trust --quiet $cfg }
    }
}

Invoke-Step 'Install app tools (mise install)' {
    Push-Location $appRoot
    try { mise install } finally { Pop-Location }
}

$useOpRun = $false
if ($SourceItem) {
    if (-not $SourceVault) { throw '-SourceVault is required with -SourceItem' }
    if (-not (Test-Path $envFile)) {
        if (-not (Test-Path $templateFile)) {
            throw "app/.env.example not found; copy app/.env.example to app/.env and fill in the op:// references"
        }
        Invoke-Step 'Populate app/.env from app/.env.example' {
            $text = Get-Content $templateFile -Raw
            $text = $text.Replace('<bootstrap-vault>', $TargetVault)
            $text = $text.Replace('<source-vault>', $SourceVault)
            $text = $text.Replace('<source-item>', $SourceItem)
            Set-Content -Path $envFile -Value $text -Encoding utf8 -NoNewline
            Write-Host "wrote $envFile (op:// references only)"
        }
    }
    else {
        Write-Host "using existing app/.env (op:// references resolved by op run)"
    }
    $useOpRun = $true
}
elseif (Test-Path $envFile) {
    $useOpRun = $true
}

$setupArgs = @('run', 'setup', '--source', '1password', '--vault', $TargetVault)
if ($Hostname) { $setupArgs += @('--hostname', $Hostname) }
if ($Emails) { $setupArgs += @('--emails', $Emails) }
if ($Repo) { $setupArgs += @('--repo', $Repo) }

if ($useOpRun) {
    $setupLabel = "op run --env-file app/.env -- mise $($setupArgs -join ' ')"
}
else {
    $setupLabel = "mise $($setupArgs -join ' ')"
}

Invoke-Step $setupLabel {
    Push-Location $appRoot
    try {
        if ($useOpRun) {
            op run --env-file .env -- mise @setupArgs
        }
        else {
            mise @setupArgs
        }
    }
    finally { Pop-Location }
}

if (-not $SkipPreflight) {
    Invoke-Step 'mise run settings' {
        Push-Location $appRoot
        try { mise run settings } finally { Pop-Location }
    }
    Invoke-Step 'mise run preflight' {
        Push-Location $appRoot
        try { mise run preflight } finally { Pop-Location }
    }
}

Write-Host "Done. Target vault: $TargetVault"
