#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidateSet('ImportKey','RenewKey','Repair','FollowUp','Promote')] [string]$Phase,
    [string]$ExecutionRepo,
    [string]$Artifacts,
    [string]$ExpectedWorkflow,
    [string]$ExpectedTapSha256,
    [string]$NodeExe,
    [string]$ExpectedNodeSha256,
    [string]$ExpectedRunnerSha256,
    [string]$ExpectedBuildSha256,
    [string]$ExpectedSignerSha256,
    [string]$ExpectedDependenciesSha256,
    [string]$ExpectedDependenciesPath,
    [string]$ExpectedPackageSha256,
    [switch]$OwnerReviewed,
    [switch]$OllamaCloudDisabled,
    [ValidateRange(1,65535)] [int]$OllamaPort = 11434
)
$ErrorActionPreference = 'Stop'

function Assert-PlainPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'An owner-controlled path unexpectedly redirects.'
    }
}

function Open-Vault([string]$Directory, [bool]$Create) {
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $sidType = [Security.Principal.SecurityIdentifier]
    if (![IO.Directory]::Exists($Directory) -and $Create) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($owner)
        $acl.SetAccessRuleProtection($true, $false)
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            $owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Directory), $acl)
    }
    if (![IO.Directory]::Exists($Directory)) {
        throw 'The owner approval vault is missing. Use ImportKey or, only if the original key is lost, RenewKey.'
    }
    Assert-PlainPath $Directory
    $acl = Get-Acl -LiteralPath $Directory
    $rules = $acl.GetAccessRules($true, $true, $sidType)
    if (!$acl.AreAccessRulesProtected -or !$acl.GetOwner($sidType).Equals($owner) -or
        @($rules | Where-Object { !$_.IdentityReference.Equals($owner) }).Count -ne 0) {
        throw 'The approval vault must be owned by this Windows user and have a private access list.'
    }
    $lock = Join-Path $Directory 'owner.lock'
    if (Test-Path -LiteralPath $lock) { Assert-PlainPath $lock }
    try {
        return [IO.File]::Open($lock, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw 'The owner approval vault is busy or inaccessible. Close any other owner launcher and retry.'
    }
}

function Read-VaultKey([string]$Path, [byte[]]$KeyEntropy = $entropy) {
    if (![IO.File]::Exists($Path)) {
        throw 'No owner approval key is enrolled. Use ImportKey or, only if the original key is lost, RenewKey.'
    }
    Assert-PlainPath $Path
    try {
        $clear = [Security.Cryptography.ProtectedData]::Unprotect(
            [IO.File]::ReadAllBytes($Path), $KeyEntropy, 'CurrentUser')
        if ($clear.Length -ne 32) { throw 'Invalid stored key length.' }
        return ,$clear
    } catch {
        if ($null -ne $clear) { [Array]::Clear($clear, 0, $clear.Length) }
        throw 'The approval key could not be unlocked under this Windows account. Recover the original key or use explicit RenewKey.'
    }
}

function Save-VaultKey([string]$Path, [byte[]]$Key, [bool]$Renew) {
    $temporary = Join-Path ([IO.Path]::GetDirectoryName($Path)) ([Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $blob = [Security.Cryptography.ProtectedData]::Protect($Key, $entropy, 'CurrentUser')
        $file = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
        try {
            $file.Write($blob, 0, $blob.Length)
            $file.Flush($true)
        } finally { $file.Dispose() }
        if ($Renew -and [IO.File]::Exists($Path)) {
            Assert-PlainPath $Path
            [IO.File]::Copy($Path, "$Path.$([Guid]::NewGuid().ToString('N')).previous")
            [IO.File]::Move($temporary, $Path, $true)
        } else {
            [IO.File]::Move($temporary, $Path)
        }
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Invoke-OwnerTool([string]$Executable, [string[]]$Arguments, [byte[]]$Key) {
    $start = [Diagnostics.ProcessStartInfo]::new($Executable)
    $start.WorkingDirectory = $ExecutionRepo
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    foreach ($variable in @('NODE_OPTIONS','NODE_PATH','NODE_V8_COVERAGE','FRAMER_PLAN_APPROVAL_KEY')) {
        [void]$start.Environment.Remove($variable)
    }
    if ($Phase -eq 'Repair') {
        $start.Environment['FRAMER_OLLAMA_NO_CLOUD'] = '1'
        $start.Environment['FRAMER_OLLAMA_PORT'] = [string]$OllamaPort
        $start.Environment['FRAMER_OLLAMA_KEEP_ALIVE_SECONDS'] = '300'
    }
    $start.Environment['FRAMER_OWNER_KEY_STDIN'] = '1'
    $child = [Diagnostics.Process]::Start($start)
    try {
        try { $child.StandardInput.Write([Convert]::ToHexString($Key).ToLowerInvariant()) }
        finally { $child.StandardInput.Close() }
        $child.WaitForExit()
        return $child.ExitCode
    } finally { $child.Dispose() }
}

function Get-RuntimeTreeSha256([string]$Root, [switch]$NativeRelativePaths) {
    Assert-PlainPath $Root
    $manifest = [Collections.Generic.List[string]]::new()
    foreach ($item in Get-ChildItem -LiteralPath $Root -Recurse -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The pinned runtime has a redirected path.' }
        if (!$item.PSIsContainer) {
            $relative = [IO.Path]::GetRelativePath($Root,$item.FullName)
            if (!$NativeRelativePaths) { $relative = $relative.Replace('\','/') }
            $stream = [IO.File]::OpenRead($item.FullName)
            try { $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) }
            finally { $stream.Dispose() }
            $manifest.Add($relative + ' ' + $hash)
        }
    }
    $manifest.Sort([StringComparer]::Ordinal)
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData(
        [Text.Encoding]::UTF8.GetBytes(($manifest -join "`n"))))
}

function Assert-ApprovedRuntime([string]$Signer) {
    $runner = Join-Path $ExecutionRepo 'scripts/run-dec04-live.cjs'
    $package = Join-Path $ExecutionRepo 'package.json'
    foreach ($binding in @(@($NodeExe,$ExpectedNodeSha256),@($runner,$ExpectedRunnerSha256),
            @($signer,$ExpectedSignerSha256),@($package,$ExpectedPackageSha256))) {
        if ($binding[1] -cnotmatch '^[a-f0-9]{64}$' -or
            (Get-FileHash -LiteralPath $binding[0] -Algorithm SHA256).Hash -ine $binding[1]) {
            throw 'An owner-pinned executable or tool differs. Review the runtime before refreshing its pin.'
        }
    }
    if ($ExpectedBuildSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        (Get-RuntimeTreeSha256 (Join-Path $ExecutionRepo 'dist') -NativeRelativePaths) -ine $ExpectedBuildSha256) {
        throw 'The owner-pinned compiled runtime differs. Review the build before refreshing its pin.'
    }
    $dependencies = Get-Item -LiteralPath (Join-Path $ExecutionRepo 'node_modules') -Force
    $dependencyPath = if ($dependencies.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        $dependencies.ResolveLinkTarget($true).FullName
    } else { $dependencies.FullName }
    if ((Test-Path -LiteralPath (Join-Path $ExecutionRepo 'scripts/node_modules')) -or
        $dependencyPath -ine $ExpectedDependenciesPath -or
        $ExpectedDependenciesSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        (Get-RuntimeTreeSha256 $dependencyPath) -ine $ExpectedDependenciesSha256) {
        throw 'The owner-pinned installed dependencies differ. Review the install before refreshing its pin.'
    }
}

if (!$IsWindows -or [Console]::IsInputRedirected) {
    throw 'Run the owner launcher in an interactive Windows PowerShell 7 terminal.'
}
$entropy = [Text.Encoding]::ASCII.GetBytes('Framer.DEC04.OwnerApproval.v1')
$localData = [Environment]::GetFolderPath('LocalApplicationData')
$directory = Join-Path $localData 'FramerOwnerApproval'
$vaultPath = Join-Path $directory 'approval-key.dpapi'
$signer = Join-Path $PSScriptRoot 'approve-dec04-owner.cjs'
$keyOperation = $Phase -in 'ImportKey','RenewKey'
if (!$keyOperation) {
    if (!$OwnerReviewed) { throw 'Review this phase and explicitly supply -OwnerReviewed.' }
    if ($Phase -eq 'Repair' -and !$OllamaCloudDisabled) {
        throw 'Confirm that the local Ollama endpoint is running with cloud disabled.'
    }
    foreach ($requiredPath in @($ExecutionRepo, $Artifacts, $NodeExe)) {
        if (![IO.Path]::IsPathFullyQualified($requiredPath)) { throw 'Supply absolute trusted execution, artifact and Node paths.' }
    }
    $reviewName = @{Repair='review-display.json';FollowUp='follow-up-review.json';Promote='promotion-review.json'}[$Phase]
    $initialBytes = [IO.File]::ReadAllBytes((Join-Path $Artifacts 'review-display.json'))
    $initial = [Text.Encoding]::UTF8.GetString($initialBytes) | ConvertFrom-Json
    if (!$ExpectedWorkflow -or $initial.taskScope.workflow -cne $ExpectedWorkflow) {
        throw 'Unexpected prepared workflow.'
    }
    if ($ExpectedTapSha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Supply the reviewed native qualification evidence digest.' }
    $reviewPath = Join-Path $Artifacts $reviewName
    $reviewBytes = if ($Phase -eq 'Repair') { $initialBytes } else { [IO.File]::ReadAllBytes($reviewPath) }
    $initialSha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($initialBytes)).ToLowerInvariant()
    $reviewSha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([byte[]]$reviewBytes)).ToLowerInvariant()
    Write-Host "Review $Phase for $ExpectedWorkflow in $reviewPath (SHA-256 $reviewSha)."
    $review = [Text.Encoding]::UTF8.GetString([byte[]]$reviewBytes) | ConvertFrom-Json
    Write-Host ($review | ConvertTo-Json -Depth 32 -EscapeHandling EscapeNonAscii)
    if ($Phase -eq 'Promote') {
        Write-Host "Review $(Join-Path $Artifacts 'review.json') at the displayed scope.diffSha256."
    }
    if ((Read-Host "Type $Phase to authorize this phase") -cne $Phase) { throw 'Owner approval declined.' }
    Assert-ApprovedRuntime $signer
}

$lock = Open-Vault $directory $keyOperation
try {
    if ($keyOperation) {
        if ($Phase -eq 'ImportKey') {
            if (Test-Path -LiteralPath $vaultPath) { throw 'A key is already enrolled. Import will not replace it.' }
            $legacy = [Environment]::GetEnvironmentVariable('FRAMER_PLAN_APPROVAL_KEY', 'Process')
            $legacyVault = Join-Path $localData 'Framer/owner-vault/approval-key.dpapi'
            try {
                if ([string]::IsNullOrEmpty($legacy) -and (Test-Path -LiteralPath $legacyVault)) {
                    Assert-PlainPath (Join-Path $localData 'Framer')
                    Assert-PlainPath (Split-Path -Parent $legacyVault)
                    $legacyEntropy = [Text.Encoding]::UTF8.GetBytes('framer:owner-approval-vault:v1')
                    $key = Read-VaultKey $legacyVault $legacyEntropy
                } else {
                    if ([string]::IsNullOrEmpty($legacy)) {
                        $legacy = Read-Host -MaskInput 'Enter the existing owner approval key once'
                    }
                    if ($legacy -cnotmatch '^[0-9a-f]{64}$') { throw 'Expected a 64-character lowercase hexadecimal approval key.' }
                    $key = [Convert]::FromHexString($legacy)
                }
            } finally { $legacy = $null }
        } else {
            if ((Read-Host 'Existing signatures require the old key. Type RENEW LOST KEY to generate a replacement') -cne 'RENEW LOST KEY') {
                throw 'Key renewal declined.'
            }
            $key = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        }
        Save-VaultKey $vaultPath $key ($Phase -eq 'RenewKey')
        if ($Phase -eq 'ImportKey') {
            Remove-Item Env:FRAMER_PLAN_APPROVAL_KEY -ErrorAction SilentlyContinue
        }
        Write-Host 'Owner approval key saved to the Windows user vault.'
        return
    }

    $key = Read-VaultKey $vaultPath
    $phaseName = @{Repair='repair';FollowUp='follow-up';Promote='promote'}[$Phase]
    $approvalName = @{Repair='task-approval.json';FollowUp='follow-up-approval.json';Promote='promotion-approval.json'}[$Phase]
    $approvalFlag = @{Repair='--task-approval';FollowUp='--follow-up-approval';Promote='--promotion-approval'}[$Phase]
    $approval = Join-Path $Artifacts $approvalName
    $qualification = Join-Path $Artifacts 'project-qualification.json'
    $result = Invoke-OwnerTool $NodeExe @(
        $signer,$phaseName,'--owner-reviewed',$Artifacts,
        $ExpectedTapSha256,$ExpectedWorkflow,$initialSha,$reviewSha) $key
    if ($result -ne 0) { throw 'Approval could not be issued. Check the qualification, reviewed scope and key.' }
    $runner = Join-Path $ExecutionRepo 'scripts/run-dec04-live.cjs'
    if ($Phase -eq 'Repair') {
        $result = Invoke-OwnerTool $NodeExe @($runner,'--phase','run','--artifacts',$Artifacts,
            $approvalFlag,$approval,'--qualification',$qualification) $key
    } else {
        $result = Invoke-OwnerTool $NodeExe @($runner,'--phase',$phaseName,'--artifacts',$Artifacts,$approvalFlag,$approval) $key
    }
    exit $result
} finally {
    if ($null -ne $key) { [Array]::Clear($key, 0, $key.Length) }
    $lock.Dispose()
}
