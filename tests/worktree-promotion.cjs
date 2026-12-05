const assert=require('node:assert/strict');
const {createHash,createHmac}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const Database=require('better-sqlite3');
const runtime=path.join(process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist'),'v2/runtime');
const load=name=>require(path.join(runtime,name+'.js'));
const {createSourceManifest}=load('source-manifest');
const {canonicalJson,freezePacket}=load('packet-seal');
const {approvePlan,reviewPlan}=load('plan-approval');
const {verifyProjectAcceptance}=load('project-runner');
const {WorktreePromotion,promotionApprovalKey,renderPromotionReview}=load('worktree-promotion');
const {openWorktreeSnapshot}=load('worktree-snapshot');
const sha=value=>createHash('sha256').update(value).digest('hex');
const file='src/app.ts', created='src/added.ts';
function entry(path,text) {
    const bytes=Buffer.from(text);
    return {path,bytes:bytes.length,sha256:sha(bytes),contentBase64:bytes.toString('base64')};
}
function fixture(t,{addedFile=created,addOnly=false}={}) {
    const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-promotion-test-'));
    const db=new Database(path.join(temp,'promotion.sqlite'));
    t.after(()=>{db.close();fs.rmSync(temp,{recursive:true});});
    const original=entry(file,'export const value = 1;'), changed=entry(file,'export const value = 2;');
    const newFile=entry(addedFile,'export const extra = 3;'), oracle=entry('tests/spec.cjs','// protected');
    const base=createSourceManifest([original,oracle]), candidate=createSourceManifest([addOnly?original:changed,newFile,oracle]);
    const acceptanceKey='3'.repeat(64), ownerKey='4'.repeat(64);
    const acceptance={schemaVersion:1,runId:'run-1',baseRevision:base.sha256,candidateRevision:candidate.sha256,
        profileSha256:'5'.repeat(64),protectedInputsSha256:'6'.repeat(64),changedPaths:addOnly?[addedFile]:[addedFile,file].sort(),
        checks:['compile','candidate-test','independent-test']};
    const acceptanceSignature=createHmac('sha256',Buffer.from(acceptanceKey,'hex'))
        .update('framer:project-verification:v1\n').update(canonicalJson(acceptance)).digest('hex');
    const target={id:'isolated-worktree-1',repositoryId:'fixture',revision:'a'.repeat(40),isolated:true};
    const reviewedDiff=renderPromotionReview(base,candidate);
    const scope={runId:acceptance.runId,target,baseRevision:base.sha256,candidateRevision:candidate.sha256,
        candidateSha256:sha(canonicalJson(candidate)),acceptanceSha256:verifyProjectAcceptance(acceptance,acceptanceSignature,acceptanceKey),
        diffSha256:sha(reviewedDiff)};
    const packet=freezePacket({implementationPacket:{authoritativeTask:{
        rawTask:'Review a disposable edit',specificationCompleteness:'ARCHITECT_SPECIFIED',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Preserve protected inputs']},
    },persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const bundle={schemaVersion:1,packet,proposal:{schemaVersion:1,diagnosticClaim:'Synthetic plan',tasks:[
        {id:'apply',summary:'Review the edit',dependsOn:[],acceptanceCriteria:[0]},
    ]}};
    const trust={expectedRevision:base.sha256,expectedSha256:packet.sha256};
    const proposalSha256=reviewPlan(bundle,trust).proposalSha256;
    const approval=approvePlan(bundle,{...trust,expectedProposalSha256:proposalSha256,mode:'native-podman',
        allowNativePodman:true,approvalKey:promotionApprovalKey(scope,ownerKey)});
    const state=new Map(base.files.map(entry=>[entry.path,{identity:entry.path,contentBase64:entry.contentBase64,mode:0o640}]));
    const operations=new Map(), consumed=new Set();
    let count=0, crash=false;
    const adapter={inspect:()=>target,withExclusive:fn=>fn(),operation:id=>operations.get(id)??'not-started',
        consumeApproval(id){if(consumed.has(id))return false;consumed.add(id);return true;},
        read(name){return state.get(name)??{identity:'absent:'+name,contentBase64:null,mode:null};},
        compareAndSwap(id,name,before,after){
            if(canonicalJson(adapter.read(name))!==canonicalJson(before)) return 'conflict';
            const outcome={identity:'slot-'+(++count),contentBase64:after.contentBase64,mode:after.mode};
            state.set(name,outcome);
            operations.set(id,outcome);
            if(crash){crash=false;throw new Error('Interrupted after atomic replacement');}
            return outcome;
        }};
    const options={base,candidate,scope,reviewedDiff,acceptance,acceptanceSignature,acceptanceKey,ownerKey,bundle,approval,
        packetSha256:packet.sha256,proposalSha256};
    return {db,temp,adapter,options,state,original,changed,interrupt(){crash=true;}};
}

test('promotion binds signed inputs, recovers an interrupted write and rolls back preimages',t=>{
    const f=fixture(t);
    let journal=new WorktreePromotion(f.db,f.adapter);
    assert.throws(()=>journal.prepare({...f.options,reviewedDiff:Buffer.from('tampered')}),/do not match/);
    const id=journal.prepare(f.options);
    assert.throws(()=>journal.prepare(f.options),/already consumed/);
    f.interrupt();
    assert.throws(()=>journal.advance(id,'apply',()=>{}),/Interrupted/);
    journal=new WorktreePromotion(f.db,f.adapter);
    assert.equal(journal.advance(id,'apply',()=>{}),'finalized');
    assert.equal(f.adapter.read(file).contentBase64,f.changed.contentBase64);
    assert.equal(f.adapter.read(file).mode,0o640);
    assert.equal(journal.advance(id,'rollback',()=>{}),'rolled-back');
    assert.equal(f.adapter.read(file).contentBase64,f.original.contentBase64);
    assert.equal(f.adapter.read(created).contentBase64,null);
});

test('rollback leaves concurrent bytes intact and records conflict',t=>{
    const f=fixture(t), journal=new WorktreePromotion(f.db,f.adapter);
    const id=journal.prepare(f.options);
    assert.equal(journal.advance(id,'apply',()=>{}),'finalized');
    const ownerEdit={identity:'owner',contentBase64:Buffer.from('owner bytes').toString('base64'),mode:0o640};
    f.state.set(file,ownerEdit);
    assert.equal(journal.advance(id,'rollback',()=>{}),'conflicted');
    assert.deepEqual(f.adapter.read(file),ownerEdit);
});

test('isolated snapshot recovers a committed replacement and never writes the owner file',t=>{
    const f=fixture(t),{base,candidate,scope}=f.options;
    const owner=path.join(f.temp,'owner',file);
    fs.mkdirSync(path.dirname(owner),{recursive:true});
    fs.writeFileSync(owner,Buffer.from(f.original.contentBase64,'base64'));
    const privateDb=path.join(fs.realpathSync.native(f.temp),'snapshot.sqlite');
    const state=new Database(privateDb);
    t.after(()=>{if(state.open)state.close();});
    const slot=openWorktreeSnapshot(state,scope.target,base,base.sha256);
    const competing=new Database(privateDb);
    try {
        const other=openWorktreeSnapshot(competing,scope.target,base,base.sha256);
        slot.worktree.withExclusive(()=>assert.throws(()=>other.worktree.withExclusive(()=>{}),{code:'SQLITE_BUSY'}));
    } finally {competing.close();}
    const journal=new WorktreePromotion(f.db,slot.worktree);
    const id=journal.prepare(f.options);
    const crashed=spawnSync(process.execPath,['-e',`
        const fs=require('node:fs'),path=require('node:path'),Database=require('better-sqlite3');
        const input=JSON.parse(fs.readFileSync(0,'utf8'));
        const {openWorktreeSnapshot}=require(path.join(input.runtime,'worktree-snapshot.js'));
        const {WorktreePromotion}=require(path.join(input.runtime,'worktree-promotion.js'));
        const {worktree}=openWorktreeSnapshot(new Database(input.privateDb),input.target,input.base,input.base.sha256);
        const adapter={...worktree,compareAndSwap(...args){
            if(worktree.compareAndSwap(...args)==='conflict')process.exit(18);
            process.exit(17);
        }};
        new WorktreePromotion(new Database(input.journalDb),adapter).advance(input.id,'apply',()=>{});
    `],{input:JSON.stringify({runtime,privateDb,target:scope.target,base,journalDb:f.db.name,id}),encoding:'utf8',timeout:10000});
    assert.equal(crashed.status,17,crashed.stderr);
    assert.throws(()=>slot.materialize(candidate.sha256),/SHA-256 mismatch/);
    fs.writeFileSync(owner,'concurrent owner edit');
    state.close();
    const reopened=new Database(privateDb);
    try {
        const recovered=openWorktreeSnapshot(reopened,scope.target,base,base.sha256);
        const resumed=new WorktreePromotion(f.db,recovered.worktree);
        assert.equal(resumed.advance(id,'apply',()=>{}),'finalized');
        const restored=recovered.materialize(candidate.sha256);
        try {
            assert.equal(fs.readFileSync(path.join(restored.workspace,file),'utf8'),'export const value = 2;');
            assert.equal(fs.readFileSync(owner,'utf8'),'concurrent owner edit');
        } finally {fs.rmSync(restored.workspace,{recursive:true});}
        assert.equal(resumed.advance(id,'rollback',()=>{}),'rolled-back');
        assert.equal(recovered.worktree.read(file).contentBase64,f.original.contentBase64);
        assert.equal(fs.readFileSync(owner,'utf8'),'concurrent owner edit');
    } finally {reopened.close();}
});

test('snapshot rejects a stale resumed promotion, parent case aliases and volatile journals',t=>{
    const first=fixture(t,{addOnly:true}), second=fixture(t,{addOnly:true,addedFile:'src/other.ts'});
    const {base,scope}=first.options;
    const db=new Database(path.join(fs.realpathSync.native(first.temp),'slot.sqlite'));
    try {
        const snapshot=openWorktreeSnapshot(db,scope.target,base,base.sha256);
        const journal=new WorktreePromotion(first.db,snapshot.worktree);
        const firstId=journal.prepare(first.options), secondId=journal.prepare(second.options);
        const interrupted={...snapshot.worktree,compareAndSwap(){throw new Error('Stopped before replacement');}};
        assert.throws(()=>new WorktreePromotion(first.db,interrupted).advance(firstId,'apply',()=>{}),/Stopped before replacement/);
        assert.equal(journal.advance(secondId,'apply',()=>{}),'finalized');
        assert.equal(journal.advance(firstId,'apply',()=>{}),'conflicted');
        assert.equal(snapshot.worktree.read(created).contentBase64,null);
        snapshot.worktree.assertManifest(second.options.candidate.files.map(({path,sha256})=>[path,sha256]));
        const aliasBase=createSourceManifest([entry('src/Part/a.ts','export {};')]);
        const alias=openWorktreeSnapshot(db,{...scope.target,id:'alias'},aliasBase,aliasBase.sha256).worktree;
        const aliasPath='src/part/b.ts';
        const after={mode:0o644,contentBase64:Buffer.from('export {};').toString('base64')};
        alias.withExclusive(()=>assert.equal(alias.compareAndSwap('case-alias',aliasPath,alias.read(aliasPath),after),'conflict'));
        assert.equal(alias.operation('case-alias'),'conflict');
        assert.equal(alias.read(aliasPath).contentBase64,null);
        assert.throws(()=>alias.withExclusive(()=>alias.compareAndSwap('reserved','src/CON.ts',
            {identity:'absent:src/CON.ts',contentBase64:null,mode:null},{contentBase64:null,mode:null})),/safe, explicit/);
        const prior=snapshot.worktree.read(file);
        db.exec(`CREATE TRIGGER fixture_fail_receipt BEFORE INSERT ON promotion_snapshot_receipt_v1
            WHEN NEW.id='fail-receipt' BEGIN SELECT RAISE(ABORT,'fixture receipt write interrupted'); END`);
        assert.throws(()=>snapshot.worktree.withExclusive(()=>snapshot.worktree.compareAndSwap('fail-receipt',file,prior,after)),
            /fixture receipt write interrupted/);
        assert.deepEqual(snapshot.worktree.read(file),prior);
        assert.equal(snapshot.worktree.operation('fail-receipt'),'not-started');
        assert.equal(db.pragma('journal_mode=MEMORY',{simple:true}),'memory');
        assert.throws(()=>snapshot.worktree.withExclusive(()=>snapshot.worktree.compareAndSwap('volatile',file,
            snapshot.worktree.read(file),after)),/crash-recoverable/);
        assert.equal(first.db.pragma('journal_mode=MEMORY',{simple:true}),'memory');
        assert.throws(()=>journal.advance(secondId,'rollback',()=>{}),/crash-recoverable/);
    } finally {db.close();}
});

test('a conflict during application still allows unaffected partial writes to roll back',t=>{
    const f=fixture(t), journal=new WorktreePromotion(f.db,f.adapter);
    const id=journal.prepare(f.options);
    const ownerEdit={identity:'owner',contentBase64:Buffer.from('concurrent edit').toString('base64'),mode:0o640};
    f.state.set(file,ownerEdit);
    assert.equal(journal.advance(id,'apply',()=>{}),'conflicted');
    assert.notEqual(f.adapter.read(created).contentBase64,null);
    assert.equal(journal.advance(id,'rollback',()=>{}),'conflicted');
    assert.equal(f.adapter.read(created).contentBase64,null);
    assert.deepEqual(f.adapter.read(file),ownerEdit);
});

test('an approval consumed for the target cannot prepare the same changes in another journal',t=>{
    const f=fixture(t);
    new WorktreePromotion(f.db,f.adapter).prepare(f.options);
    const alternate=new Database(path.join(f.temp,'alternate.sqlite'));
    try {
        const journal=new WorktreePromotion(alternate,f.adapter);
        assert.throws(()=>journal.prepare(f.options),/already consumed/);
    } finally {alternate.close();}
});

test('rollback restores safe files after protected input drift and refuses an enclosing transaction',t=>{
    const f=fixture(t), journal=new WorktreePromotion(f.db,f.adapter);
    assert.throws(()=>f.db.transaction(()=>journal.prepare(f.options))(),/enclosing SQLite transaction/);
    const id=journal.prepare(f.options);
    assert.throws(()=>f.db.transaction(()=>journal.advance(id,'apply',()=>{}))(),/enclosing SQLite transaction/);
    assert.equal(f.adapter.read(file).contentBase64,f.original.contentBase64);
    assert.equal(journal.advance(id,'apply',()=>{}),'finalized');
    const ownerEdit={identity:'owner-oracle',contentBase64:Buffer.from('new protected bytes').toString('base64'),mode:0o640};
    f.state.set('tests/spec.cjs',ownerEdit);
    assert.equal(journal.advance(id,'rollback',()=>{}),'conflicted');
    assert.equal(f.adapter.read(file).contentBase64,f.original.contentBase64);
    assert.equal(f.adapter.read(created).contentBase64,null);
    assert.deepEqual(f.adapter.read('tests/spec.cjs'),ownerEdit);
});
