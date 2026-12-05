const assert=require('node:assert/strict');
const {createHash,createHmac}=require('node:crypto');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const test=require('node:test');
const Database=require('better-sqlite3');
const root=path.join(process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist'),'v2/runtime');
const load=name=>require(path.join(root,name+'.js'));
const {WorkflowStore,verifyWorkflowTaskApproval,workflowTaskApprovalKey}=load('workflow-store');
const {runNextWorkflowTask}=load('workflow-orchestrator');
const {canonicalJson,freezePacket}=load('packet-seal');
const {approvePlan,reviewPlan}=load('plan-approval');
const {createSourceManifest}=load('source-manifest');
const sourceRevision='a'.repeat(64), acceptanceKey='9'.repeat(64);
const resultBytes=Buffer.from('export const result = true;');
const resultSource=createSourceManifest([{path:'src/a.ts',bytes:resultBytes.length,sha256:createHash('sha256').update(resultBytes).digest('hex'),
    contentBase64:resultBytes.toString('base64')}]);
const resultRevision=resultSource.sha256;
const caps={wallMs:100,toolCalls:3,modelCalls:1,modelTokens:20,retries:0,outputBytes:200};
const headroom={wallMs:25,toolCalls:1,modelCalls:0,modelTokens:0,retries:0,outputBytes:40};
const maximum={wallMs:25,toolCalls:2,modelCalls:1,modelTokens:20,retries:0,outputBytes:100};
const approval=value=>({sha256:value.repeat(64),profileSha256:'d'.repeat(64),protectedInputsSha256:'e'.repeat(64)});
function fixture(t,initial=1000) {
    const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-dag-test-'));
    const db=new Database(path.join(temp,'workflow.sqlite'));
    const connection=new Database(db.name);
    let now=initial;
    t.after(()=>{connection.close();db.close();fs.rmSync(temp,{recursive:true});});
    const packet=freezePacket({implementationPacket:{authoritativeTask:{rawTask:'Sequence two edits',
        specificationCompleteness:'ARCHITECT_SPECIFIED',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Verify dependent changes']}},
        persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},sourceRevision);
    const bundle={schemaVersion:1,packet,proposal:{schemaVersion:1,tasks:[
        {id:'first',summary:'Apply first change',dependsOn:[],acceptanceCriteria:[]},
        {id:'second',summary:'Apply dependent change',dependsOn:['first'],acceptanceCriteria:[0]},
    ]}};
    const proposalSha256=reviewPlan(bundle,{expectedRevision:sourceRevision,expectedSha256:packet.sha256}).proposalSha256;
    const store=new WorkflowStore(db,()=>now), reopened=new WorkflowStore(connection,()=>now);
    const input={id:'work',bundle,sourceRevision,packetSha256:packet.sha256,proposalSha256,
        scopes:{first:['src/a.ts'],second:['src/a.ts']},reviewedPaths:['src/a.ts']};
    store.create(input);
    const claim=(ledger,token,check=()=>{})=>ledger.claim('work','worker',200,caps,headroom,scope=>{check(scope);return approval(token);});
    return {store,reopened,claim,expire(){now+=201;},db,input};
}
function verified(attempt,overrides={}) {
    const body={schemaVersion:1,runId:attempt.id,baseRevision:attempt.inputRevision,candidateRevision:resultRevision,
        profileSha256:'d'.repeat(64),protectedInputsSha256:'e'.repeat(64),changedPaths:['src/a.ts'],
        checks:['compile','candidate-test','independent-test'],...overrides};
    const signature=createHmac('sha256',Buffer.from(acceptanceKey,'hex')).update('framer:project-verification:v1\n')
        .update(canonicalJson(body)).digest('hex');
    return {kind:'verified',receipt:{body,signature}};
}
test('serial claim, verification reserve and verified predecessor revision survive re-opening',t=>{
    const f=fixture(t), first=f.claim(f.store,'1');
    assert.equal(first.task,'first');
    assert.equal(f.claim(f.reopened,'2'),undefined);
    assert.equal(f.store.reserve(first.id,'worker',first.fence,'candidate','candidate-1',maximum).status,'reserved');
    const extra={...maximum,toolCalls:1,modelCalls:0,modelTokens:0,outputBytes:20};
    assert.deepEqual(f.reopened.reserve(first.id,'worker',first.fence,'candidate','over',extra),{status:'denied',reason:'toolCalls'});
    assert.equal(f.reopened.reserve(first.id,'worker',first.fence,'verification','oracle',extra).status,'reserved');
    const outcome=verified(first);
    assert.throws(()=>f.reopened.finish(first.id,'worker',first.fence,verified(first,{changedPaths:['src/other.ts']}),
        acceptanceKey,()=>true),/approved scope/);
    assert.throws(()=>f.reopened.finish(first.id,'worker',first.fence,verified(first,{profileSha256:'f'.repeat(64)}),
        acceptanceKey,()=>true),/approved scope/);
    assert.throws(()=>f.reopened.finish(first.id,'worker',first.fence,outcome,acceptanceKey,()=>true),/durable candidate bytes/);
    f.store.saveVerifiedCheckpoint(first.id,'worker',first.fence,outcome.receipt,resultSource,acceptanceKey);
    assert.throws(()=>f.reopened.finish(first.id,'worker',first.fence,verified(first,{candidateRevision:'b'.repeat(64)}),
        acceptanceKey,()=>true),/differs from the sealed checkpoint/);
    assert.equal(f.reopened.finish(first.id,'worker',first.fence,outcome,acceptanceKey,()=>true),'applied');
    assert.equal(f.store.finish(first.id,'worker',first.fence,outcome,acceptanceKey,()=>false),'replayed');
    const second=f.claim(f.reopened,'2',scope=>assert.equal(scope.inputRevision,resultRevision));
    assert.equal(second.task,'second');
    assert.throws(()=>f.store.finish(first.id,'worker',first.fence,{kind:'failed'},acceptanceKey,()=>true),/replay conflicts/);
});

test('retry takes fresh approval, expiry retains capacity until cleanup, and failure blocks dependents',t=>{
    const f=fixture(t), first=f.claim(f.store,'1');
    assert.equal(f.store.finish(first.id,'worker',first.fence,{kind:'recoverable-infrastructure'},acceptanceKey,()=>true),'applied');
    assert.throws(()=>f.claim(f.store,'1'),/UNIQUE/);
    const retry=f.claim(f.reopened,'2',scope=>assert.equal(scope.priorAttempt,first.id));
    f.expire();
    assert.equal(f.claim(f.store,'3'),undefined);
    assert.throws(()=>f.store.finish(retry.id,'worker',retry.fence,verified(retry),acceptanceKey,()=>true),/lease is stale/);
    assert.throws(()=>f.reopened.recoverExpired(retry.id,()=>false),/cleanup is unconfirmed/);
    assert.equal(f.reopened.recoverExpired(retry.id,()=>true),'applied');
    assert.equal(f.claim(f.store,'3'),undefined);
    assert.equal(f.db.prepare("SELECT status FROM workflow_tasks_v1 WHERE id='second'").get().status,'blocked');
});

test('durable cancellation rejects a late verified outcome and survives exact replay',t=>{
    const f=fixture(t), first=f.claim(f.store,'1');
    f.reopened.requestCancellation('work');
    assert.equal(f.store.cancellationRequested('work'),true);
    assert.throws(()=>f.store.finish(first.id,'worker',first.fence,verified(first),acceptanceKey,()=>true),/cancellation is pending/);
    assert.equal(f.reopened.finish(first.id,'worker',first.fence,{kind:'cancelled'},acceptanceKey,()=>true),'applied');
    assert.equal(f.store.finish(first.id,'worker',first.fence,{kind:'cancelled'},acceptanceKey,()=>true),'replayed');
    assert.equal(f.claim(f.reopened,'2'),undefined);
    assert.throws(()=>f.store.create({...f.input,id:'bad',reviewedPaths:['Src/a.ts','src/b.ts']}),/parent alias/);
});

test('serial dispatcher holds one active execution while a verified worker finishes',async t=>{
    const f=fixture(t,Date.now());
    let release;
    const work=new Promise(resolve=>{release=resolve;});
    const options={store:f.store,workflow:'work',owner:'worker',leaseMs:5000,budget:{...caps,wallMs:4000},
        verificationHeadroom:headroom,verifyFreshApproval:()=>approval('1'),acceptanceKey,
        signal:new AbortController().signal,async worker({claim,invoke}) {
            await invoke('candidate','work',{...maximum,wallMs:2000},async()=>{
                await assert.rejects(invoke('verification','overlap',maximum,async()=>({value:null,cleanupConfirmed:true})),
                    /still owns the local slot/);
                await work;
                return {value:null,cleanupConfirmed:true};
            });
            return {outcome:verified(claim),source:resultSource,confirmCleanup:()=>true};
        }};
    const running=runNextWorkflowTask(options);
    assert.deepEqual(await runNextWorkflowTask({...options,store:f.reopened,verifyFreshApproval:()=>approval('2')}),{status:'idle'});
    release();
    const result=await running;
    assert.equal(result.status,'finished');
    assert.equal(f.claim(f.reopened,'2').inputRevision,resultRevision);
});

test('a worker rejection releases the slot only after cleanup proof',async t=>{
    for(const confirmed of [true,false]) {
        const f=fixture(t,Date.now());
        const result=await runNextWorkflowTask({store:f.store,workflow:'work',owner:'worker',leaseMs:5000,
            budget:{...caps,wallMs:4000},verificationHeadroom:headroom,verifyFreshApproval:()=>approval('1'),acceptanceKey,
            signal:new AbortController().signal,confirmWorkerCleanup:()=>confirmed,
            worker:async()=>{throw new Error('fixture worker exited');}});
        assert.equal(result.status,confirmed?'finished':'cleanup-required');
        const row=f.db.prepare('SELECT result FROM workflow_attempts_v1 WHERE id=?').get(result.claim.id);
        assert.equal(row.result,confirmed?'{"kind":"failed"}':null);
    }
});

test('signed task approval cannot be reused for a different verified input or scope',t=>{
    const f=fixture(t);
    const claim=f.store.claim('work','worker',200,caps,headroom,scope=>{
        const {profileSha256,protectedInputsSha256}=approval('1');
        const options={bundle:f.input.bundle,sourceRevision,profileSha256,protectedInputsSha256,ownerKey:'7'.repeat(64)};
        const signed=approvePlan(options.bundle,{expectedRevision:sourceRevision,expectedSha256:scope.packetSha256,
            expectedProposalSha256:scope.proposalSha256,mode:'native-podman',allowNativePodman:true,
            approvalKey:workflowTaskApprovalKey(scope,profileSha256,protectedInputsSha256,options.ownerKey)});
        assert.throws(()=>verifyWorkflowTaskApproval({...scope,inputRevision:resultRevision},{...options,approval:signed}),/does not match/);
        assert.throws(()=>verifyWorkflowTaskApproval({...scope,writePaths:['src/other.ts']},{...options,approval:signed}),/does not match/);
        return verifyWorkflowTaskApproval(scope,{...options,approval:signed});
    });
    assert.equal(claim.task,'first');
});

test('an enclosing transaction cannot start a worker or admit an operation',async t=>{
    const f=fixture(t,Date.now());
    let dispatch,started=false;
    f.db.transaction(()=>{
        dispatch=runNextWorkflowTask({store:f.store,workflow:'work',owner:'worker',leaseMs:5000,budget:caps,
            verificationHeadroom:headroom,verifyFreshApproval:()=>approval('1'),acceptanceKey,
            signal:new AbortController().signal,worker:async()=>{started=true;throw new Error('unexpected worker');}});
    })();
    await assert.rejects(dispatch,/enclosing SQLite transaction/);
    assert.equal(started,false);
    const claim=f.claim(f.reopened,'1');
    assert.throws(()=>f.db.transaction(()=>f.store.reserve(claim.id,'worker',claim.fence,'candidate','nested',maximum))(),
        /enclosing SQLite transaction/);
    assert.equal(f.reopened.reserve(claim.id,'worker',claim.fence,'candidate','nested',maximum).status,'reserved');
});

test('an interrupted independently verified checkpoint resumes only after approval and cleanup',t=>{
    const f=fixture(t), first=f.claim(f.store,'1');
    const bytes=Buffer.from('export const candidate = true;');
    const source=createSourceManifest([{path:'src/a.ts',bytes:bytes.length,
        sha256:createHash('sha256').update(bytes).digest('hex'),contentBase64:bytes.toString('base64')}]);
    const {receipt}=verified(first,{candidateRevision:source.sha256});
    f.store.saveVerifiedCheckpoint(first.id,first.owner,first.fence,receipt,source,acceptanceKey);
    assert.equal(f.reopened.readVerifiedSource('work',source.sha256),undefined);
    f.expire();
    assert.throws(()=>f.reopened.recoverExpired(first.id,()=>true,{acceptanceKey,authorize:()=>false}),/explicit authority/);
    assert.throws(()=>f.reopened.recoverExpired(first.id,()=>false,{acceptanceKey,authorize:()=>true}),/cleanup is unconfirmed/);
    assert.equal(f.reopened.recoverExpired(first.id,()=>true,{acceptanceKey,authorize:scope=>{
        assert.equal(scope.attempt,first.id);
        assert.equal(scope.inputRevision,sourceRevision);
        assert.match(scope.receiptSha256,/^[a-f0-9]{64}$/);
        return true;
    }}),'applied');
    assert.equal(f.reopened.readVerifiedSource('work',source.sha256).sha256,source.sha256);
    assert.equal(f.db.prepare('SELECT kind FROM runtime_fixture_event_v1 WHERE run_id=? ORDER BY sequence DESC LIMIT 1')
        .get(first.id).kind,'completed');
    const next=f.claim(f.store,'2',scope=>assert.equal(scope.inputRevision,source.sha256));
    assert.equal(next.task,'second');
});
