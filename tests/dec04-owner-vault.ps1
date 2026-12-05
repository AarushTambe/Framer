param([Parameter(Mandatory)][string]$Launcher)
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Launcher, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$functions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)
foreach ($function in $functions) { . ([ScriptBlock]::Create($function.Extent.Text)) }
function Check([bool]$Condition, [string]$Failure) { if (!$Condition) { throw $Failure } }
function Reject([scriptblock]$Action, [string]$Message) {
    try { & $Action | Out-Null } catch {
        if ($_.Exception.Message -like "*$Message*") { return }
        throw
    }
    throw "Expected rejection: $Message"
}
$entropy = [Text.Encoding]::ASCII.GetBytes('Framer.DEC04.OwnerApproval.v1')
$parent = [IO.Directory]::CreateTempSubdirectory('framer-owner-vault-test-').FullName
$vault = Join-Path $parent 'signed-approval'
$vaultPath = Join-Path $vault 'approval-key.dpapi'
try {
    Reject { Open-Vault $vault $false } 'vault is missing'
    $lock = Open-Vault $vault $true
    try {
        Reject { Open-Vault $vault $false } 'vault is busy'
        Reject { Read-VaultKey $vaultPath } 'No owner approval key'
        $old = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        $new = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        Save-VaultKey $vaultPath $old $false
        $loaded = Read-VaultKey $vaultPath
        Check ([Linq.Enumerable]::SequenceEqual[byte]($old,$loaded)) 'The stored key changed.'
        Check (![Linq.Enumerable]::SequenceEqual[byte]($old,[IO.File]::ReadAllBytes($vaultPath))) 'The vault stored plaintext.'
        Reject { Save-VaultKey $vaultPath $new $false } 'already exists'
        Check ([Linq.Enumerable]::SequenceEqual[byte]($old,(Read-VaultKey $vaultPath))) 'A duplicate import changed the key.'
        $legacyPath = Join-Path $vault 'legacy.dpapi'
        $legacyEntropy = [Text.Encoding]::UTF8.GetBytes('framer:owner-approval-vault:v1')
        [IO.File]::WriteAllBytes($legacyPath,[Security.Cryptography.ProtectedData]::Protect($old,$legacyEntropy,'CurrentUser'))
        Reject { Read-VaultKey $legacyPath } 'could not be unlocked'
        Check ([Linq.Enumerable]::SequenceEqual[byte]($old,(Read-VaultKey $legacyPath $legacyEntropy))) 'The previous vault format could not be imported.'
        Write-Host 'PASS protected vault, duplicate import, and exclusive launcher lock'
    } finally { $lock.Dispose() }

    $lock = Open-Vault $vault $false
    try {
        $evidence = [Text.Encoding]::ASCII.GetBytes('synthetic acceptance scope')
        $signature = [Security.Cryptography.HMACSHA256]::HashData([byte[]](Read-VaultKey $vaultPath), $evidence)
        Save-VaultKey $vaultPath $new $true
        $newSignature = [Security.Cryptography.HMACSHA256]::HashData([byte[]](Read-VaultKey $vaultPath), $evidence)
        Check (![Linq.Enumerable]::SequenceEqual[byte]($signature,$newSignature)) 'Rotation left the old signature valid.'
        Check ([Linq.Enumerable]::SequenceEqual[byte]($new,(Read-VaultKey $vaultPath))) 'The renewed key did not persist.'
        [IO.File]::WriteAllBytes($vaultPath,[byte[]](0,1,2))
        Reject { Read-VaultKey $vaultPath } 'could not be unlocked'
        Write-Host 'PASS reopen, renewal rejects the old signature, and corruption fails closed'
        $ExecutionRepo = $parent
        $Phase = 'FollowUp'
        $before = [Environment]::GetEnvironmentVariable('FRAMER_PLAN_APPROVAL_KEY', 'Process') -ne $null
        $result = Invoke-OwnerTool (Join-Path $PSHOME 'pwsh.exe') @(
            '-NoProfile','-NonInteractive','-Command',
            'if (!$env:FRAMER_PLAN_APPROVAL_KEY -and [Console]::In.ReadToEnd() -cmatch "^[0-9a-f]{64}$") { exit 29 }; exit 1') $old
        Check ($result -eq 29) 'The trusted child did not receive the scoped key.'
        $after = [Environment]::GetEnvironmentVariable('FRAMER_PLAN_APPROVAL_KEY', 'Process') -ne $null
        Check ($before -eq $after) 'The launcher leaked the key to its environment.'
        Write-Host 'PASS scoped child credential and exit-code propagation'
    } finally { $lock.Dispose() }
} finally {
    foreach ($bytes in @($old,$new,$loaded)) {
        if ($null -ne $bytes) { [Array]::Clear($bytes,0,$bytes.Length) }
    }
    if ([IO.Path]::GetDirectoryName($parent) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        [IO.Path]::GetFileName($parent).StartsWith('framer-owner-vault-test-')) {
        Remove-Item -LiteralPath $parent -Recurse -Force
    }
}
