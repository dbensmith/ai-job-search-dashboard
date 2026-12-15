<#
.SYNOPSIS
  Thin Windows wrapper for deploy/setup.mjs (all bootstrap logic lives there).
  Direct mode prepends the mise shims, trusts + installs via mise, runs
  `node deploy/setup.mjs` (under `op run --env-file .env --` only when
  app/.env holds op:// references), then settings + preflight. -BootstrapOnly
  skips trust/install/preflight; -SkipPreflight skips only preflight.
  -GuestLocal is opt-in only: nothing is added unless passed explicitly.
#>
[CmdletBinding()]
param([string] $TargetVault, [string] $Source, [string] $Vault, [string] $Hostname,
    [string[]] $Emails, [string] $Repo, [string] $GuestLocal, [string] $TokenItem,
    [switch] $KeepServiceAccount, [switch] $SkipPreflight, [switch] $DryRun, [switch] $BootstrapOnly)
$ErrorActionPreference = 'Stop'
$appRoot = Split-Path $PSScriptRoot -Parent
$repoRoot = Split-Path $appRoot -Parent
$shims = Join-Path $env:LOCALAPPDATA 'mise\shims'
if (Test-Path $shims) { $env:PATH = "$shims;$env:PATH" }
if (-not $BootstrapOnly -and -not $DryRun) {
    foreach ($cfg in @((Join-Path $repoRoot 'mise.toml'), (Join-Path $appRoot 'mise.toml'))) {
        if (Test-Path $cfg) { mise trust --quiet $cfg; if ($LASTEXITCODE -ne 0) { throw "mise trust failed with exit code $LASTEXITCODE" } }
    }
    Push-Location $appRoot
    try { mise install; if ($LASTEXITCODE -ne 0) { throw "mise install failed with exit code $LASTEXITCODE" } } finally { Pop-Location }
}
$target = @($TargetVault, $Vault, $env:OP_VAULT_BOOTSTRAP, 'ai-job-search-bootstrap') | Where-Object { $_ } | Select-Object -First 1
$env:OP_VAULT_BOOTSTRAP = $target
$source = @($Source, $env:usage_source) | Where-Object { $_ } | Select-Object -First 1
if (-not $source -and -not $BootstrapOnly) { $source = '1password' }
$nodeArgs = @()
if ($source) { $nodeArgs += @('--source', $source) }
$nodeArgs += @('--vault', $target)
if ($Hostname) { $nodeArgs += @('--hostname', $Hostname) }
if ($Emails) { $nodeArgs += @('--emails', (@($Emails) -join ',')) }
if ($Repo) { $nodeArgs += @('--repo', $Repo) }
if ($PSBoundParameters.ContainsKey('GuestLocal') -and $GuestLocal) { $nodeArgs += @('--guest-local', $GuestLocal) }
if ($TokenItem) { $nodeArgs += @('--token-item', $TokenItem) }
if ($KeepServiceAccount) { $nodeArgs += '--keep-service-account' }
if ($DryRun) { $nodeArgs += '--dry-run' }
if ($BootstrapOnly) { $nodeArgs += '--bootstrap-only' }
$envContent = if (Test-Path (Join-Path $appRoot '.env')) { Get-Content (Join-Path $appRoot '.env') -Raw } else { $null }
$useOpRun = -not $DryRun -and [bool] ($envContent -and ($envContent -match 'op://'))
Push-Location $appRoot
try {
    if ($useOpRun) { op run --env-file .env -- node deploy/setup.mjs @nodeArgs } else { node deploy/setup.mjs @nodeArgs }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally { Pop-Location }
if (-not $SkipPreflight -and -not $BootstrapOnly) {
    if ($DryRun) { Write-Host 'DRY-RUN: mise run settings'; Write-Host 'DRY-RUN: mise run preflight' }
    else {
        Push-Location $appRoot
        try { mise run settings; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; mise run preflight; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
        finally { Pop-Location }
    }
}
Write-Host "Done. Target vault: $target"
