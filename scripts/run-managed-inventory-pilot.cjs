// Owner-approved one-file managed pilot. The HTTP fixture supplies disposable project scope.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const Database = require('better-sqlite3');
const ts = require('typescript');
const load = name => require('../dist/v2/runtime/'+name+'.js');
const ledger = require('../dist/core/state/chatledger-live.js');
const { OllamaProvider } = require('../dist/v2/inference/ollama.js');
const { captureSources, inspectSources } = load('source-manifest');
const { freezePacket, canonicalJson } = load('packet-seal');
const target = 'src/v2/inference/provider-inventory.ts';
const protectedPath = path.join(__dirname,'../tests/managed-inventory-protected.cjs');
const probe = path.join(__dirname,'probe-windows-containment.cjs');
const modelId = 'krith/qwen2.5.1-coder-7b-instruct:IQ3_M';
const modelDigest = 'be0cb7b58fc0d0754150aa74302ba6287e6b1a07f55d516bcee9c0809ddeecb7';
const retainedProposal = {
    base:'3026c29d997232993cbf2479d5ebe5907fac0265ab76c6479a287072f5edd8a4',
    candidate:'6fb64f27db2506ca2010964679c3495cf62f96f59d433b837de8b1d7bf655a23',
};
const maxCheckMs = 9000;
const sha = value => createHash('sha256').update(value).digest('hex');
const exec = promisify(execFile);
const digest = /^[a-f0-9]{64}$/i;
const operation = 'managed.inventory-pilot';
const mode = 'managed-inventory-pilot';

function task(rawTask, criteria) {
    return {rawTask,specificationCompleteness:'ARCHITECT_SPECIFIED',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:criteria}};
}

function approval(base, context, testSha256, profileSha256, requirement) {
    const packet = freezePacket({implementationPacket:{
        authoritativeTask:task(requirement,['Reject duplicate platform hints within a model row and keep valid rows working']),
        persistentProjectState:{chatLedger:context},
        repositoryFacts:{managedInventoryPilot:{path:target,testSha256,profileSha256}},
        framerAnalysis:{},diagnosticTelemetry:{},
    }},base.sha256);
    const tasks = [{id:'fix',summary:'Investigate and repair approved file',dependsOn:[],acceptanceCriteria:[0]},
        {id:'verify',summary:'Run protected and independent checks',dependsOn:['fix'],acceptanceCriteria:[0]}];
    const bundle = {schemaVersion:1,packet,proposal:{schemaVersion:1,tasks}};
    const binding = {expectedRevision:base.sha256,expectedSha256:packet.sha256};
    const {reviewPlan,approvePlan} = load('plan-approval');
    const {proposalSha256} = reviewPlan(bundle,binding);
    const approvalKey = randomBytes(32).toString('hex');
    const planApproval = approvePlan(bundle,{...binding,expectedProposalSha256:proposalSha256,mode,
        approvalKey,allowManagedInventoryPilot:true});
    return {packet,bundle,planApproval,approvalKey,proposalSha256};
}

function compileCandidate(snapshot) {
    const checked = inspectSources(snapshot,snapshot.sha256).verified;
    assert.equal(checked.files.length,1);
    assert.equal(checked.files[0].path,target);
    const source = Buffer.from(checked.files[0].contentBase64,'base64').toString('utf8');
    const result = ts.transpileModule(source,{fileName:target,reportDiagnostics:true,
        compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
    if (result.diagnostics.some(item=>item.category===ts.DiagnosticCategory.Error)) return null;
    return result.outputText.replace(/\r\n/g,'\n');
}

// This pilot permits only a side-effect-free duplicate predicate. A candidate cannot
// run top-level setup or modify intrinsics used by the independently pinned oracle.
function allowedInventoryRevision(before, after) {
    const anchor="platformHints.some(hint => typeof hint !== 'string' || !platform.test(hint))";
    const alternatives=[
        anchor.replace('test(hint))','test(hint) || platformHints.indexOf(hint) !== platformHints.lastIndexOf(hint))'),
        anchor+' || new Set(platformHints).size !== platformHints.length',
        'new Set(platformHints).size !== platformHints.length || '+anchor,
        "platformHints.some((hint, index) => typeof hint !== 'string' || !platform.test(hint) || platformHints.indexOf(hint) !== index)",
    ];
    return before.includes(anchor) && alternatives.some(rule=>before.replace(anchor,rule)===after);
}

async function main() {
    const [requirement = process.env.FRAMER_MANAGED_REQUIREMENT] = process.argv.slice(2);
    const {FRAMER_MANAGED_FIXTURE,FRAMER_MANAGED_PROJECT_ID:project,FRAMER_MANAGED_TASK_ID:taskId,
        FRAMER_MANAGED_NEXT_TASK_ID:nextTask,FRAMER_MANAGED_CODEX:codex,FRAMER_MANAGED_OUTPUT:output,
        FRAMER_PROBE_JOB_WRAPPER:helper} = process.env;
    assert.equal(FRAMER_MANAGED_FIXTURE,'1','This pilot runs only under the disposable ChatLedger fixture.');
    assert.ok(typeof requirement==='string' && requirement.length<=800 && requirement.trim());
    assert.ok(project && taskId && nextTask && taskId!==nextTask);
    assert.ok(path.isAbsolute(output??'') && path.isAbsolute(codex??'') && path.isAbsolute(helper??''));
    const root = fs.realpathSync(output);
    const run = fs.mkdtempSync(path.join(root,'managed-inventory-'));
    const pinned = [[codex,'FRAMER_PROBE_CODEX_SHA256'],[helper,'FRAMER_PROBE_HELPER_SHA256'],
        [process.execPath,'FRAMER_PROBE_NODE_SHA256']];
    for (const [file,variable] of pinned) {
        const expected=process.env[variable];
        assert.ok(digest.test(expected??''));
        assert.equal(sha(fs.readFileSync(file)),expected.toLowerCase());
    }
    const testSha256=sha(fs.readFileSync(protectedPath));
    const profileSha256=sha(canonicalJson({testSha256,modelDigest,pinned:pinned.map(([,key])=>process.env[key].toLowerCase())}));
    const worktree=path.resolve(__dirname,'..');
    const base = captureSources(worktree,[target]);
    assert.equal(base.sha256,retainedProposal.base,'The approved inventory baseline changed.');
    const context = await ledger.fetchChatLedgerContext(project);
    assert.ok(context.tasks.items.some(entry=>entry.id===taskId) && context.tasks.items.some(entry=>entry.id===nextTask));
    const checkpointRevision=await ledger.captureProjectCheckpoint(project);
    const {packet,bundle,planApproval,approvalKey,proposalSha256}=approval(base,context,testSha256,profileSha256,requirement);
    const workspace=load('coding-workspace').createCodingWorkspace({base,baseSha256:base.sha256,packet,
        packetSha256:packet.sha256,approvedPaths:[target]});
    const runId=randomUUID();
    const db=new Database(path.join(run,'admission.sqlite'));
    try {
        const leases=new (load('run-lease').RunLeaseStore)(db);
        const budget=new (load('run-budget').RunBudgetStore)(db);
        const authorizations=new (load('execution-authorization').ExecutionAuthorizationStore)(db,
            randomBytes(32).toString('hex'),Date.now,testSha256);
        const scope={ownerId:'managed-local-pilot',projectId:project,runId,sourceRevision:base.sha256,
            packetSha256:packet.sha256,proposalSha256,mode,operations:[operation]};
        const {lease}=leases.acquire(runId,'pilot-worker','start',180_000);
        const permit=authorizations.issue(scope,{bundle,approval:planApproval,approvalKey,expiresAt:Date.now()+165_000});
        authorizations.consume(permit,scope,lease.owner,lease.fence);
        budget.initialize(runId,lease.owner,lease.fence,{wallMs:150_000,toolCalls:16,modelCalls:10,
            modelTokens:50_000,retries:0,outputBytes:140_000});
        db.exec(`CREATE TABLE pilot_candidate_checks (
            attempt TEXT PRIMARY KEY, revision TEXT NOT NULL, compiled_sha TEXT NOT NULL, result TEXT
        ) STRICT`);
        const guard=callback=>authorizations.withOperation(scope,lease.owner,lease.fence,operation,callback);
        const checks=[];
        const steps=[];
        const usage=[];
        const baselineCompiled=compileCandidate(base);
        assert.ok(baselineCompiled,'Invalid baseline TypeScript.');
        let sequence=0;
        async function check(snapshot,phase,signal) {
            signal?.throwIfAborted();
            const revision=snapshot.sha256;
            const attempt=phase+'-'+(++sequence);
            const compiled=compileCandidate(snapshot);
            if (!compiled) return {revision,passed:false,feedback:'The staged TypeScript has syntax errors.'};
            if (phase !== 'baseline' && !allowedInventoryRevision(baselineCompiled,compiled)) {
                return {revision,passed:false,feedback:'Pilot scope requires leaving every other statement intact. Extend the existing platformHints predicate with an indexOf/lastIndexOf duplicate check.'};
            }
            if (phase==='candidate') fs.writeFileSync(path.join(run,attempt+'.json'),canonicalJson(snapshot),{flag:'wx',mode:0o600});
            const compiledSha256=sha(compiled);
            const input=path.join(run,attempt+'.js');
            fs.writeFileSync(input,compiled,{flag:'wx',mode:0o600});
            const deadline=guard((grant,leaseUntil)=>{
                if (phase==='baseline' || phase==='integrated') {
                    const result=budget.reserve(runId,lease.owner,lease.fence,attempt,{
                        wallMs:maxCheckMs,toolCalls:1,modelCalls:0,modelTokens:0,retries:0,outputBytes:4096});
                    assert.equal(result.status,'reserved');
                    assert.ok(Date.now()<result.deadline);
                }
                db.prepare('INSERT INTO pilot_candidate_checks VALUES (?, ?, ?, NULL)').run(attempt,revision,compiledSha256);
                return Math.min(grant.expiresAt,leaseUntil,Date.now()+maxCheckMs);
            });
            const allowance=deadline-Date.now();
            assert.ok(allowance>0);
            const monotonic=process.hrtime.bigint()+BigInt(allowance)*1_000_000n;
            const inherited=['SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PATH','ProgramData',
                'FRAMER_PROBE_JOB_WRAPPER','FRAMER_PROBE_CODEX_SHA256','FRAMER_PROBE_NODE_SHA256','FRAMER_PROBE_HELPER_SHA256'];
            const env=Object.fromEntries(inherited.filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
            Object.assign(env,{FRAMER_PROBE_PROTECTED_NODE:'1',FRAMER_PROBE_BOUNDED_HRTIME:String(monotonic),
                FRAMER_MANAGED_INVENTORY_INPUT:input,FRAMER_MANAGED_INVENTORY_SHA256:compiledSha256});
            const {stdout}=await exec(process.execPath,[probe,codex,run,'--guarded','managed-inventory'],{
                env,signal,timeout:allowance,maxBuffer:8192,windowsHide:true});
            const proof=JSON.parse(stdout);
            const result=proof.protectedTests;
            guard(()=>{
                signal?.throwIfAborted();
                assert.ok(Date.now()<deadline && process.hrtime.bigint()<monotonic,'Late protected test result.');
                assert.ok(proof.jobMembership && proof.identityVerified && proof.memoryDenied &&
                    proof.childCreationDenied && proof.bothTerminated && proof.releasedAfterMembership);
                assert.equal(result.candidateSha256,compiledSha256);
                assert.equal(result.testSha256,testSha256);
                assert.equal(db.prepare(`UPDATE pilot_candidate_checks SET result = ? WHERE
                    attempt = ? AND revision = ? AND compiled_sha = ? AND result IS NULL`)
                    .run(JSON.stringify(proof),attempt,revision,compiledSha256).changes,1);
            });
            const feedback=result.failed===0 ? 'Protected regression passed.' : 'Protected regression failed: '+result.diagnostics.join(', ');
            const record={phase,revision,compiledSha256,proof};
            checks.push(record);
            console.log(JSON.stringify({phase,revision,passed:result.passed,failed:result.failed,feedback}));
            return {revision,passed:result.failed===0,feedback};
        }
        const baseline=await check(base,'baseline');
        assert.equal(baseline.passed,false);
        assert.equal(checks[0].proof.protectedTests.passed,2);
        assert.equal(checks[0].proof.protectedTests.failed,1);
        assert.deepEqual(checks[0].proof.protectedTests.diagnostics,['duplicate-hints-accepted']);
        const resumePath=process.env.FRAMER_MANAGED_RESUME_CANDIDATE;
        if (resumePath) {
            assert.ok(path.isAbsolute(resumePath) && fs.statSync(resumePath).size<=64*1024);
            assert.equal(base.sha256,retainedProposal.base);
            const saved=inspectSources(JSON.parse(fs.readFileSync(resumePath,'utf8')),retainedProposal.candidate).verified;
            assert.equal(saved.files.length,1);
            assert.equal(saved.files[0].path,target);
            const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
                .decode(Buffer.from(saved.files[0].contentBase64,'base64'));
            assert.equal(workspace.apply({path:target,expectedSha256:base.files[0].sha256,content}).revision,
                retainedProposal.candidate);
            console.log(JSON.stringify({phase:'resumed-model-proposal',revision:saved.sha256}));
        }
        const provider=new OllamaProvider({port:Number(process.env.FRAMER_OLLAMA_PORT),cloudDisabledAttested:true});
        assert.ok((await provider.discover()).some(model=>model.model===modelId && model.digest===modelDigest));
        const candidate=await load('coding-loop').runCodingLoop({workspace,baseline:resumePath?undefined:baseline,
            reviewStagedCandidate:!!resumePath,model:{id:modelId,provider:{generate:async input=>{
            const response=await provider.generate(input);
            assert.equal(response.capability.digest,modelDigest);
            usage.push({usage:response.usage,elapsedMs:response.elapsedMs});
            return response;
        }}},authority:{runId,owner:lease.owner,fence:lease.fence,budget,assertAuthorized:()=>guard(()=>{})},
        protectedTest:(snapshot,signal)=>check(snapshot,'candidate',signal),
        independentVerify:(snapshot,signal)=>check(snapshot,'independent',signal),
        onStep:event=>{steps.push(event);console.log(JSON.stringify(event));},
        checkAfterEdit:true,maxSteps:9,timeoutMs:120_000});
        assert.equal(candidate.status,'verified-candidate');
        const replacement=workspace.snapshot();
        assert.equal(candidate.revision,replacement.sha256);
        guard(()=>{});
        const integrated=load('manifest-integration').integrateSources({schemaVersion:1,base,replacement,
            replacements:workspace.changes()},base.sha256,candidate.revision);
        const integratedSource=captureSources(integrated.workspace,[target]);
        assert.equal(integratedSource.sha256,candidate.revision);
        assert.ok((await check(integratedSource,'integrated')).passed);
        assert.equal(captureSources(worktree,[target]).sha256,base.sha256);
        const artifact={schemaVersion:1,mode:'managed-local-verified',runId,project,taskId,checkpointRevision,
            sourceSha256:base.sha256,candidateSha256:candidate.revision,testSha256,profileSha256,
            packetSha256:packet.sha256,proposalSha256,modelId,modelDigest,
            proposalOrigin:resumePath?{kind:'retained-local-ollama-proposal',...retainedProposal}:{kind:'current-local-ollama-proposal'},
            checks,usage,steps,integratedSource};
        const bytes=canonicalJson(artifact);
        const artifactSha256=sha(bytes);
        fs.writeFileSync(path.join(run,'managed-evidence.json'),bytes,{flag:'wx',mode:0o600});
        guard(()=>{});
        const publication={runId,outcome:'completed',checkpointRevision,artifactSha256,
            sourceSha256:base.sha256,candidateSha256:candidate.revision,testSha256};
        const receipt=await ledger.publishManagedRunEvidence(project,taskId,publication);
        assert.deepEqual(await ledger.publishManagedRunEvidence(project,taskId,publication),receipt);
        const read=await ledger.readManagedRunEvidence(project,taskId,runId);
        assert.deepEqual(read,receipt);
        const fresh=await ledger.fetchChatLedgerContext(project);
        const next=fresh.tasks.items.find(entry=>entry.id===nextTask);
        const previous=fresh.tasks.items.find(entry=>entry.id===taskId);
        assert.ok(next && previous);
        const nextPacket=freezePacket({implementationPacket:{
            authoritativeTask:task(next.title,['Use verified project evidence for continuity']),
            persistentProjectState:{chatLedger:fresh,managedRunEvidence:{taskId,taskTitle:previous.title,...read}},
            repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{},
        }},candidate.revision);
        fs.writeFileSync(path.join(run,'next-packet.json'),canonicalJson(nextPacket),{flag:'wx',mode:0o600});
        console.log(JSON.stringify({status:'complete',run,runId,artifactSha256,candidateSha256:candidate.revision,
            testSha256,integratedWorkspace:integrated.workspace,nextPacketSha256:nextPacket.sha256,originalUnchanged:true}));
    } finally { db.close(); }
}

main().catch(error=>{console.error(error.message);process.exitCode=1;});
