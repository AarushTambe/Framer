#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Register','Serve','Remove')] [string]$Mode = 'Register',
    [string]$Repo = (Get-Location).Path,
    [string]$NodeExe = 'node.exe',
    [switch]$AllowProviderAccess
)
$ErrorActionPreference = 'Stop'
$Repo = ([IO.DirectoryInfo](Resolve-Path -LiteralPath $Repo).Path).FullName.TrimEnd('\')
$install = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $install 'dist\cli\index.js'
$name = 'framer-chatledger'
$originPattern = '^http://127\.0\.0\.1:[1-9][0-9]{0,4}$'
$tokenPattern = '^[A-Za-z0-9_-]{43,128}$'

$sha = [Security.Cryptography.SHA256]::Create()
try {
    $id = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Repo.ToUpperInvariant()))).Replace('-','').ToLowerInvariant()
} finally { $sha.Dispose() }
$directory = Join-Path $env:LOCALAPPDATA 'Framer\ClaudeChatLedger'
$credential = Join-Path $directory ($id + '.dpapi')
$config = Join-Path $Repo '.mcp.json'

function Assert-OrdinaryPath([string]$Path) {
    if ((Test-Path -LiteralPath $Path) -and
        ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'ChatLedger registration does not use redirected credential or configuration files.'
    }
}

function Save-McpConfig($Configuration, $Original) {
    $temporary = Join-Path $Repo ('.mcp-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $json = $Configuration | ConvertTo-Json -Depth 64
        [IO.File]::WriteAllText($temporary,$json + [Environment]::NewLine,[Text.UTF8Encoding]::new($false))
        Assert-OrdinaryPath $config
        if ($null -eq $Original) {
            [IO.File]::Move($temporary,$config)
        } else {
            if ([IO.File]::ReadAllText($config) -cne $Original) { throw 'The project MCP configuration changed during setup.' }
            [IO.File]::Replace($temporary,$config,[NullString]::Value)
        }
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Get-RuntimeId([string]$ExpectedNodeHash) {
    $hasher = [Security.Cryptography.SHA256]::Create()
    $binary = [IO.File]::OpenRead($NodeExe)
    try { $nodeHash = [BitConverter]::ToString($hasher.ComputeHash($binary)).Replace('-','') }
    finally { $binary.Dispose(); $hasher.Dispose() }
    if ($ExpectedNodeHash -and $nodeHash -cne $ExpectedNodeHash) { throw 'The registered Node executable changed.' }
    $probe = @'
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const root=process.argv[1],lock='node_modules/.package-lock.json';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const files=new Set();
function ordinary(full) {
    if(fs.lstatSync(full).isSymbolicLink())throw Error('The trusted runtime contains a redirected path.');
}
function walk(dir) {
    ordinary(dir);
    for(const child of fs.readdirSync(dir,{withFileTypes:true})) {
        const full=path.join(dir,child.name);
        ordinary(full);
        if(child.isDirectory())walk(full);
        else if(child.isFile())files.add(full);
        else throw Error('Unexpected runtime entry.');
    }
}
ordinary(path.join(root,'node_modules'));
ordinary(path.join(root,lock));
const packages=JSON.parse(fs.readFileSync(path.join(root,lock),'utf8')).packages;
walk(path.join(root,'dist'));
for(const name of Object.keys(packages)) {
    if(!/^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/.test(name))
        throw Error('Invalid dependency path.');
    let dir=root;
    for(const part of name.split('/')) {
        if(part==='.'||part==='..')throw Error('Invalid dependency component.');
        dir=path.join(dir,part);
        ordinary(dir);
    }
    walk(dir);
}
for(const name of ['package.json',lock]) {
    const full=path.join(root,name);
    ordinary(full);
    files.add(full);
}
const manifest=[...files].map(full=>path.relative(root,full)+' '+hash(fs.readFileSync(full))).sort().join('\n');
process.stdout.write(hash(manifest));
'@
    $saved = @{}
    try {
        foreach ($name in 'NODE_OPTIONS','NODE_PATH','CHATLEDGER_LOCAL_TOKEN') {
            $saved[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
            [Environment]::SetEnvironmentVariable($name,$null,'Process')
        }
        $digest = & $NodeExe -e $probe $install
        if ($LASTEXITCODE -ne 0 -or $digest -cnotmatch '^[a-f0-9]{64}$') { throw 'Unable to verify the trusted Framer runtime.' }
        return $nodeHash + '.' + $digest
    } finally {
        foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name,$saved[$name],'Process') }
    }
}

function Read-Registration {
    Assert-OrdinaryPath (Split-Path -Parent $directory)
    Assert-OrdinaryPath $directory
    Assert-OrdinaryPath $credential
    if (!(Test-Path -LiteralPath $credential -PathType Leaf)) { throw 'Register ChatLedger from your owner terminal first.' }
    $secure = Get-Content -LiteralPath $credential -Raw | ConvertTo-SecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) | ConvertFrom-Json
    } catch { throw 'The protected ChatLedger registration could not be read.' }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
        $secure.Dispose()
    }
}

if ($Mode -eq 'Serve') {
    $registration = Read-Registration
    if ($registration.repo -cne $Repo -or $registration.token -cnotmatch $tokenPattern -or
        $registration.origin -cnotmatch $originPattern -or
        $registration.project -cnotmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') {
        throw 'The protected ChatLedger registration did not match this workspace.'
    }
    if ([IO.Path]::GetFullPath($NodeExe) -ine $registration.node -or
        (Get-RuntimeId ($registration.runtime -split '\.',2)[0]) -cne $registration.runtime) {
        throw 'The registered runtime changed. Review the build and register it again before passing credentials.'
    }
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $NodeExe
    $start.Arguments = ('"{0}" mcp --chatledger-project {1}' -f $cli,$registration.project)
    $start.WorkingDirectory = $Repo
    $start.UseShellExecute = $false
    foreach ($variable in 'NODE_OPTIONS','NODE_PATH','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','FRAMER_PLAN_APPROVAL_KEY') {
        $start.EnvironmentVariables.Remove($variable)
    }
    $start.EnvironmentVariables['CHATLEDGER_LOCAL_TOKEN'] = $registration.token
    $start.EnvironmentVariables['CHATLEDGER_ORIGIN'] = $registration.origin
    try { $child = [Diagnostics.Process]::Start($start) }
    finally {
        $start.EnvironmentVariables.Remove('CHATLEDGER_LOCAL_TOKEN')
        $registration.token = $null
    }
    try { $child.WaitForExit(); exit $child.ExitCode }
    finally { $child.Dispose() }
}

Assert-OrdinaryPath $config
$original = if ([IO.File]::Exists($config)) { [IO.File]::ReadAllText($config) }
try {
    $settings = if ($null -eq $original) { [pscustomobject]@{} } else { ConvertFrom-Json -InputObject $original }
} catch { throw 'The project MCP configuration is invalid JSON.' }
if ($null -eq $settings -or $settings -isnot [pscustomobject]) { throw 'The project MCP configuration must be an object.' }
if ($settings.PSObject.Properties['mcpServers']) {
    if ($settings.mcpServers -isnot [pscustomobject]) { throw 'The project MCP server registry must be an object.' }
} else {
    Add-Member -InputObject $settings -NotePropertyName 'mcpServers' -NotePropertyValue ([pscustomobject]@{})
}
$existing = $settings.mcpServers.$name
$entryScript = $PSCommandPath
if ($Mode -eq 'Remove') {
    if ($existing) {
        if ($existing.command -ine 'powershell.exe' -or $existing.args -notcontains $entryScript -or $existing.args -notcontains $Repo) {
            throw 'The existing entry does not belong to this Framer launcher.'
        }
        $settings.mcpServers.PSObject.Properties.Remove($name)
        Save-McpConfig $settings $original
    }
    Assert-OrdinaryPath (Split-Path -Parent $directory)
    Assert-OrdinaryPath $directory
    Assert-OrdinaryPath $credential
    if (Test-Path -LiteralPath $credential -PathType Leaf) { Remove-Item -LiteralPath $credential }
    return
}

if (!$AllowProviderAccess) {
    throw 'Review the Claude Code provider, then explicitly authorize it to receive this project context.'
}
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Build Framer before registering ChatLedger.' }
$NodeExe = (Get-Command $NodeExe -ErrorAction Stop).Source
$desired = @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned',
    '-File',$entryScript,'-Mode','Serve','-Repo',$Repo,'-NodeExe',$NodeExe)
if ($existing -and ($existing.command -ine 'powershell.exe' -or $existing.type -cne 'stdio' -or
    ($existing.args -join [char]0) -cne ($desired -join [char]0) -or
    ($existing.env -and @($existing.env.PSObject.Properties).Count))) {
    throw 'A different MCP entry already uses framer-chatledger. Review it before replacing it.'
}
Push-Location -LiteralPath $Repo
try {
    $bindingModule = Join-Path $install 'dist\core\state\chatledger-binding.js'
    $legacy = $env:CHATLEDGER_LOCAL_TOKEN
    try {
        Remove-Item Env:CHATLEDGER_LOCAL_TOKEN -ErrorAction SilentlyContinue
        $binding = & $NodeExe -e 'const a=require(process.argv[1]).readChatLedgerAssociation(process.cwd());if(a)console.log(JSON.stringify(a));' $bindingModule
        if ($LASTEXITCODE) { throw 'Unable to read the saved Framer workspace association.' }
    } finally {
        if ($null -ne $legacy) { $env:CHATLEDGER_LOCAL_TOKEN = $legacy }
        $legacy = $null
    }
    if (!$binding) { throw 'Run framer init (if needed) and framer develop link before registering.' }
    $link = $binding | ConvertFrom-Json
    Assert-OrdinaryPath (Split-Path -Parent $directory)
    Assert-OrdinaryPath $directory
    Assert-OrdinaryPath $credential
    if (Test-Path -LiteralPath $credential -PathType Leaf) {
        $previous = Read-Registration
        if ($previous.repo -cne $Repo -or $previous.project -cne $link.projectId -or $previous.origin -cne $link.origin) {
            throw 'The registration binds a different project. Remove it before opting in again.'
        }
        $previous.token = $null
        if ($previous.node -ine $NodeExe -or $previous.runtime -cne (Get-RuntimeId)) {
            throw 'The trusted runtime changed. Remove this registration and enroll its reviewed replacement.'
        }
    } else {
        if ($env:CHATLEDGER_LOCAL_TOKEN) { $token = $env:CHATLEDGER_LOCAL_TOKEN }
        else {
            $secure = Read-Host 'Existing ChatLedger local bearer token' -AsSecureString
            $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
            try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
            finally {
                [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
                $secure.Dispose()
            }
        }
        try {
            if ($token -cnotmatch $tokenPattern -or $link.origin -cnotmatch $originPattern) { throw 'Invalid ChatLedger token or loopback origin.' }
            $payload = @{repo=$Repo;project=$link.projectId;origin=$link.origin;token=$token;node=$NodeExe;runtime=(Get-RuntimeId)} |
                ConvertTo-Json -Compress
            $encrypted = ConvertTo-SecureString $payload -AsPlainText -Force
            try { $ciphertext = ConvertFrom-SecureString $encrypted }
            finally { $encrypted.Dispose(); $payload = $null }
            [void][IO.Directory]::CreateDirectory($directory)
            Assert-OrdinaryPath (Split-Path -Parent $directory)
            Assert-OrdinaryPath $directory
            $file = [IO.File]::Open($credential,'CreateNew','Write','None')
            try {
                $data = [Text.Encoding]::ASCII.GetBytes($ciphertext)
                $file.Write($data,0,$data.Length)
            } finally { $file.Dispose() }
        } finally { $token = $null }
    }
    if (!$existing) {
        Add-Member -InputObject $settings.mcpServers -NotePropertyName $name -NotePropertyValue @{
            type='stdio';command='powershell.exe';args=$desired
        }
        Save-McpConfig $settings $original
        Write-Host 'Registered ChatLedger in the project MCP configuration.'
    } else { Write-Host 'ChatLedger is already registered for this project.' }
} finally { Pop-Location }
