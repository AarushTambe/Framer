'use strict';
// Owner-invoked, synthetic qualification only. Never opens a real project or accepts a retained solution.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const model = 'krith/qwen2.5.1-coder-7b-instruct:IQ3_M';
const modelDigest = 'be0cb7b58fc0d0754150aa74302ba6287e6b1a07f55d516bcee9c0809ddeecb7';
const sourcePath = 'src/intervals.cjs';
const candidateSpec = 'tests/acceptance.json';
const independentSpec = 'tests/independent.json';
const source = `// Return the union of a list of inclusive integer intervals.
module.exports = function mergeIntervals(intervals) {
    return intervals.slice().sort((a, b) => a[0] - b[0]);
};
`;
const requirement = 'Fix mergeIntervals so it returns sorted inclusive integer intervals, merging overlapping or adjacent intervals. Preserve gaps and handle empty input. Inputs are valid pairs of safe integers with start <= end. Export the same function; use no dependencies.';
const criteria = ['Merge overlapping and adjacent intervals into their union.', 'Return intervals ordered by start; preserve gaps and handle empty input.', 'Preserve the dependency-free CommonJS function interface.'];
// Freeze distinct cases before any inference; never transmit expected values to the model or candidate.
const acceptance = {schemaVersion:1,cases:[
    {args:[[[5,8],[1,3],[3,6],[11,12]]],expected:[[1,8],[11,12]]},
    {args:[[[4,4],[1,2],[3,3]]],expected:[[1,4]]},
]};
const independent = {schemaVersion:1,cases:[
    {args:[[]],expected:[]},
    {args:[[[9,10],[-4,-2],[-3,-3],[0,1],[1,2],[5,5]]],expected:[[-4,-2],[0,2],[5,5],[9,10]]},
]};
async function main() {
    if (process.argv.length !== 3 || process.argv[2] !== '--run') throw new Error('Use --run to approve this fixed disposable benchmark.');
    if (process.platform !== 'win32' || process.env.FRAMER_OLLAMA_NO_CLOUD !== '1') throw new Error('Requires Windows and an operator-attested cloud-disabled local Ollama server.');
    const Database = require('better-sqlite3');
    const { OllamaProvider } = require('../dist/v2/inference/ollama.js');
    const load = name => require('../dist/v2/runtime/'+name+'.js');
    const {captureSources} = load('source-manifest');
    const {freezePacket} = load('packet-seal');
    const {approvePlan} = load('plan-approval');
    const {prepareNativePodmanDevelopment,runNativePodmanDevelopment} = load('native-podman');
    const provider = new OllamaProvider({port:Number(process.env.FRAMER_OLLAMA_PORT || 11434),cloudDisabledAttested:true});
    const installed = await provider.discover();
    assert.ok(installed.some(item=>item.model===model && item.digest===modelDigest),'Previously qualified model and digest not found; no inference dispatched.');
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-native-benchmark-'));
    const repo = path.join(root,'source');
    const paths = [sourcePath,candidateSpec,independentSpec];
    for (const [name,content] of [[sourcePath,source],[candidateSpec,JSON.stringify(acceptance)],[independentSpec,JSON.stringify(independent)]]) {
        const file=path.join(repo,name); fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,content,{flag:'wx'});
    }
    const base=captureSources(repo,paths);
    const packet=freezePacket({implementationPacket:{authoritativeTask:{rawTask:requirement,
        specificationCompleteness:'ARCHITECT_SPECIFIED',unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:criteria}},persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const {bundle,review,profile}=prepareNativePodmanDevelopment(base,packet,{model,modelDigest,sourcePath,candidateSpec,independentSpec});
    const approvalKey=randomBytes(32).toString('hex'),authorizationKey=randomBytes(32).toString('hex');
    const approval=approvePlan(bundle,{expectedRevision:base.sha256,expectedSha256:bundle.packet.sha256,
        expectedProposalSha256:review.proposalSha256,mode:'native-podman',approvalKey,allowNativePodman:true});
    const db=new Database(path.join(root,'run.sqlite'));
    const calls=[]; const started=Date.now();
    const evidence={schemaVersion:1,benchmark:'001G-interval-union',model,modelDigest,profile,requirement,criteria,
        baseSha256:base.sha256,packetSha256:bundle.packet.sha256,proposalSha256:review.proposalSha256,calls};
    const controller=new AbortController(); const cancel=()=>controller.abort(); process.once('SIGINT',cancel);
    console.log(JSON.stringify({phase:'start',root,model,modelDigest,requirement}));
    try {
        const result=await runNativePodmanDevelopment({db,base,bundle,expectedPacketSha256:bundle.packet.sha256,
            expectedProposalSha256:review.proposalSha256,approval,approvalKey,authorizationKey,signal:controller.signal,
            provider:{generate:async input=>{
                const call={number:calls.length+1}; calls.push(call);
                console.log(JSON.stringify({phase:'model-start',call:call.number}));
                const response=await provider.generate(input);
                let action; try { action=JSON.parse(response.output); } catch { /* The coding loop owns action validation. */ }
                Object.assign(call,{operation:typeof action?.op==='string' && ['list','search','read','replace','test','finish'].includes(action.op)?action.op:null,outcome:response.outcome,usage:response.usage,elapsedMs:response.elapsedMs});
                console.log(JSON.stringify({phase:'model-result',...call})); return response;
            }}});
        evidence.result=result;
        evidence.receipts=db.prepare('SELECT request_id,maximum FROM runtime_budget_receipt_v1 WHERE run_id=? ORDER BY request_id').all(result.runId);
        assert.equal(captureSources(repo,paths).sha256,base.sha256);
        evidence.originalUnchanged=true;
        if (result.status!=='verified-candidate') throw new Error('Fresh model did not return a verified candidate: '+result.status);
        assert.ok(calls.length>0);
        assert.equal(result.checks[0].phase,'baseline'); assert.equal(result.checks[0].passed,false);
        assert.equal(result.checks.at(-1).phase,'independent'); assert.equal(result.checks.at(-1).passed,true);
        const integrated=load('manifest-integration').integrateSources({schemaVersion:1,base,replacement:result.replacement,replacements:result.changes},base.sha256,result.replacement.sha256);
        try { assert.equal(captureSources(integrated.workspace,paths).sha256,result.revision); }
        finally { fs.rmSync(integrated.workspace,{recursive:true,force:true}); }
        const after=Buffer.from(result.replacement.files[0].contentBase64,'base64').toString('utf8');
        fs.writeFileSync(path.join(root,'candidate.cjs'),after,{flag:'wx'});
        const beforeLines=source.replace(/\n$/,'').split('\n'),afterLines=after.replace(/\n$/,'').split('\n');
        fs.writeFileSync(path.join(root,'review.diff'),['--- a/'+sourcePath,'+++ b/'+sourcePath,`@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,...beforeLines.map(x=>'-'+x),...afterLines.map(x=>'+'+x),...(after.endsWith('\n')?[]:['\\ No newline at end of file']),''].join('\n'),{flag:'wx'});
        evidence.status='verified-functional-candidate';
    } catch(error) {
        evidence.status='failed'; evidence.error=error.message; process.exitCode=1;
        evidence.originalUnchanged=captureSources(repo,paths).sha256===base.sha256;
    } finally {
        process.removeListener('SIGINT',cancel);
        evidence.elapsedMs=Date.now()-started;
        if (!evidence.receipts && db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_budget_receipt_v1'").get()) {
            evidence.receipts=db.prepare('SELECT run_id,request_id,maximum FROM runtime_budget_receipt_v1 ORDER BY request_id').all();
        }
        db.close();
        const file=path.join(root,'evidence.json'); fs.writeFileSync(file,JSON.stringify(evidence,null,2),{flag:'wx'});
        console.log(JSON.stringify({status:evidence.status,checks:evidence.result?.checks,originalUnchanged:evidence.originalUnchanged,error:evidence.error,evidence:file,elapsedMs:evidence.elapsedMs}));
    }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
