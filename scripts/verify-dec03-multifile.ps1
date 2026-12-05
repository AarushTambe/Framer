#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Qualify','PrepareTask','RunTask')][string]$Phase,
    [Parameter(Mandatory)][string]$ArtifactDirectory,
    [string]$NodeExe = 'node.exe',
    [switch]$AcceptQualification,
    [switch]$ApproveReviewedTask
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if ((Get-Location).Path -ne $root) { throw 'Run this script from the Framer root.' }
$cli = Join-Path $root 'dist/cli/index.js'
$artifacts = [IO.Path]::GetFullPath($ArtifactDirectory)
if ([IO.Path]::GetRelativePath($root,$artifacts) -notmatch '^\.\.[\\/]') {
    throw 'Use a private artifact directory outside the Framer checkout.'
}
$tap = Join-Path $artifacts 'qualification.tap'
$qualification = Join-Path $artifacts 'qualification.json'
$job = Join-Path $artifacts 'reviewed-task.json'
$bundle = Join-Path $artifacts 'review.json'
$approval = Join-Path $artifacts 'approval.json'
$run = Join-Path $artifacts 'run'
$image = '98e6ef9c5dee87d59cef96a25b0f01181723ebe990154dec2025f3ddcddb4f5f'
$model = 'krith/qwen2.5.1-coder-7b-instruct:IQ3_M'
$modelDigest = 'be0cb7b58fc0d0754150aa74302ba6287e6b1a07f55d516bcee9c0809ddeecb7'

function Invoke-Checked {
    param([string]$Executable,[string[]]$Arguments,[string]$Directory,[int]$Seconds,[string]$Log)
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Executable
    $start.WorkingDirectory = $Directory
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    if ($Phase -eq 'Qualify') { $start.Environment['FRAMER_TEST_MULTIFILE_PODMAN'] = '1' }
    $child = [Diagnostics.Process]::Start($start)
    try {
        $out = $child.StandardOutput.ReadToEndAsync()
        $err = $child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit($Seconds * 1000)) {
            $child.Kill($true)
            throw "Command exceeded $Seconds seconds. Inspect any attempt artifacts before taking another action."
        }
        if (![Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($out,$err),5000)) { throw 'Command output streams did not close.' }
        $stdout = $out.GetAwaiter().GetResult()
        $stderr = $err.GetAwaiter().GetResult()
        if ($Log) {
            [IO.File]::WriteAllText($Log,$stdout)
            if ($stderr) { [IO.File]::WriteAllText("$Log.stderr",$stderr) }
        }
        if ($child.ExitCode -ne 0) {
            throw "Command exited $($child.ExitCode). Check the retained log $Log."
        }
        return $stdout
    } finally { $child.Dispose() }
}

function Write-NewFile([string]$File,[string]$Text) {
    $stream = [IO.File]::Open($File,[IO.FileMode]::CreateNew)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
        $stream.Write($bytes,0,$bytes.Length)
    } finally { $stream.Dispose() }
}

if ($Phase -eq 'Qualify') {
    if (Test-Path -LiteralPath $artifacts) { throw 'Qualification requires a new private artifact directory.' }
    New-Item -ItemType Directory -Path $artifacts | Out-Null
    $version = Invoke-Checked $NodeExe @('--version') $root 10 (Join-Path $artifacts 'node-version.txt')
    if ($version -notmatch '^v22\.') { throw 'Use Node 22 to build Framer.' }
    $wsl = Join-Path $env:SystemRoot 'System32/wsl.exe'
    $rootless = Invoke-Checked $wsl @('-d','Ubuntu','--exec','/usr/bin/podman','info','--format','{{.Host.Security.Rootless}}') $root 20 (Join-Path $artifacts 'podman-rootless.txt')
    if ($rootless.Trim() -ne 'true') { throw 'Qualification requires rootless Podman in WSL Ubuntu.' }
    $null = Invoke-Checked $wsl @('-d','Ubuntu','--exec','/usr/bin/podman','image','exists',$image) $root 15 (Join-Path $artifacts 'pinned-image.txt')
    $null = Invoke-Checked $NodeExe @('node_modules/typescript/bin/tsc','--outDir','dist','--incremental','false') $root 40 (Join-Path $artifacts 'build.txt')
    $tests = @('--test','--test-concurrency=1','--test-name-pattern=^multi-file live:','tests/multifile-podman-transport.cjs')
    $result = Invoke-Checked $NodeExe $tests $root 150 $tap
    $result
    Write-Output "Inspect each exact cancellation name and its absence result in $tap."
    return
}

if ($env:FRAMER_PLAN_APPROVAL_KEY -cnotmatch '^[0-9a-f]{64}$') { throw 'Load the owner-held signing key privately before proceeding.' }
if ($Phase -eq 'PrepareTask') {
    if (!$AcceptQualification) { throw 'Review qualification.tap, then pass -AcceptQualification explicitly.' }
    if ((Test-Path -LiteralPath $job) -or (Test-Path -LiteralPath $qualification)) { throw 'This qualification already has a task or acceptance record.' }
    $sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $tap).Hash.ToLowerInvariant()
    $accepted = Invoke-Checked $NodeExe @($cli,'develop','accept-multifile-qualification',$tap,'--evidence-sha256',$sha,'--confirm-qualification','--output',$qualification) $root 15 (Join-Path $artifacts 'qualification-accepted.txt')
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ('framer-multi-disposable-' + [guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path (Join-Path $fixture 'src') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $fixture 'tests') | Out-Null
    Write-NewFile (Join-Path $fixture 'src/app.cjs') "module.exports = n => require('./logic.cjs').oldScale(n);"
    Write-NewFile (Join-Path $fixture 'src/logic.cjs') 'exports.oldScale = n => n * 2;'
    Write-NewFile (Join-Path $fixture 'tests/acceptance.json') '{"schemaVersion":1,"cases":[{"args":[4],"expected":12}]}'
    Write-NewFile (Join-Path $fixture 'tests/independent.json') '{"schemaVersion":1,"cases":[{"args":[-5],"expected":-15},{"args":[0],"expected":0},{"args":[1.5],"expected":4.5}]}'
    $prepare = @($cli,'develop','prepare',
        'Update app.cjs to call triple exported by logic.cjs. Make logic.cjs delegate to new scale.cjs, which exports a multiplier of three.',
        '--source','src/app.cjs','--source','src/logic.cjs','--source','tests/acceptance.json','--source','tests/independent.json',
        '--allow-edit','src/app.cjs','--allow-edit','src/logic.cjs','--allow-create','src/scale.cjs',
        '--protected-test','tests/acceptance.json','--protected-test','tests/independent.json',
        '--acceptance','Both existing source files use the new scale helper and produce three times the input.',
        '--entrypoint','src/app.cjs','--candidate-spec','tests/acceptance.json','--independent-spec','tests/independent.json',
        '--model',$model,'--model-digest',$modelDigest,'--output',$bundle)
    $prepared = Invoke-Checked $NodeExe $prepare $fixture 20 (Join-Path $artifacts 'prepare.json') | ConvertFrom-Json
    $binding = @('--source-revision',$prepared.sourceRevision,'--packet-sha256',$prepared.packetSha256,'--proposal-sha256',$prepared.proposalSha256)
    $review = Invoke-Checked $NodeExe (@($cli,'develop','review',$bundle) + $binding) $fixture 15 (Join-Path $artifacts 'review-display.json')
    Write-NewFile $job (@{fixture=$fixture;packetSha256=$prepared.packetSha256;sourceRevision=$prepared.sourceRevision;proposalSha256=$prepared.proposalSha256} | ConvertTo-Json -Compress)
    $accepted
    $review
    return
}

if (!$ApproveReviewedTask) { throw 'Review review-display.json, then pass -ApproveReviewedTask explicitly.' }
if ($env:FRAMER_OLLAMA_NO_CLOUD -ne '1') { throw 'Start local cloud-disabled Ollama and attest FRAMER_OLLAMA_NO_CLOUD=1.' }
if ((Test-Path -LiteralPath $run) -or (Test-Path -LiteralPath $approval)) { throw 'This disposable task has already been attempted.' }
$identity = Get-Content -Raw -LiteralPath $job | ConvertFrom-Json
$binding = @('--source-revision',$identity.sourceRevision,'--packet-sha256',$identity.packetSha256,'--proposal-sha256',$identity.proposalSha256)
$null = Invoke-Checked $NodeExe (@($cli,'develop','approve',$bundle) + $binding +
    @('--qualification',$qualification,'--confirm-native','--output',$approval)) $identity.fixture 15 (Join-Path $artifacts 'approval-result.json')
$result = Invoke-Checked $NodeExe (@($cli,'develop','run',$bundle) + $binding +
    @('--qualification',$qualification,'--approval',$approval,'--output',$run)) $identity.fixture 280 (Join-Path $artifacts 'run-result.json') | ConvertFrom-Json
Write-Output ($result | ConvertTo-Json -Depth 10 -Compress)
if ($result.status -ne 'verified-candidate' -or !$result.originalUnchanged) {
    throw "Run failed: $($result.status). $($result.error) Evidence: $($result.evidence)"
}
$candidate = Get-Content -Raw -LiteralPath $result.candidate | ConvertFrom-Json
if ((($candidate.changes.path | Sort-Object) -join ',') -cne 'src/app.cjs,src/logic.cjs,src/scale.cjs' -or
    ($candidate.changes | Where-Object path -eq 'src/scale.cjs').expectedBaseSha256 -ne $null) {
    throw 'The verified candidate did not demonstrate both dependent replacements and the expected-absent creation.'
}
Invoke-Checked $NodeExe @($cli,'develop','inspect',$run) $identity.fixture 15 (Join-Path $artifacts 'inspection.json')
