const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const Database = require('better-sqlite3');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const runtime = path.join(build,'v2/runtime');
const { AssistedPersistence } = require(path.join(runtime,'assisted-persistence.js'));
const { AssistedArtifactStore } = require(path.join(runtime,'assisted-artifacts.js'));
const { ExecutionAuthorizationStore } = require(path.join(runtime,'execution-authorization.js'));
const { RunLeaseStore } = require(path.join(runtime,'run-lease.js'));
const { canonicalJson, freezePacket } = require(path.join(runtime,'packet-seal.js'));
const { approvePlan, reviewPlan } = require(path.join(runtime,'plan-approval.js'));
const bytes = value => Buffer.from(canonicalJson(value));
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha(bytes(value));
const stages = ['checkpoint','observation','evidence'];

async function request(origin, token, route, body) {
    const response = await fetch(origin+route,{method:body===undefined?'GET':'POST',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:body===undefined||body===null?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200,route);
    return response.json();
}

async function interruptedPublication(filename, artifactRoot, stage) {
    const wire = JSON.parse(fs.readFileSync(0,'utf8'));
    const db = new Database(filename);
    const now = () => wire.now;
    const journal = new AssistedPersistence(db, wire.key, now);
    const lease = new RunLeaseStore(db, now).acquire(wire.scope.runId,'write-'+stage,'write-'+stage,100).lease;
    const current = journal.recover(wire.scope,wire.scope.sourceRevision,lease);
    assert.equal(current.pendingPublication,stage);
    const body = JSON.parse(new AssistedArtifactStore(artifactRoot).read(current.publicationPayloads[stage]));
    const response = await request(wire.origin,wire.token,wire.routes[stage],stage==='checkpoint'?null:body);
    if (stage==='checkpoint') assert.equal(response.revision,body.revision);
    fs.writeSync(process.stdout.fd,JSON.stringify(response)+'\n');
    process.kill(process.pid,'SIGKILL');
    throw new Error('Writer survived fixture termination.');
}

if (process.argv[2]==='--remote-write') {
    interruptedPublication(...process.argv.slice(3)).catch(error=>{console.error(error.message);process.exitCode=1;});
} else test('assisted publication reconciles remote commits lost before local receipt and restores operational backup', {
    skip: !process.env.FRAMER_TEST_CHATLEDGER && 'Requires explicitly selected disposable ChatLedger fixture',
    timeout: 90000,
}, async t => {
    const temp=fs.realpathSync(os.tmpdir());
    const root=fs.mkdtempSync(path.join(temp,'framer-publish-recovery-'));
    const repo=path.join(root,'source');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo,'catalog.json'),'{"archive":"Old"}');
    fs.writeFileSync(path.join(repo,'acceptance.json'),'{"schemaVersion":1,"checks":[{"path":"catalog.json","key":"archive","equals":"New"}]}');
    fs.mkdirSync(path.join(root,'artifacts'),{mode:0o700});
    const artifactRoot=fs.realpathSync.native(path.join(root,'artifacts'));
    const token=randomBytes(32).toString('base64url');
    const key=randomBytes(32).toString('hex');
    const child=spawn(process.execPath,[path.resolve(__dirname,'../scripts/start-local-assisted.cjs'),
        '--chatledger',process.env.FRAMER_TEST_CHATLEDGER,'--repo',repo,'--source','catalog.json','--source','acceptance.json',
        '--allow-edit','catalog.json','--acceptance-json','acceptance.json'],{
        cwd:repo,env:{...process.env,CHATLEDGER_LOCAL_TOKEN:token,FRAMER_PLAN_CONTROL_TOKEN:randomBytes(32).toString('base64url')},
        stdio:['ignore','pipe','inherit','ipc'],windowsHide:true});
    const exited=once(child,'exit');
    t.after(async()=>{
        child.stdout.resume();
        if(child.connected)child.send('stop-assisted-fixture');
        let timer;
        try {
            const [code]=await Promise.race([exited,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Fixture shutdown timed out')),15000);})]);
            assert.equal(code,0);
        } finally {clearTimeout(timer);}
        assert.equal(path.dirname(fs.realpathSync(root)),temp);
        fs.rmSync(root,{recursive:true});
    });
    const lines=readline.createInterface({input:child.stdout});
    let ready;
    for await(const line of lines) if(line.startsWith('{"mode":')) {ready=JSON.parse(line);break;}
    assert.equal(ready?.mode,'disposable-assisted');
    const origin=new URL(ready.graph).origin;
    assert.match(origin,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
    const base='/framer/v1/projects/'+ready.projectId;
    const routes={checkpoint:base+'/checkpoints',observation:base+'/repositories/'+ready.repositoryId+'/observations',
        evidence:base+'/tasks/'+ready.taskId+'/run-evidence'};
    const current=await request(origin,token,base+'/graph');
    const revision='c'.repeat(64);
    const snapshot=await request(origin,token,base+'/context');
    const packet=freezePacket({implementationPacket:{
        authoritativeTask:{rawTask:'Exercise assisted publication recovery',specificationCompleteness:'TASK_ONLY',
            unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals','authoritativeAcceptanceCriteria'],
            authoritativeAcceptanceCriteria:{status:'EMPTY_FOUND',items:[]}},
        persistentProjectState:{chatLedger:snapshot},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{},
    }},revision);
    const bundle={schemaVersion:1,packet,proposal:{schemaVersion:1,tasks:[{id:'verify',summary:'Verify recovery',dependsOn:[],acceptanceCriteria:[]}]}};
    const trust={expectedRevision:revision,expectedSha256:packet.sha256};
    const review=reviewPlan(bundle,trust);
    const approvalKey=randomBytes(32).toString('hex');
    const approval=approvePlan(bundle,{...trust,expectedProposalSha256:review.proposalSha256,mode:'assisted',approvalKey,now:1000});
    const scope={ownerId:'disposable-owner',projectId:ready.projectId,runId:randomUUID(),sourceRevision:revision,
        packetSha256:packet.sha256,proposalSha256:review.proposalSha256,mode:'assisted',operations:['assisted.export','assisted.import']};
    const store=new AssistedArtifactStore(artifactRoot);
    const put=value=>{const raw=bytes(value);return store.put(raw,sha(raw)).sha256;};
    const artifact=put({mode:'assisted-user-reported',source:revision});
    const bodies={checkpoint:{revision:current.revision},
        observation:{schemaVersion:1,revision:'d'.repeat(64),capturedAt:new Date().toISOString(),root:'repository',partial:false,
            inspectedFiles:0,nodes:[{id:'repository',kind:'repository',label:'Assisted recovery fixture'}],edges:[]},
        evidence:{runId:scope.runId,mode:'assisted-user-reported',outcome:'completed',checkpointRevision:current.revision,artifactSha256:artifact}};
    const hashes=Object.fromEntries(stages.map(stage=>[stage,put(bodies[stage])]));
    const filename=path.join(root,'assisted.db');
    function open(file,now) {
        const db=new Database(file);
        const lease=new RunLeaseStore(db,()=>now).acquire(scope.runId,'owner-'+now,'owner-'+now,100).lease;
        return {db,lease,journal:new AssistedPersistence(db,key,()=>now)};
    }
    const initial=open(filename,1000);
    const permit=new ExecutionAuthorizationStore(initial.db,key,()=>1000).issue(scope,{bundle,approval,approvalKey,expiresAt:1300});
    const intent={replacementSha256:artifact,protectedSha256:put({acceptance:'protected synthetic bytes'})};
    initial.journal.admit(scope,revision,initial.lease,permit);
    initial.journal.beginImport(scope,revision,initial.lease,intent);
    initial.journal.recordImport(scope,revision,initial.lease,intent,{artifactSha256:artifact,evidenceSha256:artifact,provenance:'assisted-user-reported'});
    initial.journal.confirmPublication(scope,revision,initial.lease,{repositoryId:ready.repositoryId,taskId:ready.taskId},hashes);
    initial.db.close();
    const receiptHashes=[];
    for (const [i,stage] of stages.entries()) {
        const now=2000+i*500;
        const writer=spawn(process.execPath,[__filename,'--remote-write',filename,artifactRoot,stage],{
            env:Object.fromEntries(Object.entries(process.env).filter(([k])=>k!=='NODE_TEST_CONTEXT')),stdio:['pipe','pipe','pipe'],windowsHide:true});
        const closed=once(writer,'close');
        let output='';
        let errors='';
        writer.stdout.on('data',chunk=>{output+=chunk;});
        writer.stderr.on('data',chunk=>{errors+=chunk;});
        writer.stdin.end(JSON.stringify({scope,origin,token,routes,key,now}));
        const [code,signal]=await closed;
        assert.equal(errors,'');
        assert.ok(code===1||signal==='SIGKILL');
        const committed=JSON.parse(output);
        const recovered=open(filename,now+200);
        assert.equal(recovered.journal.recover(scope,revision,recovered.lease).pendingPublication,stage);
        // Checkpoint captures current state, so recover only by its intended revision.
        // Observation and evidence have stable identities and support idempotent retries.
        if (stage==='checkpoint') {
            const changed=await fetch(origin+'/api/tasks',{method:'POST',headers:{Authorization:'Bearer '+token,
                'Content-Type':'application/json'},body:JSON.stringify({title:'Change canonical graph after checkpoint',projectId:ready.projectId}),
                redirect:'error',signal:AbortSignal.timeout(5000)});
            assert.equal(changed.status,201);
            assert.notEqual((await request(origin,token,base+'/graph')).revision,bodies.checkpoint.revision);
            const intended=routes.checkpoint+'/'+bodies.checkpoint.revision;
            assert.equal((await request(origin,token,intended)).revision,bodies.checkpoint.revision);
        }
        const receipt=stage==='checkpoint'?(await request(origin,token,routes.checkpoint)).checkpoints.find(c=>c.revision===bodies.checkpoint.revision):
            await request(origin,token,routes[stage],JSON.parse(store.read(hashes[stage])));
        assert.deepEqual(receipt,committed);
        const receiptHash=put(receipt);
        recovered.journal.recordPublication(scope,revision,recovered.lease,stage,hashes[stage],receiptHash);
        receiptHashes.push(receiptHash);
        recovered.db.close();
    }
    assert.equal((await request(origin,token,routes.checkpoint)).checkpoints.length,1);
    assert.equal((await request(origin,token,routes.observation)).observations.length,1);
    assert.equal((await request(origin,token,routes.evidence)).evidence.length,1);
    const backup=path.join(root,'backup.db');
    const journalDb=new Database(filename);
    try {await journalDb.backup(backup);} finally {journalDb.close();}
    const backupArtifacts=path.join(root,'backup-artifacts');
    fs.mkdirSync(backupArtifacts,{mode:0o700});
    const backupStore=new AssistedArtifactStore(fs.realpathSync.native(backupArtifacts));
    for(const hash of new Set([artifact,intent.protectedSha256,...Object.values(hashes),...receiptHashes])) backupStore.put(store.read(hash),hash);
    const restored=open(backup,5000);
    const state=restored.journal.recover(scope,revision,restored.lease);
    assert.equal(state.pendingPublication,null);
    for (const [index,stage] of stages.entries()) {
        assert.equal(digest(JSON.parse(backupStore.read(state.publicationPayloads[stage]))),hashes[stage]);
        assert.equal(sha(backupStore.read(state.publicationReceipts[stage])),receiptHashes[index]);
    }
    for (const hash of [state.importIntent.replacementSha256,state.importIntent.protectedSha256,
        state.importReceipt.artifactSha256,state.importReceipt.evidenceSha256]) assert.equal(sha(backupStore.read(hash)),hash);
    restored.db.close();
    t.diagnostic('Recovered three remote commits after abrupt writer exits. Canonical graph changed after checkpoint capture. Journal and all referenced bytes reopened from an isolated backup.');
});
