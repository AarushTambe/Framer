[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('InspectEnvironment','Qualify','AcceptQualification')][string]$Phase,
    [Parameter(Mandatory)][string]$ArtifactDirectory,
    [string]$ImageRef = 'localhost/framer-project-toolchain:v1',
    [string]$Model = 'qwen2.5-coder:7b-instruct-q4_K_M',
    [string]$TapFile = '',
    [string]$ProfileJson = '',
    [string]$NodeExe = 'node.exe'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if ((Get-Location).Path -ne $root) { throw 'Run this script from the Framer root.' }
$artifacts = [IO.Path]::GetFullPath($ArtifactDirectory)
if ($artifacts -ieq $root -or $artifacts.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use a private artifact directory outside the Framer checkout.'
}
if (!(Test-Path -LiteralPath $artifacts)) { New-Item -ItemType Directory -Path $artifacts | Out-Null }

$wsl = Join-Path $env:SystemRoot 'System32/wsl.exe'

if ($Phase -eq 'InspectEnvironment') {
    $rootless = & $wsl -d Ubuntu --exec /usr/bin/podman info --format '{{.Host.Security.Rootless}}'
    if ($LASTEXITCODE -ne 0 -or $rootless.Trim() -ne 'true') {
        throw 'Rootless Podman in WSL Ubuntu is required.'
    }
    $ollamaModels = & ollama list 2>&1
    $imageId = (& $wsl -d Ubuntu --exec /usr/bin/podman image inspect --format '{{.Id}}' $ImageRef).Trim()
    $lockSha = (& $wsl -d Ubuntu --exec /usr/bin/podman image inspect --format '{{index .Config.Labels \"io.framer.lockfile-sha256\"}}' $ImageRef).Trim()
    $layers = (& $wsl -d Ubuntu --exec /usr/bin/podman image inspect --format '{{json .RootFS.Layers}}' $ImageRef) | ConvertFrom-Json
    $summary = @{
        rootless = $rootless.Trim()
        model = $Model
        ollamaModels = ($ollamaModels | Out-String).Trim()
        imageRef = $ImageRef
        imageDigest = $imageId
        lockfileSha256 = $lockSha
        dependencyLayerDigest = $layers[-1].Replace('sha256:', '')
    }
    $out = Join-Path $artifacts 'environment-inspection.json'
    [IO.File]::WriteAllText($out, ($summary | ConvertTo-Json -Depth 4))
    Write-Output "Saved environment inspection to $out"
    return
}

if ($Phase -eq 'Qualify') {
    $rootless = & $wsl -d Ubuntu --exec /usr/bin/podman info --format '{{.Host.Security.Rootless}}'
    if ($LASTEXITCODE -ne 0 -or $rootless.Trim() -ne 'true') {
        throw 'Rootless Podman in WSL Ubuntu is required.'
    }
    $imageId = (& $wsl -d Ubuntu --exec /usr/bin/podman image inspect --format '{{.Id}}' $ImageRef).Trim()
    $lockSha = (& $wsl -d Ubuntu --exec /usr/bin/podman image inspect --format '{{index .Config.Labels \"io.framer.lockfile-sha256\"}}' $ImageRef).Trim()
    $layers = (& $wsl -d Ubuntu --exec /usr/bin/podman image inspect --format '{{json .RootFS.Layers}}' $ImageRef) | ConvertFrom-Json
    $depLayer = $layers[-1].Replace('sha256:', '')

    $env:FRAMER_TEST_PROJECT_PODMAN = '1'
    $env:FRAMER_PROJECT_IMAGE = $imageId
    $env:FRAMER_PROJECT_DEPENDENCY_LAYER = $depLayer
    $env:FRAMER_PROJECT_LOCKFILE_SHA256 = $lockSha
    if ($ProfileJson) {
        $env:FRAMER_PROJECT_PROFILE_JSON = [IO.Path]::GetFullPath($ProfileJson)
        $env:FRAMER_PROJECT_BASE_JSON = Join-Path (Split-Path -Parent $env:FRAMER_PROJECT_PROFILE_JSON) 'base.json'
    }
    $tapOut = Join-Path $artifacts 'project-qualification.tap'
    $tapText = (& $NodeExe --test --test-concurrency=1 tests/project-podman-live.cjs | Out-String)
    $exit = $LASTEXITCODE
    [IO.File]::WriteAllText($tapOut, $tapText)
    Write-Output $tapText
    if ($exit -ne 0 -or $tapText -notmatch '(?m)^# pass 5\s*$' -or $tapText -notmatch '(?m)^# fail 0\s*$') {
        throw "Live DEC04 project qualification failed (exit $exit). See $tapOut"
    }
    Write-Output "Qualification TAP saved to $tapOut"
    return
}

if ($env:FRAMER_PLAN_APPROVAL_KEY -cnotmatch '^[0-9a-f]{64}$') {
    throw 'Load the owner-held FRAMER_PLAN_APPROVAL_KEY privately before accepting qualification.'
}
if (!(Test-Path -LiteralPath $TapFile) -or !(Test-Path -LiteralPath $ProfileJson)) {
    throw 'Provide -TapFile and -ProfileJson for qualification acceptance.'
}
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $TapFile).Hash.ToLowerInvariant()
$receiptOut = Join-Path $artifacts 'project-qualification.json'
$script = "const fs=require('fs');const q=require('./dist/v2/runtime/project-qualification.js');const r=q.acceptProjectQualification({tap:fs.readFileSync(process.argv[1],'utf8'),evidenceSha256:process.argv[2],profile:JSON.parse(fs.readFileSync(process.argv[3],'utf8')),key:process.env.FRAMER_PLAN_APPROVAL_KEY});fs.writeFileSync(process.argv[4],JSON.stringify(r,null,2),{flag:'wx',mode:0o600});console.log(JSON.stringify({status:'project-qualification-accepted',output:process.argv[4],profileSha256:r.profileSha256,transportSha256:r.transportSha256}));"
& $NodeExe -e $script $TapFile $sha $ProfileJson $receiptOut
if ($LASTEXITCODE -ne 0) { throw 'Project qualification acceptance failed.' }
