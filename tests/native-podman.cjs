const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createHash,randomBytes,randomUUID}=require('node:crypto');
const Database=require('better-sqlite3');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const load=name=>require(path.join(build,'v2/runtime',name+'.js'));
const {prepareNativePodmanDevelopment,runNativePodmanDevelopment,verifyNativePodmanDevelopment}=load('native-podman');
const {createSourceManifest,captureSources}=load('source-manifest');
const {createCodingWorkspace}=load('coding-workspace');
const {freezePacket}=load('packet-seal');
const {approvePlan}=load('plan-approval');
const {ExecutionAuthorizationStore}=load('execution-authorization');
const {integrateSources}=load('manifest-integration');
const sourcePath='src/metric.cjs',candidateSpec='tests/acceptance.json',independentSpec='tests/independent.json';
const model='fixture:latest',modelDigest='a'.repeat(64);
const entry=(path,text)=>{const bytes=Buffer.from(text);return {path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),contentBase64:bytes.toString('base64')};};
function fixture(t){
    const parent=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-native-podman-'));
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
    const root=path.join(parent,'repo');fs.mkdirSync(root);
    const files=[entry(sourcePath,'module.exports = x => x * 2;\n'),
        entry(candidateSpec,JSON.stringify({schemaVersion:1,cases:[{args:[2],expected:6}]})),
        entry(independentSpec,JSON.stringify({schemaVersion:1,cases:[{args:[7],expected:21}]}))];
    for(const file of files){const full=path.join(root,file.path);fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,Buffer.from(file.contentBase64,'base64'));}
    const paths=files.map(file=>file.path),base=captureSources(root,paths);
    const packet=freezePacket({implementationPacket:{authoritativeTask:{rawTask:'Change the multiplier from two to three.',
        specificationCompleteness:'ARCHITECT_SPECIFIED',unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Multiply input by three.']}},persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const request={model,modelDigest,sourcePath,candidateSpec,independentSpec};
    const prepared=prepareNativePodmanDevelopment(base,packet,request);
    const {bundle,review}=prepared;
    const approvalKey=randomBytes(32).toString('hex'),authorizationKey=randomBytes(32).toString('hex');
    const binding={expectedRevision:base.sha256,expectedSha256:bundle.packet.sha256,expectedProposalSha256:review.proposalSha256,mode:'native-podman',approvalKey};
    const approval=approvePlan(bundle,{...binding,allowNativePodman:true});
    const db=new Database(':memory:');t.after(()=>db.close());
    const options={db,base,bundle,expectedPacketSha256:bundle.packet.sha256,expectedProposalSha256:review.proposalSha256,approval,approvalKey,authorizationKey,
        provider:{generate:async()=>{throw Error('Unexpected model dispatch');}}};
    return {root,paths,base,packet,request,prepared,binding,approval,options,db};
}

test('native profile is separately sealed, hides both oracles and rejects unapproved execution before dispatch',async t=>{
    const f=fixture(t),{bundle,profile}=f.prepared;
    assert.equal(profile.modelDigest,modelDigest);
    assert.throws(()=>approvePlan(bundle,f.binding),/Only fixture and assisted/);
    const scope={ownerId:'local-owner',projectId:null,runId:randomUUID(),sourceRevision:f.base.sha256,packetSha256:bundle.packet.sha256,
        proposalSha256:f.prepared.review.proposalSha256,mode:'native-podman',operations:['native.podman']};
    const issuance={bundle,approval:f.approval,approvalKey:f.options.approvalKey,expiresAt:Date.now()+60000};
    assert.throws(()=>new ExecutionAuthorizationStore(f.db,f.options.authorizationKey).issue(scope,issuance),/mode is unavailable/);
    assert.throws(()=>new ExecutionAuthorizationStore(f.db,f.options.authorizationKey,Date.now,undefined,'0'.repeat(64)).issue(scope,issuance),/mode is unavailable/);
    assert.throws(()=>prepareNativePodmanDevelopment(f.base,f.packet,{...f.request,independentSpec:candidateSpec}),/distinct/);
    const workspace=createCodingWorkspace({base:f.base,baseSha256:f.base.sha256,packet:bundle.packet,packetSha256:bundle.packet.sha256,
        approvedPaths:[sourcePath],hiddenPaths:[candidateSpec,independentSpec]});
    assert.deepEqual(workspace.list().map(file=>file.path),[sourcePath]);
    assert.throws(()=>workspace.read(candidateSpec),/outside/);
    assert.throws(()=>workspace.readPage(independentSpec,0),/outside/);
    assert.deepEqual(workspace.search('expected'),[]);
    assert.throws(()=>createCodingWorkspace({base:f.base,baseSha256:f.base.sha256,packet:bundle.packet,packetSha256:bundle.packet.sha256,
        approvedPaths:[sourcePath],hiddenPaths:[sourcePath]}),/read-only/);
    await assert.rejects(runNativePodmanDevelopment({...f.options,approval:{}}),/approval/i);
    await assert.rejects(runNativePodmanDevelopment({...f.options,expectedPacketSha256:'0'.repeat(64)}),/mismatch/);
    await assert.rejects(runNativePodmanDevelopment({...f.options,signal:AbortSignal.abort()}),/abort/i);
    assert.equal(f.db.prepare('SELECT count(*) AS total FROM runtime_execution_admission_v1').get().total,0);
    assert.equal(captureSources(f.root,f.paths).sha256,f.base.sha256);
});

test('live integration reserves each real invocation, corrects an edit and verifies against a separate oracle', {skip:process.env.FRAMER_TEST_PODMAN!=='1'},async t=>{
    const f=fixture(t);
    const actions=[{op:'list'},{op:'read',path:sourcePath,startLine:1},{op:'replace',path:sourcePath,before:'x * 2',after:'x * 4'},
        {op:'replace',path:sourcePath,before:'x * 4',after:'x * 3'}];
    let calls=0;
    const provider={generate:async input=>{
        assert.equal(input.expectedModelDigest,modelDigest);
        const observations=JSON.parse(input.prompt.slice(input.prompt.lastIndexOf('\n')+1)).observations;
        assert.ok(!JSON.stringify(observations).includes(independentSpec),'Independent oracle path must not be shown to the model');
        assert.ok(!JSON.stringify(observations).includes(candidateSpec),'Candidate oracle path must not be shown to the model');
        if(calls===3) assert.match(input.prompt,/Host acceptance case 1 failed/);
        const action=actions[calls++];assert.ok(action);
        return {capability:{provider:'ollama',model,digest:modelDigest,dataBoundary:'local'},outcome:'complete',output:JSON.stringify(action),usage:{inputTokens:80,outputTokens:40}};
    }};
    const result=await runNativePodmanDevelopment({...f.options,provider});
    assert.equal(result.status,'verified-candidate');assert.equal(calls,4);
    assert.deepEqual(result.checks.map(c=>[c.phase,c.passed]),[['baseline',false],['candidate',false],['candidate',true],['independent',true]]);
    assert.equal(result.checks.at(-1).revision,result.revision);
    const receipts=f.db.prepare("SELECT request_id,maximum FROM runtime_budget_receipt_v1 WHERE run_id=? AND request_id LIKE 'podman-%'").all(result.runId);
    assert.equal(receipts.length,4);
    for(const r of receipts){const m=JSON.parse(r.maximum);assert.equal(m.toolCalls,1);assert.equal(m.outputBytes,8192);}
    const restored=integrateSources({schemaVersion:1,base:f.base,replacement:result.replacement,replacements:result.changes},f.base.sha256,result.replacement.sha256);
    t.after(()=>fs.rmSync(restored.workspace,{recursive:true,force:true}));
    assert.equal(captureSources(restored.workspace,f.paths).sha256,result.revision);
    assert.equal(captureSources(f.root,f.paths).sha256,f.base.sha256);
    assert.equal(f.db.prepare('SELECT owner FROM runtime_lease_v1 WHERE run_id=?').get(result.runId).owner,null);
});

test('native execution denies a project-linked packet containing only a ChatLedger checkpoint',t=>{
    const f=fixture(t);
    const checkpoint={source:'chatledger',projectId:'11111111-1111-4111-8111-111111111111',graphRevision:'1'.repeat(64)};
    const packet=freezePacket({implementationPacket:{...f.packet.implementationPacket,
        persistentProjectState:{chatLedgerCheckpoint:checkpoint}}},f.base.sha256);
    const {bundle,review}=prepareNativePodmanDevelopment(f.base,packet,f.request);
    assert.throws(()=>verifyNativePodmanDevelopment(f.base,bundle,bundle.packet.sha256,review.proposalSha256),
        /Project-linked native Podman execution is not enabled/);
});
