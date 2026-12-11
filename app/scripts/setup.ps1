<#
.SYNOPSIS
  Windows wrapper for the dashboard deploy bootstrap (app/scripts/setup.sh).

.DESCRIPTION
  The bash setup script assumes a POSIX shell. On Windows this wrapper does the
  local harness work around it: put the mise shims on PATH, trust the mise
  configs, install the pinned app tools, optionally read the token, hostname
  and emails from an existing 1Password item, then run `mise run setup` with
  the 1Password source and finish with `mise run settings` + `mise run preflight`.

  Without -SourceVault/-SourceItem, `mise run setup` prompts for anything
  missing (the token prompt is hidden). Secrets are never printed; the token
  read from a source item is cleared from the environment when the step ends.

.PARAMETER Vault
  1Password vault for the deploy secrets. Defaults to $env:OP_VAULT_BOOTSTRAP,
  else ai-job-search-bootstrap. Created by setup if missing.

.PARAMETER SourceVault
  Vault holding an existing item to read credential/hostname/allowed_emails from.

.PARAMETER SourceItem
  Item name or ID in -SourceVault (field names credential/hostname/allowed_emails).

.PARAMETER Hostname
  Dashboard hostname. Overrides the source item.

.PARAMETER Emails
  Comma-separated Access sign-in emails. Overrides the source item.

.PARAMETER Repo
  GitHub owner/name to write settings to. Defaults to this clone's repo.

.PARAMETER SkipPreflight
  Do not run `mise run settings` and `mise run preflight` afterwards.

.PARAMETER DryRun
  Print the steps without running them.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File app\scripts\setup.ps1 -Vault ops-ai-job-search-bootstrap -SourceVault ops-ai-job-search -SourceItem <item-id>
#>
[CmdletBinding()]
param(
    [string] $Vault,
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

if (-not $Vault) {
    $Vault = $env:OP_VAULT_BOOTSTRAP
}
if (-not $Vault) {
    $Vault = 'ai-job-search-bootstrap'
}
$env:OP_VAULT_BOOTSTRAP = $Vault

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

function Read-OpField([string] $VaultName, [string] $Item, [string] $Field) {
    try {
        $value = op read "op://$VaultName/$Item/$Field" 2>$null
        if ($LASTEXITCODE -eq 0 -and $value) { return ($value | Out-String).Trim() }
    } catch { }
    return $null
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

$tokenFromSource = $false
if ($SourceItem -and -not $DryRun) {
    if (-not $SourceVault) { throw '-SourceVault is required with -SourceItem' }
    $readToken = Read-OpField $SourceVault $SourceItem 'credential'
    if ($readToken) {
        $env:CLOUDFLARE_API_TOKEN = $readToken
        $tokenFromSource = $true
    }
    if (-not $Hostname) { $Hostname = Read-OpField $SourceVault $SourceItem 'hostname' }
    if (-not $Emails) { $Emails = Read-OpField $SourceVault $SourceItem 'allowed_emails' }
}

try {
    $setupArgs = @('run', 'setup', '--source', '1password', '--vault', $Vault)
    if ($Hostname) { $setupArgs += @('--hostname', $Hostname) }
    if ($Emails) { $setupArgs += @('--emails', $Emails) }
    if ($Repo) { $setupArgs += @('--repo', $Repo) }

    Invoke-Step "mise $($setupArgs -join ' ')" {
        Push-Location $appRoot
        try { mise @setupArgs } finally { Pop-Location }
    }
}
finally {
    if ($tokenFromSource) { Remove-Item Env:CLOUDFLARE_API_TOKEN -ErrorAction SilentlyContinue }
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

Write-Host "Done. Bootstrap vault: $Vault"
