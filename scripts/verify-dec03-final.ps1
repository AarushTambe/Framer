#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Qualify','PrepareTask','RunTask','Inspect','Publish')][string]$Phase,
    [Parameter(Mandatory)][string]$ArtifactDirectory,
    [string]$NodeExe = 'node.exe',
    [switch]$AcceptQualification,
    [string]$ReuseQualification,
    [switch]$ApproveReviewedTask,
    [string]$Project,
    [string]$Task,
    [string]$PriorAttempt,
    [string]$RunDirectory,
    [switch]$ConfirmProjectEvidence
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
$image = 'c3ef25cb557cc59464fa6f35677f9cdf6084fd7d722bae1433eebba3c9264cc2'
$model = 'krith/qwen2.5.1-coder-7b-instruct:IQ3_M'
$modelDigest = 'be0cb7b58fc0d0754150aa74302ba6287e6b1a07f55d516bcee9c0809ddeecb7'
if ($ReuseQualification -and ($Phase -ne 'PrepareTask' -or $AcceptQualification)) {
    throw 'Use -ReuseQualification only with PrepareTask and a previously signed qualification receipt.'
}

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
    if ($Phase -eq 'Qualify') {
        $start.Environment['FRAMER_TEST_TYPESCRIPT_PODMAN'] = '1'
        $start.Environment['FRAMER_TEST_BUILD'] = Join-Path $root 'dist'
    }
    if ($Log) {
        [IO.File]::WriteAllText($Log,'')
        [IO.File]::WriteAllText("$Log.stderr",'')
        [IO.File]::WriteAllText("$Log.exitcode",'')
    }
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
            [IO.File]::WriteAllText("$Log.stderr",$stderr)
            [IO.File]::WriteAllText("$Log.exitcode",[string]$child.ExitCode)
        }
        if ($child.ExitCode -ne 0) {
            $rawDetail = if ($stderr -and $stderr.Trim()) { $stderr.Trim() } elseif ($stdout -and $stdout.Trim()) { $stdout.Trim() } else { '' }
            $detail = if ($rawDetail.Length -gt 400) { $rawDetail.Substring(0,400) + '...' } else { $rawDetail }
            $location = if ($Log) { " Check retained logs $Log and $Log.stderr." } else { '' }
            $message = if ($detail) { "Command exited $($child.ExitCode): $detail$location" } else { "Command exited $($child.ExitCode).$location" }
            throw $message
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
    $tests = @('--test','--test-concurrency=1','--test-name-pattern=^typescript live:','tests/typescript-podman-transport.cjs')
    $result = Invoke-Checked $NodeExe $tests $root 150 $tap
    $result
    if ($result -notmatch '(?m)^# pass 4\s*$' -or $result -notmatch '(?m)^# skipped 0\s*$') {
        throw "Expected four live TypeScript qualification passes. See $tap."
    }
    Write-Output "Inspect each exact cancellation name and its absence result in $tap."
    return
}

if ($Phase -ne 'Inspect' -and $env:FRAMER_PLAN_APPROVAL_KEY -cnotmatch '^[0-9a-f]{64}$') {
    throw 'Load the owner-held signing key privately before proceeding.'
}
if ($Phase -eq 'PrepareTask') {
    if ([bool]$Project -ne [bool]$Task) { throw 'Supply both UUIDs for the designated disposable ChatLedger task.' }
    if (!$AcceptQualification -and !$ReuseQualification) { throw 'Accept the reviewed TAP or reuse a previously signed qualification.' }
    if ((Test-Path -LiteralPath $job) -or (Test-Path -LiteralPath $bundle)) { throw 'Use a fresh artifact directory for a fresh task review.' }
    if ($ReuseQualification) {
        if (Test-Path -LiteralPath $artifacts) { throw 'Qualification reuse requires a new artifact directory.' }
        $priorQualification = Get-Item -LiteralPath $ReuseQualification
        if ($priorQualification.PSIsContainer -or $priorQualification.Length -gt 4096) {
            throw 'Select a bounded signed qualification receipt file.'
        }
        New-Item -ItemType Directory -Path $artifacts | Out-Null
        Write-NewFile $qualification ([IO.File]::ReadAllText($priorQualification.FullName))
    }
    if (!(Test-Path -LiteralPath $qualification)) {
        $sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $tap).Hash.ToLowerInvariant()
        Invoke-Checked $NodeExe @($cli,'develop','accept-multifile-qualification',$tap,'--evidence-sha256',$sha,'--confirm-qualification','--typescript','--output',$qualification) $root 15 (Join-Path $artifacts 'qualification-accepted.txt')
    }
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ('framer-multi-disposable-' + [guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path (Join-Path $fixture 'src') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $fixture 'tests') | Out-Null
    Write-NewFile (Join-Path $fixture 'src/app.ts') 'export default function blocked(name: string): boolean { return name; }'
    Write-NewFile (Join-Path $fixture 'src/logic.ts') 'export function evaluate(name: string): boolean { return false; }'
    Write-NewFile (Join-Path $fixture 'tests/acceptance.json') '{"schemaVersion":1,"cases":[{"args":["notes.tmp"],"expected":true}]}'
    Write-NewFile (Join-Path $fixture 'tests/independent.json') '{"schemaVersion":1,"architecture":[{"from":"src/app.ts","exported":"default","to":"src/logic.ts","imported":"evaluate"},{"from":"src/logic.ts","exported":"evaluate","to":"src/rules.ts","imported":"default"}],"cases":[{"args":["src/main.ts"],"expected":false},{"args":["build/output.tmp"],"expected":true},{"args":["draft.tmp.txt"],"expected":false}]}'
    $prepare = @($cli,'develop','prepare',
        'Repair the TypeScript compile error. Export a default function in app.ts that forwards its path argument and result directly to evaluate from logic.ts. Export evaluate as an exact forwarder to the new default function from rules.ts. Implement rules.ts with the pinned ignore package (default import), adding pattern *.tmp and returning whether the supplied relative path is ignored. Use only the explicit sources.',
        '--source','src/app.ts','--source','src/logic.ts','--source','tests/acceptance.json','--source','tests/independent.json',
        '--allow-edit','src/app.ts','--allow-edit','src/logic.ts','--allow-create','src/rules.ts',
        '--protected-test','tests/acceptance.json','--protected-test','tests/independent.json',
        '--acceptance','Compile cleanly and preserve app to logic to rules delegation. Only paths matching *.tmp are ignored.',
        '--entrypoint','src/app.ts','--typescript','--candidate-spec','tests/acceptance.json','--independent-spec','tests/independent.json',
        '--model',$model,'--model-digest',$modelDigest,'--output',$bundle)
    if ($Project -or $Task) {
        $prepare += @('--chatledger-project',$Project,'--chatledger-task',$Task)
    }
    $prepared = Invoke-Checked $NodeExe $prepare $fixture 20 (Join-Path $artifacts 'prepare.json') | ConvertFrom-Json
    $binding = @('--source-revision',$prepared.sourceRevision,'--packet-sha256',$prepared.packetSha256,'--proposal-sha256',$prepared.proposalSha256)
    $review = Invoke-Checked $NodeExe (@($cli,'develop','review',$bundle) + $binding + @('--qualification',$qualification)) $fixture 15 (Join-Path $artifacts 'review-display.json')
    Write-NewFile $job (@{fixture=$fixture;packetSha256=$prepared.packetSha256;sourceRevision=$prepared.sourceRevision;proposalSha256=$prepared.proposalSha256;project=$Project;task=$Task} | ConvertTo-Json -Compress)
    $review
    return
}

$identity = Get-Content -Raw -LiteralPath $job | ConvertFrom-Json
if($RunDirectory) { $run = [IO.Path]::GetFullPath($RunDirectory) }
if($Phase -eq 'Inspect') {
    if (!(Test-Path -LiteralPath $run)) {
        $runStderr = Join-Path $artifacts 'run-result.json.stderr'
        $priorError = if (Test-Path -LiteralPath $runStderr) { (Get-Content -Raw -LiteralPath $runStderr).Trim() } else { '' }
        $suffix = if ($priorError) { " Prior RunTask stderr: $priorError" } else { '' }
        throw "Run directory $run does not exist (no run was admitted).$suffix"
    }
    Invoke-Checked $NodeExe @($cli,'develop','inspect',$run) $identity.fixture 15 (Join-Path $artifacts 'inspect-result.json')
    return
}
if($Phase -eq 'Publish') {
    if(!$ConfirmProjectEvidence -or !$identity.project) { throw 'Explicitly confirm evidence publication for the reviewed disposable task.' }
    $receipt = Invoke-Checked $NodeExe @($cli,'develop','publish',$run,'--confirm-project-evidence') $identity.fixture 30 ''
    $receipt
    return
}
if ($RunDirectory) { throw 'RunTask determines its own new run directory.' }
if (!$ApproveReviewedTask) { throw 'Review review-display.json, then pass -ApproveReviewedTask explicitly.' }
if ($env:FRAMER_OLLAMA_NO_CLOUD -ne '1') { throw 'Start local cloud-disabled Ollama and attest FRAMER_OLLAMA_NO_CLOUD=1.' }
$operation = @('run',$bundle)
$runLog = 'run-result.json'
$approvalLog = 'approval-result.json'
if($PriorAttempt) {
    $priorDirectory = [IO.Path]::GetFullPath($PriorAttempt)
    $prior = Invoke-Checked $NodeExe @($cli,'develop','inspect',$priorDirectory) $identity.fixture 15 '' | ConvertFrom-Json
    if ($prior.status -ne 'interrupted') { throw 'Only an interrupted attempt can restart. Prepare a fresh review for a terminal attempt.' }
    $tag = [guid]::NewGuid().ToString()
    $run = Join-Path $artifacts ('restart-' + $tag)
    $approval = Join-Path $artifacts ('restart-approval-' + $tag + '.json')
    $runLog = 'restart-result-' + $tag + '.json'
    $approvalLog = 'restart-approval-result-' + $tag + '.json'
    $operation = @('restart',$priorDirectory,$bundle)
} else {
    $consumed = @(Get-ChildItem -LiteralPath $artifacts -Filter 'approval*.json.consumed' -Force)
    if ((Test-Path -LiteralPath $run) -or $consumed.Count) { throw 'This disposable task has already been attempted.' }
    if (Test-Path -LiteralPath $approval) {
        # A denied preflight leaves an unused approval. Preserve it and bind a fresh approval to this review.
        $tag = [guid]::NewGuid().ToString()
        $approval = Join-Path $artifacts ('approval-' + $tag + '.json')
        $approvalLog = 'approval-result-' + $tag + '.json'
        $runLog = 'run-result-' + $tag + '.json'
    }
}
if ((Test-Path -LiteralPath $run) -or (Test-Path -LiteralPath $approval) -or (Test-Path -LiteralPath "$approval.consumed")) {
    throw 'This disposable task has already been attempted.'
}
$binding = @('--source-revision',$identity.sourceRevision,'--packet-sha256',$identity.packetSha256,'--proposal-sha256',$identity.proposalSha256)
$approve = @($cli,'develop','approve',$bundle) + $binding + @('--qualification',$qualification,'--confirm-native','--output',$approval)
if($identity.project) { $approve += '--confirm-project' }
$null = Invoke-Checked $NodeExe $approve $identity.fixture 30 (Join-Path $artifacts $approvalLog)
$command = @($cli,'develop') + $operation + $binding + @('--qualification',$qualification,'--approval',$approval,'--output',$run)
$result = Invoke-Checked $NodeExe $command $identity.fixture 360 (Join-Path $artifacts $runLog) | ConvertFrom-Json
if ($result.status -ne 'verified-candidate' -or !$result.originalUnchanged) { throw 'Expected an independently verified candidate and unchanged original sources.' }
if($result.checks[0].feedback -notmatch '^Pinned TypeScript compilation failed') { throw 'The fixture did not record the intended failed compilation baseline.' }
$candidate = Get-Content -Raw -LiteralPath $result.candidate | ConvertFrom-Json
if ((($candidate.changes.path | Sort-Object) -join ',') -cne 'src/app.ts,src/logic.ts,src/rules.ts' -or
    ($candidate.changes | Where-Object path -eq 'src/rules.ts').expectedBaseSha256 -ne $null) {
    throw 'The verified candidate did not demonstrate both dependent replacements and the expected-absent creation.'
}
$result | ConvertTo-Json -Depth 8
Write-Output "Run directory $run. Use -Phase Inspect -RunDirectory with this exact directory."
