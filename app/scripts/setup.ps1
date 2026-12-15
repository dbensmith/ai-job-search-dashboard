<#
.SYNOPSIS
  Bootstrap for a fresh dashboard deployment on Windows (native PowerShell).

.DESCRIPTION
  Windows counterpart of scripts/setup.sh, with no bash anywhere in the path.
  Run directly for the interactive flow (trusts the mise configs, installs the
  app tools, runs the bootstrap, then settings + preflight), or via
  `mise run setup`, whose run_windows command invokes this script with
  -BootstrapOnly and passes mise's usage flags through the environment.

  1password mode creates the vault (if missing) and the three items
  app/1password.env references: the API Credential
  ai-job-search-cloudflare-deploy-token (token, valid-from and expiry dates
  read from Cloudflare), the Secure Note ai-job-search-deploy-settings
  (hostname, allowed_emails) and the Password item ai-job-search-tf-encryption
  (state key JSON, concealed, created once). It creates the CI service account
  (read and write on that vault only), stores its token as the GitHub secret
  OP_SERVICE_ACCOUNT_TOKEN, records OP_VAULT_BOOTSTRAP, and removes the
  Cloudflare GitHub secrets so both sources never coexist.

  env mode stores the three settings and TF_ENCRYPTION as GitHub secrets
  instead and removes OP_VAULT_BOOTSTRAP. The state encryption key is
  generated once and kept across modes and re-runs; losing it makes the
  stored OpenTofu state unreadable.

  Secrets go to op/gh on stdin, never on a command line, and are never printed.
  The Cloudflare token is minted by hand first (app/DEPLOY.md step 1) and
  belongs in the target (bootstrap) vault only — never stage it in a vault
  agents can read. Needs gh (signed in, admin on the repo) and, for
  1password mode, a signed-in op (desktop app integration).

.PARAMETER TargetVault
  Direct mode: 1Password vault setup writes the canonical deploy items to.
  Defaults to $env:OP_VAULT_BOOTSTRAP, else ai-job-search-bootstrap.
  Created by setup if missing.

.PARAMETER Source
  Bootstrap mode: env (plain variables; GitHub secrets in CI) or 1password.
  Prompted for when missing outside -DryRun.

.PARAMETER Vault
  Bootstrap mode: deploy vault for 1password mode (mise's --vault flag).
  Falls back to -TargetVault, then $env:OP_VAULT_BOOTSTRAP, then the default.

.PARAMETER Hostname
  Dashboard hostname on a zone in the Cloudflare account. Overrides any
  app/.env reference.

.PARAMETER Emails
  Comma-separated Access sign-in emails. Overrides any app/.env reference.

.PARAMETER Repo
  GitHub owner/name to write settings to. Defaults to this clone's repo.

.PARAMETER GuestLocal
  Local part of the guest sign-in alias (<GuestLocal>@<zone>) added to
  -Emails once. Opt-in only: unset by default, so nothing is added unless
  you pass -GuestLocal explicitly.

.PARAMETER TokenItem
  Bootstrap mode (mise's --token-item): adopt an existing API Credential item
  (name or ID) holding the token by renaming it to the canonical title.

.PARAMETER KeepServiceAccount
  Bootstrap mode (mise's --keep-service-account): do not create a new CI
  service account (re-runs).

.PARAMETER SkipPreflight
  Direct mode: do not run `mise run settings` and `mise run preflight`.

.PARAMETER DryRun
  Print the planned steps without reading prompts or calling op, gh or
  Cloudflare. No changes are made.

.PARAMETER BootstrapOnly
  Internal: run only the bootstrap (used by the mise task's run_windows
  command and by direct mode's self-call). Skips trust/install/preflight.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File app\scripts\setup.ps1 -TargetVault ai-job-search-bootstrap -Hostname dashboard.example.com -Emails you@example.com

.EXAMPLE
  Copy-Item app\.env.example app\.env   # op:// references into the target vault, filled in by hand
  powershell -ExecutionPolicy Bypass -File app\scripts\setup.ps1 -TargetVault ai-job-search-bootstrap
#>
[CmdletBinding()]
param(
    [string] $TargetVault,
    [string] $Source,
    [string] $Vault,
    [string] $Hostname,
    [string[]] $Emails,
    [string] $Repo,
    [string] $GuestLocal,
    [string] $TokenItem,
    [switch] $KeepServiceAccount,
    [switch] $SkipPreflight,
    [switch] $DryRun,
    [switch] $BootstrapOnly
)

$ErrorActionPreference = 'Stop'

$appRoot = Split-Path $PSScriptRoot -Parent
$repoRoot = Split-Path $appRoot -Parent
$envFile = Join-Path $appRoot '.env'
$tokenItemName = 'ai-job-search-cloudflare-deploy-token'
$settingsItemName = 'ai-job-search-deploy-settings'
$tfeItemName = 'ai-job-search-tf-encryption'
$names = @('CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_HOSTNAME', 'CLOUDFLARE_ACCESS_ALLOWED_EMAILS')
$existingItems = @() # upfront vault snapshot (see Get-VaultSnapshot); empty until bootstrap mode fills it

function FirstValue($Values) {
    foreach ($v in @($Values)) {
        if ($null -eq $v) { continue }
        $s = if ($v -is [array]) { (@($v) -join ',') } else { [string] $v }
        if ($s -ne '') { return $s }
    }
    return $null
}

function Invoke-Step([string] $Name, [scriptblock] $Block) {
    if ($DryRun) {
        Write-Host "DRY-RUN: $Name"
        return
    }
    Write-Host "==> $Name"
    & $Block
}

function Assert-NativeOk([string] $What) {
    if ($LASTEXITCODE -ne 0) { throw "$What failed with exit code $LASTEXITCODE" }
}

function Get-CurrentShellExe {
    # The child must be the same shell variety as the parent: pwsh 7's $PSHOME
    # has no powershell.exe, and falling back to PATH silently picks 5.1.
    $exe = (Get-Process -Id $PID).Path
    if ($exe -and (Test-Path $exe)) { return $exe }
    $pwsh = Join-Path $PSHOME 'pwsh.exe'
    if (Test-Path $pwsh) { return $pwsh }
    return 'powershell'
}

function Invoke-NativeStdin([string] $FileName, [string[]] $ArgList, [string] $InputText) {
    # Feed stdin from a BOM-free UTF-8 temp file. Piping a string to a native
    # command in Windows PowerShell 5.1 prepends a BOM, which op rejects as
    # invalid JSON on line 1 (and which would corrupt gh secret values).
    $inFile = Join-Path $env:TEMP ("op-stdin-" + [guid]::NewGuid().ToString('N') + ".txt")
    $outFile = Join-Path $env:TEMP ("op-stdout-" + [guid]::NewGuid().ToString('N') + ".txt")
    $errFile = Join-Path $env:TEMP ("op-stderr-" + [guid]::NewGuid().ToString('N') + ".txt")
    try {
        [IO.File]::WriteAllText($inFile, $InputText, (New-Object Text.UTF8Encoding($false)))
        $proc = Start-Process -FilePath $FileName -ArgumentList $ArgList -RedirectStandardInput $inFile -RedirectStandardOutput $outFile -RedirectStandardError $errFile -NoNewWindow -Wait -PassThru
        $global:LASTEXITCODE = $proc.ExitCode
        $stdout = ''
        if (Test-Path $outFile) { $stdout = [IO.File]::ReadAllText($outFile) }
        return $stdout
    }
    finally {
        Remove-Item $inFile, $outFile, $errFile -ErrorAction SilentlyContinue
    }
}

function Test-ExistingItem([string] $Title) {
    # Lookups run against the upfront snapshot ($existingItems), never with a
    # fresh per-item lookup: one delegated-session approval for the whole run.
    foreach ($item in @($existingItems)) {
        if ($item -and $item.title -eq $Title) { return $true }
    }
    return $false
}

function Get-VaultSnapshot([string] $VaultName, [switch] $CreateIfMissing) {
    # One upfront `op item list` of the target vault. Exit 0 means the vault
    # exists and is unique: parse the items and never call `op vault create`
    # (1Password allows duplicate vault names, and a duplicate then breaks
    # every `--vault <name>` reference). Duplicate-vault and auth/session
    # errors fail fast with stderr instead of being mistaken for a missing
    # vault; only a genuine vault-not-found creates the vault (once), and
    # only in 1password mode.
    $ErrorActionPreference = 'Continue'
    $errFile = Join-Path $env:TEMP ("op-items-" + [guid]::NewGuid().ToString('N') + ".txt")
    try {
        $rawLines = & op item list --vault $VaultName --format json 2>$errFile
        $exitCode = $LASTEXITCODE
        $stderrText = ''
        if (Test-Path $errFile) { $stderrText = [IO.File]::ReadAllText($errFile).Trim() }
        if ($exitCode -eq 0) {
            $joined = (@($rawLines) -join "`n").Trim()
            if (-not $joined) { return @() }
            $parsed = ($joined | ConvertFrom-Json)
            if ($null -eq $parsed) { return @() }
            return @($parsed)
        }
        if ($stderrText -match 'More than one vault matches') { throw $stderrText }
        if ($stderrText -match 'RequestDelegatedSession|not signed in|locked|account is not signed in|authorization') { throw $stderrText }
        if ($stderrText -match "isn't a vault|vault not found|could not find vault|does not have a vault") {
            if (-not $CreateIfMissing) { return @() }
            & op vault create $VaultName 2>$errFile | Out-Null
            if ($LASTEXITCODE -ne 0) {
                $createErr = ''
                if (Test-Path $errFile) { $createErr = [IO.File]::ReadAllText($errFile).Trim() }
                if ($createErr) { throw $createErr }
                throw "op vault create $VaultName failed with exit code $LASTEXITCODE"
            }
            return @()
        }
        if ($stderrText) { throw $stderrText }
        throw "op item list --vault $VaultName failed with exit code $exitCode"
    }
    finally {
        Remove-Item $errFile -ErrorAction SilentlyContinue
    }
}

function Invoke-ExistingRefRun([string[]] $RefLines) {
    # One `op run --env-file` resolving $RefLines into a child process that
    # emits them as JSON. Returns the parsed object, or $null on any failure.
    $ErrorActionPreference = 'Continue'
    $tmpEnv = Join-Path $env:TEMP ("op-seed-" + [guid]::NewGuid().ToString('N') + ".env")
    $tmpChild = Join-Path $env:TEMP ("op-seed-" + [guid]::NewGuid().ToString('N') + ".ps1")
    try {
        Set-Content -Path $tmpEnv -Value $RefLines -Encoding utf8
        Set-Content -Path $tmpChild -Encoding utf8 -Value @(
            '$o = [ordered]@{ token = $env:BOOTSTRAP_TOKEN; hostname = $env:BOOTSTRAP_HOSTNAME; emails = $env:BOOTSTRAP_EMAILS; tfe = $env:BOOTSTRAP_TFE }',
            '$o | ConvertTo-Json -Compress'
        )
        $psExe = Get-CurrentShellExe
        $out = @(& op run --env-file $tmpEnv -- $psExe -NoProfile -ExecutionPolicy Bypass -File $tmpChild 2>$null)
        if ($LASTEXITCODE -ne 0) { return $null }
        $joined = (@($out) -join "`n").Trim()
        if (-not $joined) { return $null }
        return ($joined | ConvertFrom-Json)
    }
    catch {
        return $null
    }
    finally {
        Remove-Item $tmpEnv, $tmpChild -ErrorAction SilentlyContinue
    }
}

function Get-ExistingValues([string] $VaultName, [switch] $NeedToken, [switch] $NeedHostname, [switch] $NeedEmails, [switch] $NeedTfe) {
    # Read only the values the caller actually needs, and only from items the
    # upfront snapshot proved exist: one batched `op run` (one desktop
    # approval), or none at all when nothing needed is already stored. In
    # 1password mode the state key is never read (an existing item is kept
    # as-is, never recreated); BOOTSTRAP_TFE is read only in env mode, when
    # migrating the key out of 1Password.
    $result = @{ token = $null; hostname = $null; emails = $null; tfe = $null }
    if ($DryRun -or -not $VaultName) { return $result }
    $refs = @()
    if ($NeedToken -and (Test-ExistingItem $tokenItemName)) { $refs += "BOOTSTRAP_TOKEN=op://$VaultName/$tokenItemName/credential" }
    if ($NeedHostname -and (Test-ExistingItem $settingsItemName)) { $refs += "BOOTSTRAP_HOSTNAME=op://$VaultName/$settingsItemName/hostname" }
    if ($NeedEmails -and (Test-ExistingItem $settingsItemName)) { $refs += "BOOTSTRAP_EMAILS=op://$VaultName/$settingsItemName/allowed_emails" }
    if ($NeedTfe -and (Test-ExistingItem $tfeItemName)) { $refs += "BOOTSTRAP_TFE=op://$VaultName/$tfeItemName/password" }
    if ($refs.Count -eq 0) { return $result }
    $parsed = Invoke-ExistingRefRun $refs
    if (-not $parsed -and $NeedToken -and $refs.Count -gt 1 -and ($refs -contains "BOOTSTRAP_TOKEN=op://$VaultName/$tokenItemName/credential")) {
        # Tiered retry: a settings item with an empty field must not lose the
        # token read, so retry once with the token reference alone.
        $parsed = Invoke-ExistingRefRun @("BOOTSTRAP_TOKEN=op://$VaultName/$tokenItemName/credential")
    }
    if (-not $parsed) { return $result }
    foreach ($k in @('token', 'hostname', 'emails', 'tfe')) {
        $v = $parsed.$k
        if ($v) { $result[$k] = [string] $v }
    }
    return $result
}

function Set-EnvLocal([string] $Name, [AllowNull()][string] $Value) {
    if ($DryRun) {
        if ($null -eq $Value -or $Value -eq '') { Write-Host "DRY-RUN: remove $Name from app/.env" }
        else { Write-Host "DRY-RUN: set $Name in app/.env" }
        return
    }
    $lines = @()
    if (Test-Path $envFile) {
        $lines = @(Get-Content $envFile | Where-Object { $_ -notlike "$Name=*" })
    }
    if ($null -ne $Value -and $Value -ne '') { $lines += "$Name=$Value" }
    Set-Content -Path $envFile -Value $lines -Encoding utf8
}

function Get-EnvTfe {
    if (-not (Test-Path $envFile)) { return $null }
    $found = $null
    foreach ($line in Get-Content $envFile) {
        if ($line -like 'TF_ENCRYPTION=*') { $found = $line.Substring('TF_ENCRYPTION='.Length).Trim() }
    }
    if ($found) { return $found.Trim("'") }
    return $null
}

function New-Tfe {
    $bytes = New-Object byte[] 48
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $passphrase = [Convert]::ToBase64String($bytes)
    $tfe = [ordered]@{
        key_provider = @{ pbkdf2 = @{ main = @{ passphrase = $passphrase } } }
        method       = @{ aes_gcm = @{ main = @{ keys = 'key_provider.pbkdf2.main' } } }
        state        = @{ method = 'method.aes_gcm.main'; enforced = $true }
        plan         = @{ method = 'method.aes_gcm.main'; enforced = $true }
    }
    return ($tfe | ConvertTo-Json -Compress -Depth 10)
}

function Invoke-Cf([string] $Path, [string] $Token) {
    $headers = @{ Authorization = "Bearer $Token" }
    return Invoke-RestMethod -Method Get -Uri "https://api.cloudflare.com/client/v4$Path" -Headers $headers
}

function New-Json([hashtable] $Body) {
    return ($Body | ConvertTo-Json -Compress -Depth 10)
}

function Invoke-OpCreate([string] $VaultName, [string] $Json) {
    Invoke-Step "op item create in vault $VaultName" {
        # `--template <file>`, not stdin: Start-Process -RedirectStandardInput
        # attaches a regular file, not a pipe, and `op item create -` then
        # ignores it. Direct `& op` keeps op in this session tree, which the
        # desktop app's delegated session auth relies on. Stdout (which echoes
        # the secret fields) is discarded; stderr prints only on failure.
        $tmpFile = Join-Path $env:TEMP ("op-item-" + [guid]::NewGuid().ToString('N') + ".json")
        $errFile = Join-Path $env:TEMP ("op-item-" + [guid]::NewGuid().ToString('N') + ".txt")
        $ErrorActionPreference = 'Continue' # the exit code below decides; a redirected stderr must not abort first
        try {
            [IO.File]::WriteAllText($tmpFile, $Json, [Text.UTF8Encoding]::new($false))
            & op item create --vault $VaultName --template $tmpFile 2>$errFile | Out-Null
            if ($LASTEXITCODE -ne 0) {
                $errText = ''
                if (Test-Path $errFile) { $errText = [IO.File]::ReadAllText($errFile).Trim() }
                if ($errText) { Write-Host $errText }
                throw "op item create failed with exit code $LASTEXITCODE"
            }
        }
        finally {
            Remove-Item $tmpFile, $errFile -ErrorAction SilentlyContinue
        }
    }
}

# ---------------------------------------------------------------------------
# Direct mode: harness work, then delegate to bootstrap mode (this script).
# ---------------------------------------------------------------------------
if (-not $BootstrapOnly) {
    $shims = Join-Path $env:LOCALAPPDATA 'mise\shims'
    if (Test-Path $shims) { $env:PATH = "$shims;$env:PATH" }

    Invoke-Step 'Trust mise configs' {
        foreach ($cfg in @((Join-Path $repoRoot 'mise.toml'), (Join-Path $appRoot 'mise.toml'))) {
            if (Test-Path $cfg) { mise trust --quiet $cfg; Assert-NativeOk 'mise trust' }
        }
    }

    Invoke-Step 'Install app tools (mise install)' {
        Push-Location $appRoot
        try { mise install; Assert-NativeOk 'mise install' } finally { Pop-Location }
    }

    $target = FirstValue @($TargetVault, $Vault, $env:OP_VAULT_BOOTSTRAP, 'ai-job-search-bootstrap')
    $env:OP_VAULT_BOOTSTRAP = $target

    # Native-argument passing varies by PowerShell version and can mangle
    # comma-bearing values, so on the op-run branch they travel by environment
    # (usage_emails / usage_guest_local, read by bootstrap mode) instead of argv.
    # Only wrap the self-call in `op run` when app/.env actually holds op://
    # references; a file with just OP_VAULT_BOOTSTRAP=... needs no resolution
    # (and no extra desktop approval).
    $envContent = if (Test-Path $envFile) { Get-Content $envFile -Raw } else { $null }
    $useOpRun = -not $DryRun -and [bool] ($envContent -and ($envContent -match 'op://'))
    $bootArgs = @('-BootstrapOnly', '-Source', '1password', '-Vault', $target)
    if ($Hostname) { $bootArgs += @('-Hostname', $Hostname) }
    $emailsJoined = if ($Emails) { @($Emails) -join ',' } else { $null }
    if ($emailsJoined) {
        if ($useOpRun) { $env:usage_emails = $emailsJoined }
        else { $bootArgs += @('-Emails', $emailsJoined) }
    }
    if ($Repo) { $bootArgs += @('-Repo', $Repo) }
    if ($PSBoundParameters.ContainsKey('GuestLocal')) {
        if ($useOpRun) { $env:usage_guest_local = $GuestLocal }
        else { $bootArgs += @('-GuestLocal', $GuestLocal) }
    }
    if ($TokenItem) { $bootArgs += @('-TokenItem', $TokenItem) }
    if ($KeepServiceAccount) { $bootArgs += '-KeepServiceAccount' }
    if ($DryRun) { $bootArgs += '-DryRun' }

    # In-process self-call must use a hashtable splat: an array splat binds
    # positionally in parameter order and drops name/value alignment.
    $bootHash = @{ BootstrapOnly = $true; Source = '1password'; Vault = $target }
    if ($Hostname) { $bootHash.Hostname = $Hostname }
    if ($emailsJoined -and -not $useOpRun) { $bootHash.Emails = $emailsJoined }
    if ($Repo) { $bootHash.Repo = $Repo }
    if ($PSBoundParameters.ContainsKey('GuestLocal') -and -not $useOpRun) { $bootHash.GuestLocal = $GuestLocal }
    if ($TokenItem) { $bootHash.TokenItem = $TokenItem }
    if ($KeepServiceAccount) { $bootHash.KeepServiceAccount = $true }
    if ($DryRun) { $bootHash.DryRun = $true }

    $bootLabel = "setup.ps1 $($bootArgs -join ' ')"
    if ($useOpRun) { $bootLabel = "op run --env-file app/.env -- powershell $bootLabel" }

    Invoke-Step $bootLabel {
        if ($useOpRun) {
            $psExe = Get-CurrentShellExe
            Push-Location $appRoot
            try {
                op run --env-file .env -- $psExe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @bootArgs
                Assert-NativeOk 'bootstrap (op run)'
            }
            finally { Pop-Location }
        }
        else {
            & $PSCommandPath @bootHash
            $global:LASTEXITCODE = 0
        }
    }

    if (-not $SkipPreflight) {
        Invoke-Step 'mise run settings' {
            Push-Location $appRoot
            try { mise run settings; Assert-NativeOk 'mise run settings' } finally { Pop-Location }
        }
        Invoke-Step 'mise run preflight' {
            Push-Location $appRoot
            try { mise run preflight; Assert-NativeOk 'mise run preflight' } finally { Pop-Location }
        }
    }

    Write-Host "Done. Target vault: $target"
    return
}

# ---------------------------------------------------------------------------
# Bootstrap mode (mise run_windows entry, or direct mode's self-call).
# Mirrors app/scripts/setup.sh step for step.
# ---------------------------------------------------------------------------
Set-Location $appRoot

$source = FirstValue @($Source, $env:usage_source, $env:SOURCE)
if (-not $source -and -not $DryRun) {
    $source = Read-Host 'Where should the settings live? (env / 1password)'
}
if (-not $source) { $source = '1password' }
if ($source -notin @('env', '1password')) { throw 'source must be env or 1password' }

$hostName = FirstValue @($Hostname, $env:usage_hostname, $env:CLOUDFLARE_HOSTNAME)
# NOT $emails: the [string[]] $Emails parameter owns that (case-insensitive)
# name, and assignments to a typed parameter variable are converted back to
# string[], which made ConvertTo-Json emit the emails value as an array and
# op stored null. Keep the local scalar under a different name.
$allowedEmails = FirstValue @($Emails, $env:usage_emails, $env:EMAILS, $env:CLOUDFLARE_ACCESS_ALLOWED_EMAILS)
$repo = FirstValue @($Repo, $env:usage_repo, $env:REPO)
if (-not $repo -and -not $DryRun) {
    $repo = (gh repo view --json nameWithOwner -q .nameWithOwner 2>$null)
    if ($LASTEXITCODE -eq 0 -and $repo) { $repo = ([string] $repo).Trim() }
}
if (-not $repo) { $repo = '<current-repo>' }

if ($PSBoundParameters.ContainsKey('GuestLocal')) {
    $guestLocal = $GuestLocal
}
elseif ($null -ne [Environment]::GetEnvironmentVariable('usage_guest_local')) {
    $guestLocal = [Environment]::GetEnvironmentVariable('usage_guest_local')
}
else {
    $guestLocal = $env:GUEST_LOCAL
}

$adopt = FirstValue @($TokenItem, $env:usage_token_item)
$keepSa = $KeepServiceAccount -or ($env:usage_keep_service_account -notin @($null, '', 'false'))
$vault = FirstValue @($TargetVault, $Vault, $env:usage_vault, $env:OP_VAULT_BOOTSTRAP, 'ai-job-search-bootstrap')
$token = $env:CLOUDFLARE_API_TOKEN
$tokenFromItem = $false
$existing = @{}

Write-Host "==> bootstrap (source=$source, vault=$vault, repo=$repo)"

# One upfront snapshot of the target vault (see Get-VaultSnapshot): every
# existence check below reads it in memory, and a missing vault is created
# exactly once, only in 1password mode. In env mode the snapshot is only for
# carrying the state key out of the bootstrap vault, without creating anything.
$existingItems = @()
if (-not $DryRun) {
    if ($source -eq '1password') {
        Write-Host "==> ensure vault $vault"
        $existingItems = @(Get-VaultSnapshot $vault -CreateIfMissing)
    }
    elseif ($env:OP_VAULT_BOOTSTRAP -and -not (Get-EnvTfe)) {
        Write-Host "==> list items in vault $env:OP_VAULT_BOOTSTRAP (for the state key)"
        $existingItems = @(Get-VaultSnapshot $env:OP_VAULT_BOOTSTRAP)
    }
}
elseif ($source -eq '1password') {
    Write-Host "DRY-RUN: ensure vault $vault"
}

if ($source -eq '1password') {
    if ($adopt -and $adopt -ne $tokenItemName -and -not $DryRun) {
        if (Test-ExistingItem $tokenItemName) {
            throw "${tokenItemName} already exists in ${vault}: archive it first, or drop -TokenItem"
        }
        $adoptItem = $existingItems | Where-Object { $_.title -eq $adopt -or $_.id -eq $adopt } | Select-Object -First 1
        $category = if ($adoptItem) { $adoptItem.category } else { $null }
        if ($category -ne 'API_CREDENTIAL') { throw "-TokenItem $adopt is not an API Credential item" }
        Invoke-Step "adopt $adopt as $tokenItemName" {
            op item edit $adopt --vault $vault --title $tokenItemName *> $null
            Assert-NativeOk 'op item edit (adopt)'
        }
        $existingItems = @($existingItems | ForEach-Object {
            if ($_.title -eq $adopt -or $_.id -eq $adopt) {
                [pscustomobject]@{ id = $_.id; title = $tokenItemName; category = $_.category }
            }
            else { $_ }
        })
    }

    # One batch query for every value still missing (see Get-ExistingValues):
    # a single op run resolving whichever canonical items already exist.
    # BOOTSTRAP_TFE is deliberately not read here: an existing state-key item
    # is kept as-is, so its value is only needed when creating the item.
    $existing = @{}
    if (-not $token -or -not $hostName -or -not $allowedEmails) {
        $needExisting = @{}
        if (-not $token) { $needExisting.NeedToken = $true }
        if (-not $hostName) { $needExisting.NeedHostname = $true }
        if (-not $allowedEmails) { $needExisting.NeedEmails = $true }
        $existing = Get-ExistingValues $vault @needExisting
        if (-not $hostName) { $hostName = $existing.hostname }
        if (-not $allowedEmails) { $allowedEmails = $existing.emails }
        if (-not $token -and $existing.token) {
            $token = $existing.token
            $tokenFromItem = $true
        }
    }
}

if (-not $hostName) {
    if ($DryRun) { $hostName = 'dashboard.example.com' }
    else { $hostName = Read-Host 'Dashboard hostname on a zone in your Cloudflare account' }
}
if (-not $allowedEmails) {
    if ($DryRun) { $allowedEmails = 'you@example.com' }
    else { $allowedEmails = Read-Host 'Sign-in email(s), comma-separated' }
}
if (-not $token) {
    if ($DryRun) { $token = '<token>' }
    else {
        $secure = Read-Host 'Cloudflare API token' -AsSecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    }
}

# Zone lookup (also proves the token has Zone: Read).
$zone = $null
$zoneAccount = $null
if (-not $DryRun) {
    $candidate = $hostName
    while ($candidate -like '*.*') {
        $resp = Invoke-Cf "/zones?name=$candidate" $token
        $first = @($resp.result)[0]
        if ($first) {
            $zone = $first.name
            $zoneAccount = $first.account.id
            break
        }
        $candidate = $candidate.Substring($candidate.IndexOf('.') + 1)
    }
    if (-not $zone) { throw "no Cloudflare zone found for $hostName (token needs Zone: Read)" }
}
else {
    $zone = 'example.com'
}

if ($guestLocal) {
    $guest = "$guestLocal@$zone"
    $list = @($allowedEmails.Split(',') | ForEach-Object { $_.Trim() })
    if ($guest -notin $list) {
        $allowedEmails = if ($allowedEmails) { "$allowedEmails,$guest" } else { $guest }
        Write-Host "guest alias added: $guest"
    }
}

# Token validity window from Cloudflare's own record.
$validFrom = 'YYYY-MM-DD'
$expires = '-'
if (-not $DryRun) {
    $verify = $null
    try { $verify = Invoke-Cf '/user/tokens/verify' $token }
    catch { $verify = Invoke-Cf "/accounts/$zoneAccount/tokens/verify" $token }
    if ($verify.result.status -ne 'active') { throw 'the Cloudflare token is not active' }
    $today = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
    $validFrom = if ($verify.result.not_before) { ([string] $verify.result.not_before).Substring(0, 10) } else { $today }
    $expires = if ($verify.result.expires_on) { ([string] $verify.result.expires_on).Substring(0, 10) } else { '-' }
}

if ($source -eq '1password') {
    $tfe = Get-EnvTfe
    if (-not $tfe) { $tfe = New-Tfe }

    if (-not (Test-ExistingItem $tfeItemName)) {
        $body = New-Json @{
            title    = $tfeItemName
            category = 'PASSWORD'
            fields   = @(
                @{ id = 'password'; type = 'CONCEALED'; purpose = 'PASSWORD'; label = 'password'; value = $tfe },
                @{ id = 'notesPlain'; type = 'STRING'; purpose = 'NOTES'; label = 'notesPlain'; value = 'OpenTofu state and plan encryption (TF_ENCRYPTION) for the dashboard deploy. Generated by mise run setup. Never edit or delete it: without it the encrypted state in R2 is unreadable.' }
            )
        }
        Invoke-OpCreate $vault $body
        if (-not $DryRun) { $existingItems += [pscustomobject]@{ id = $null; title = $tfeItemName; category = 'PASSWORD' } }
    }

    if ($tokenFromItem) {
        Invoke-Step "op item edit $tokenItemName dates" {
            $dateArgs = @('item', 'edit', $tokenItemName, '--vault', $vault, "validFrom=$validFrom")
            if ($expires -ne '-') { $dateArgs += "expires=$expires" }
            op @dateArgs *> $null
            Assert-NativeOk 'op item edit (dates)'
        }
    }
    else {
        if (Test-ExistingItem $tokenItemName) {
            Invoke-Step "archive existing $tokenItemName" {
                op item delete $tokenItemName --vault $vault --archive *> $null
                Assert-NativeOk 'op item delete (archive)'
            }
        }
        $tokenFields = @(
            @{ id = 'credential'; label = 'credential'; type = 'CONCEALED'; value = $token },
            @{ id = 'hostname'; label = 'hostname'; type = 'STRING'; value = 'api.cloudflare.com' },
            @{ id = 'validFrom'; label = 'valid from'; type = 'DATE'; value = $validFrom }
        )
        if ($expires -ne '-') {
            $tokenFields += @{ id = 'expires'; label = 'expires'; type = 'DATE'; value = $expires }
        }
        $body = New-Json @{ title = $tokenItemName; category = 'API_CREDENTIAL'; fields = $tokenFields }
        Invoke-OpCreate $vault $body
        if (-not $DryRun) { $existingItems += [pscustomobject]@{ id = $null; title = $tokenItemName; category = 'API_CREDENTIAL' } }
    }
    if ($expires -eq '-') {
        Write-Host 'note: the Cloudflare token never expires; consider a token with an expiry date.'
    }

    if (Test-ExistingItem $settingsItemName) {
        Invoke-Step "archive existing $settingsItemName" {
            op item delete $settingsItemName --vault $vault --archive *> $null
            Assert-NativeOk 'op item delete (archive settings)'
        }
    }
    $body = New-Json @{
        title    = $settingsItemName
        category = 'SECURE_NOTE'
        fields   = @(
            @{ id = 'hostname'; label = 'hostname'; type = 'CONCEALED'; value = $hostName },
            @{ id = 'allowed_emails'; label = 'allowed_emails'; type = 'CONCEALED'; value = $allowedEmails }
        )
    }
    Invoke-OpCreate $vault $body
    if (-not $DryRun) { $existingItems += [pscustomobject]@{ id = $null; title = $settingsItemName; category = 'SECURE_NOTE' } }

    if (-not $keepSa) {
        Invoke-Step 'create CI service account + GitHub secret' {
            $saName = "ai-job-search-ci-$((Get-Date).ToString('yyyyMMdd'))"
            $saToken = op service-account create $saName --vault "${vault}:read_items,write_items" --raw 2>$null
            Assert-NativeOk 'op service-account create'
            $saToken = ([string] $saToken).Trim()
            Invoke-NativeStdin 'gh' @('secret', 'set', 'OP_SERVICE_ACCOUNT_TOKEN', '-R', $repo) $saToken | Out-Null
            Assert-NativeOk 'gh secret set OP_SERVICE_ACCOUNT_TOKEN'
        }
    }

    Invoke-Step 'gh variable set OP_VAULT_BOOTSTRAP + app/.env' {
        gh variable set OP_VAULT_BOOTSTRAP -R $repo --body $vault
        Assert-NativeOk 'gh variable set'
    }
    Set-EnvLocal 'OP_VAULT_BOOTSTRAP' $vault

    Invoke-Step 'remove legacy OP_VAULT variable' {
        gh variable delete OP_VAULT -R $repo *> $null
    }
    Set-EnvLocal 'OP_VAULT' $null

    foreach ($n in @($names) + 'TF_ENCRYPTION') {
        Invoke-Step "remove GitHub secret + app/.env entry $n" {
            gh secret delete $n -R $repo *> $null
        }
        Set-EnvLocal $n $null
    }
    Write-Host "1Password mode: OP_VAULT_BOOTSTRAP=$vault (repository variable and app/.env); Cloudflare GitHub secrets and app/.env entries removed."
}
else {
    $tfe = Get-EnvTfe
    if (-not $tfe -and $env:OP_VAULT_BOOTSTRAP) { $tfe = (Get-ExistingValues $env:OP_VAULT_BOOTSTRAP -NeedTfe).tfe }
    $keepExistingTfe = $false
    if (-not $tfe -and -not $DryRun) {
        $existing = gh secret list -R $repo --json name --jq '.[].name' 2>$null
        if ($LASTEXITCODE -eq 0 -and ($existing -split "`n" | ForEach-Object { $_.Trim() }) -contains 'TF_ENCRYPTION') {
            $keepExistingTfe = $true
            Write-Host 'Keeping the GitHub secret TF_ENCRYPTION (no local copy found, so it is not replaced).'
        }
    }
    if (-not $keepExistingTfe) {
        if (-not $tfe) { $tfe = New-Tfe }
        Invoke-Step 'gh secret set TF_ENCRYPTION + app/.env' {
            Invoke-NativeStdin 'gh' @('secret', 'set', 'TF_ENCRYPTION', '-R', $repo) $tfe | Out-Null
            Assert-NativeOk 'gh secret set TF_ENCRYPTION'
        }
        Set-EnvLocal 'TF_ENCRYPTION' "'$tfe'"
    }

    Invoke-Step 'gh secret set CLOUDFLARE_API_TOKEN/CLOUDFLARE_HOSTNAME/CLOUDFLARE_ACCESS_ALLOWED_EMAILS' {
        Invoke-NativeStdin 'gh' @('secret', 'set', 'CLOUDFLARE_API_TOKEN', '-R', $repo) $token | Out-Null
        Assert-NativeOk 'gh secret set CLOUDFLARE_API_TOKEN'
        Invoke-NativeStdin 'gh' @('secret', 'set', 'CLOUDFLARE_HOSTNAME', '-R', $repo) $hostName | Out-Null
        Assert-NativeOk 'gh secret set CLOUDFLARE_HOSTNAME'
        Invoke-NativeStdin 'gh' @('secret', 'set', 'CLOUDFLARE_ACCESS_ALLOWED_EMAILS', '-R', $repo) $allowedEmails | Out-Null
        Assert-NativeOk 'gh secret set CLOUDFLARE_ACCESS_ALLOWED_EMAILS'
    }

    Invoke-Step 'remove OP_VAULT_BOOTSTRAP/OP_VAULT variables + service-account secret' {
        gh variable delete OP_VAULT_BOOTSTRAP -R $repo *> $null
        gh variable delete OP_VAULT -R $repo *> $null
        gh secret delete OP_SERVICE_ACCOUNT_TOKEN -R $repo *> $null
    }
    Set-EnvLocal 'OP_VAULT_BOOTSTRAP' $null
    Set-EnvLocal 'OP_VAULT' $null
    Write-Host 'env mode: GitHub secrets set (the three settings and TF_ENCRYPTION); OP_VAULT_BOOTSTRAP removed. TF_ENCRYPTION is also in app/.env: keep a copy, since losing it makes the state unreadable. For local tasks, put the three settings in app/.env too.'
}

Write-Host 'Check: mise run settings, then mise run preflight. Then open a PR or run the Dashboard workflow (plan).'
