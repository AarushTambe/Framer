const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const Database=require('better-sqlite3');
const child=require('node:child_process');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const root=path.join(process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist'),'v2/runtime');
const load=name=>require(path.join(root,name+'.js'));
const {createSourceManifest}=load('source-manifest');
const {freezePacket,canonicalJson}=load('packet-seal');
const {reviewPlan}=load('plan-approval');
const {prepareRealProjectProfile}=load('project-profile');
const {createProjectPodmanSandbox,readProjectOracle,parseProjectImageInspection}=load('project-podman');
const {projectTaskExecutionSha256,runNextProjectDevelopment,runProjectDevelopment}=load('project-development');
const {WorkflowStore}=load('workflow-store');
const {projectObserverProgram}=load('project-observer');
const sha=value=>createHash('sha256').update(value).digest('hex');
const image='a'.repeat(64), dependency='b'.repeat(64), modelDigest='c'.repeat(64), key='d'.repeat(64);
const oracle='tests/acceptance.oracle.json', checks='tests/fixture.oracle.json', app='src/app.ts', helper='src/helper.ts';
function entry(path,text) {
    const bytes=Buffer.from(text);
    return {path,bytes:bytes.length,sha256:sha(bytes),contentBase64:bytes.toString('base64')};
}
function fixture() {
    const lock=entry('package-lock.json','{"lockfileVersion":3,"packages":{}}');
    const config=entry('tsconfig.json','{"compilerOptions":{"strict":true}}');
    const files=[lock,config,entry(app,'export const value: number = "broken";'),entry(helper,'export const adjustment = 0;'),
        entry(checks,JSON.stringify({schemaVersion:1,cases:[{entry:app,name:'default',args:[1],expected:40}]})),
        entry(oracle,JSON.stringify({schemaVersion:1,cases:[{entry:app,name:'default',args:[3],expected:42}]}))];
    const base=createSourceManifest(files);
    const profile=prepareRealProjectProfile(base,{repoRootId:'fixture',imageDigest:image,dependencyLayerDigest:dependency,
        lockfilePath:lock.path,lockfileSha256:lock.sha256,tsconfigPath:config.path,tsconfigSha256:config.sha256,
        editablePaths:[app,helper],expectedAbsentPaths:[],protectedTestPaths:[oracle,checks],
        compileArgv:['/usr/local/bin/node','/workspace/node_modules/typescript/bin/tsc','--project','/workspace/tsconfig.json','--noEmit','--incremental','false'],
        testArgv:['/usr/local/bin/node','--test','--test-concurrency=1','/workspace/'+oracle,'/workspace/'+checks],
        cwd:'/workspace',network:'none',envAllowlist:['NODE_ENV=test'],maxDiagnosticBytes:4096,timeoutMs:7000,memoryMb:512,pidsLimit:64});
    return {base,profile,lock};
}

test('observation subprocess executes the named return and refuses candidate stdout and host imports',()=>{
    const run=source=>child.spawnSync(process.execPath,['--permission','-e',projectObserverProgram],{
        input:JSON.stringify({entry:'src/app.js',name:'default',args:[3],timeoutMs:1000,modules:[
            ['src/app.js',source],['src/helper.js','exports.adjustment = 39;'],
        ]}),encoding:'utf8',timeout:3000,maxBuffer:8192,
    });
    const observed=run('const helper=require("./helper"); exports.default = value => value + helper.adjustment;');
    assert.equal(observed.status,0,observed.stderr);
    assert.equal(observed.stdout,'42');
    const receiver=run('const registry = this; exports.default = () => typeof registry["src/helper.js"];');
    assert.equal(receiver.status,0,receiver.stderr);
    assert.equal(receiver.stdout,'"undefined"');
    for (const result of ['{get value(){return 42}}','{toJSON(){return 42}}','[1,,3]','Number.NaN']) {
        const denied=run(`exports.default = () => (${result});`);
        assert.equal(denied.status,1);
        assert.equal(denied.stdout,'');
    }
    const durable=run('exports.default = value => ({value, flags:[true,null]});');
    assert.equal(durable.stdout,'{"value":3,"flags":[true,null]}');
    const accessor=run('Object.defineProperty(exports,"default",{get(){return ()=>42;}});');
    assert.equal(accessor.status,1);
    assert.equal(accessor.stdout,'');
    const invocation=run('Array.prototype[Symbol.iterator]=function*(){yield 99;}; exports.default=value=>value;');
    assert.equal(invocation.stdout,'3');
    for (const program of [
        'exports.default = () => process.stdout.write("42");',
        'exports.default = () => require("node:fs").writeSync(1,"42");',
        'exports.default = () => require.constructor("return process")().stdout.write("42");',
    ]) {
        const denied=run(program);
        assert.equal(denied.status,1,denied.stderr);
        assert.equal(denied.stdout,'');
    }
});

test('pinned image and host-only oracle use a fixed no-network Podman invocation',{skip:process.platform!=='win32'},async t=>{
    const {base,profile,lock}=fixture();
    let output=42, launches=0, transportDigest;
    const rawInspection=image+'\n'+lock.sha256+'\n'+JSON.stringify(['sha256:'+dependency]);
    assert.throws(()=>parseProjectImageInspection(image+'\nmissing\n[]'),/pinned dependency/);
    const argv=require(path.join(root,'podman-execution.js')).projectPodmanArguments('framer-00000000-0000-0000-0000-000000000000',profile);
    assert.doesNotThrow(()=>new Function(argv.at(-1)));
    t.mock.method(child,'execFile',(_file,args,_options,callback)=>{
        if (args[4]==='container') {
            assert.equal(args[5],'exists');
            assert.match(args[6],/^framer-[a-f0-9-]+$/);
            setImmediate(()=>callback(Object.assign(new Error('absent'),{code:1}),'',''));
        } else setImmediate(()=>callback(null,args[4]==='info'?'true':rawInspection,''));
    });
    t.mock.method(child,'spawn',(_file,args)=>{
        launches++;
        for(const needed of ['--pull=never','--network=none','--read-only','--cap-drop=ALL','sha256:'+image]) assert.ok(args.includes(needed));
        assert.ok(!args.includes('--volume') && !args.includes('--mount'));
        const process=new EventEmitter();
        process.stdin=new PassThrough();process.stdout=new PassThrough();process.stderr=new PassThrough();process.kill=()=>true;
        process.stdin.once('data',bytes=>setImmediate(()=>{
            const input=JSON.parse(bytes.toString());
            assert.equal(input.phase,'observe');
            assert.deepEqual(input.args,[3]);
            assert.equal(Object.hasOwn(input,'expected'),false);
            assert.ok(input.files.every(file=>!file.path.startsWith('tests/')));
            process.stdout.end(JSON.stringify({ok:true,observation:output}));
            process.emit('close',0);
        }));
        setImmediate(()=>process.stdout.write('framer-project-check-v1\n'));
        return process;
    });
    const sandbox=createProjectPodmanSandbox(base,profile,{assertAuthorized:()=>{},assertEnvironmentQualified(p,i,transport){
        assert.equal(p,profile.profileSha256);assert.equal(i,image);
        assert.match(transport,/^[a-f0-9]{64}$/);
        transportDigest=transport;
    }});
    const signal=new AbortController().signal;
    assert.deepEqual(await sandbox.inspect(image,signal),{rootless:true,imageDigest:image,lockfileSha256:lock.sha256,dependencyLayers:[dependency]});
    const files=base.files.filter(file=>!file.path.startsWith('tests/')),oracleInputs=base.files.filter(file=>file.path===oracle);
    const request={...profile,files,oracleInputs,readOnlyRoot:true,writableDependencies:false,hostMounts:[],env:profile.envAllowlist,signal};
    assert.throws(()=>readProjectOracle(oracleInputs,new Set([helper])),/Invalid project oracle case/);
    assert.deepEqual(await sandbox.verifyIndependent(request),{passed:true,cleanupConfirmed:true});
    output=0;
    assert.deepEqual(await sandbox.verifyIndependent(request),{passed:false,cleanupConfirmed:true});
    assert.equal(launches,2);
    assert.ok(transportDigest);
});

test('workflow persists a scripted multi-file correction after exact candidate and independent checks',async t=>{
    const {base,profile,lock}=fixture();
    const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-project-development-'));
    const db=new Database(path.join(temp,'workflow.sqlite'));
    t.after(()=>{db.close();fs.rmSync(temp,{recursive:true});});
    const packet=freezePacket({implementationPacket:{authoritativeTask:{rawTask:'Repair value and its helper.',
        specificationCompleteness:'ARCHITECT_SPECIFIED',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Compile and independently check both changes']}},
        persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const bundle={schemaVersion:1,packet,proposal:{schemaVersion:1,tasks:[
        {id:'repair',summary:'Edit the value and its helper',dependsOn:[],acceptanceCriteria:[0]},
        {id:'follow-up',summary:'Consume the verified revision',dependsOn:['repair'],acceptanceCriteria:[]},
    ]}};
    const execution={packetSha256:packet.sha256,model:'fixture:q4_k_m',modelDigest,profileSha256:profile.profileSha256,
        independentTestPaths:[oracle]};
    const store=new WorkflowStore(db);
    store.create({id:'fixture',bundle,sourceRevision:base.sha256,packetSha256:packet.sha256,
        proposalSha256:reviewPlan(bundle,{expectedRevision:base.sha256,expectedSha256:packet.sha256}).proposalSha256,
        scopes:{repair:[app,helper],'follow-up':[helper]},reviewedPaths:[app,helper]});
    const protectedInputsSha256=sha(canonicalJson(profile.protectedTestPaths.map(name=>[name,base.files.find(file=>file.path===name).sha256,name===oracle])));
    const approval={sha256:'e'.repeat(64),profileSha256:profile.profileSha256,protectedInputsSha256,
        executionSha256:projectTaskExecutionSha256(execution)};
    const actions=[
        {op:'replace',path:app,before:'"broken"',after:'"still wrong"'},
        {op:'test'},
        {op:'replace',path:helper,before:'= 0',after:'= 1'},
        {op:'replace',path:app,before:'"still wrong"',after:'2'},
        {op:'finish'},
    ];
    let step=0,independent=0,mismatch,partialLink;
    const sandbox={inspect:async()=>({rootless:true,imageDigest:image,lockfileSha256:lock.sha256,dependencyLayers:[dependency]}),
        execute:async request=>{
            const text=Buffer.from(request.files.find(file=>file.path===app).contentBase64,'base64').toString();
            const valid=!text.includes('"still wrong"');
            return {exitCode:valid?0:1,cleanupConfirmed:true,diagnostics:valid?'':'src/app.ts TS2322',
                ...(request.phase==='compile' && valid?{compiledPaths:[app,helper]}:{})};
        },
        verifyIndependent:async request=>{
            const selected=request.oracleInputs.map(file=>file.path);
            assert.equal(selected.length,1);
            assert.ok([oracle,checks].includes(selected[0]));
            if(selected[0]===oracle) independent++;
            assert.equal(request.files.some(file=>[oracle,checks].includes(file.path)),false);
            return {passed:true,cleanupConfirmed:true};
        }};
    const testBudget={wallMs:195000,toolCalls:50,modelCalls:16,modelTokens:300000,retries:0,outputBytes:300000};
    const headroom={wallMs:25000,toolCalls:4,modelCalls:0,modelTokens:0,retries:0,outputBytes:12000};
    const result=await runNextProjectDevelopment({store,workflow:'fixture',owner:'worker',leaseMs:200000,
        budget:testBudget,verificationHeadroom:headroom,verifyFreshApproval:()=>approval,acceptanceKey:key,
        signal:new AbortController().signal,resolveExecution:claim=>{
            const altered={...execution,modelDigest:'1'.repeat(64)};
            const forged={...claim,executionSha256:projectTaskExecutionSha256(altered)};
            const blocked=()=>assert.fail('A forged claim must never dispatch model or sandbox I/O');
            mismatch=assert.rejects(runProjectDevelopment({store,claim:forged,signal:new AbortController().signal,signatureKey:key,
                packet,profile,initialSource:base,execution:altered,assertEnvironmentQualified:blocked,
                provider:{generate:blocked},sandbox:{inspect:blocked,execute:blocked,verifyIndependent:blocked}}),/persisted workflow approval/);
            const partialPacket=freezePacket({implementationPacket:{...packet.implementationPacket,
                persistentProjectState:{chatLedgerTaskContext:{schemaVersion:1}}}},base.sha256);
            const partialExecution={...execution,packetSha256:partialPacket.sha256};
            partialLink=assert.rejects(runProjectDevelopment({store,claim:{...claim,executionSha256:projectTaskExecutionSha256(partialExecution)},
                signal:new AbortController().signal,signatureKey:key,packet:partialPacket,profile,initialSource:base,execution:partialExecution,
                assertEnvironmentQualified:blocked,provider:{generate:blocked},sandbox:{inspect:blocked,execute:blocked,verifyIndependent:blocked}}),
                /complete reviewed ChatLedger binding/);
            return {packet,profile,initialSource:base,execution,sandbox,
                assertEnvironmentQualified:()=>assert.fail('fixture should not dispatch Podman'),
                provider:{generate:async input=>{
                assert.equal(input.expectedModelDigest,modelDigest);
                assert.ok(!input.prompt.includes(oracle));
                if (step===2) assert.match(input.prompt,/TS2322/);
                assert.ok(actions[step]);
                return {capability:{provider:'ollama',model:execution.model,digest:modelDigest,dataBoundary:'local'},
                    output:JSON.stringify(actions[step++]),outcome:'complete',usage:{inputTokens:150,outputTokens:20}};
                }}};
        },
    });
    await mismatch;
    await partialLink;
    assert.equal(result.status,'finished',result.error);
    assert.equal(result.outcome.kind,'verified');
    assert.equal(independent,1);
    assert.deepEqual(result.outcome.receipt.body.changedPaths,[app,helper]);
    assert.deepEqual(JSON.parse(result.review.toString('utf8')).map(entry=>entry.path),[app,helper]);
    const reopened=new Database(db.name);
    try {
        const resume=new WorkflowStore(reopened);
        const revision=result.outcome.receipt.body.candidateRevision;
        const retained=resume.readVerifiedSource('fixture',revision);
        assert.equal(retained.sha256,revision);
        assert.notEqual(retained.files.find(file=>file.path===helper).sha256,base.files.find(file=>file.path===helper).sha256);
        assert.deepEqual(resume.readProjectChecks(result.claim.id).map(check=>[check.phase,check.passed,check.codes]),
            [['compile',false,['TS2322']],['candidate',true,[]],['independent-test',true,[]]]);
        const next=resume.claim('fixture','worker',200000,testBudget,headroom,scope=>{
            assert.equal(scope.inputRevision,revision);
            return {...approval,sha256:'f'.repeat(64)};
        });
        assert.equal(next.task,'follow-up');
    } finally {reopened.close();}
});

test('candidate model reservations clamp wallMs to available budget minus verification headroom',async t=>{
    const {base,profile,lock}=fixture();
    const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-project-headroom-'));
    const db=new Database(path.join(temp,'workflow.sqlite'));
    t.after(()=>{db.close();fs.rmSync(temp,{recursive:true});});
    const packet=freezePacket({implementationPacket:{authoritativeTask:{rawTask:'Repair value and its helper.',
        specificationCompleteness:'ARCHITECT_SPECIFIED',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Compile and independently check both changes']}},
        persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const bundle={schemaVersion:1,packet,proposal:{schemaVersion:1,tasks:[
        {id:'repair',summary:'Edit the value and its helper',dependsOn:[],acceptanceCriteria:[0]},
    ]}};
    const execution={packetSha256:packet.sha256,model:'fixture:q4_k_m',modelDigest,profileSha256:profile.profileSha256,
        independentTestPaths:[oracle]};
    const store=new WorkflowStore(db);
    store.create({id:'headroom-clamp',bundle,sourceRevision:base.sha256,packetSha256:packet.sha256,
        proposalSha256:reviewPlan(bundle,{expectedRevision:base.sha256,expectedSha256:packet.sha256}).proposalSha256,
        scopes:{repair:[app,helper]},reviewedPaths:[app,helper]});
    const protectedInputsSha256=sha(canonicalJson(profile.protectedTestPaths.map(name=>[name,base.files.find(file=>file.path===name).sha256,name===oracle])));
    const approval={sha256:'e'.repeat(64),profileSha256:profile.profileSha256,protectedInputsSha256,
        executionSha256:projectTaskExecutionSha256(execution)};
    const actions=[
        {op:'replace',path:helper,before:'= 0',after:'= 1'},
        {op:'replace',path:app,before:'"broken"',after:'2'},
        {op:'list'},
    ];
    let step=0;
    const sandbox={inspect:async()=>({rootless:true,imageDigest:image,lockfileSha256:lock.sha256,dependencyLayers:[dependency]}),
        execute:async request=>({exitCode:0,diagnostics:'',cleanupConfirmed:true,...(request.phase==='compile'?{compiledPaths:[app,helper]}:{})}),
        verifyIndependent:async()=>({passed:true,cleanupConfirmed:true})};
    const tightBudget={wallMs:90000,toolCalls:50,modelCalls:16,modelTokens:300000,retries:0,outputBytes:300000};
    const headroom={wallMs:30000,toolCalls:4,modelCalls:0,modelTokens:0,retries:0,outputBytes:12000};
    const result=await runNextProjectDevelopment({store,workflow:'headroom-clamp',owner:'worker',leaseMs:120000,
        budget:tightBudget,verificationHeadroom:headroom,verifyFreshApproval:()=>approval,acceptanceKey:key,
        signal:new AbortController().signal,resolveExecution:()=>({
            packet,profile,initialSource:base,execution,sandbox,assertEnvironmentQualified:()=>{},
            provider:{generate:async()=>({capability:{provider:'ollama',model:execution.model,digest:modelDigest,dataBoundary:'local'},
                output:JSON.stringify(actions[step++]),outcome:'complete',usage:{inputTokens:100,outputTokens:20}})},
        })});
    assert.equal(result.status,'finished',result.error);
    assert.equal(result.outcome.kind,'verified');
});

test('failed project development surfaces sanitized stage, reason, and action diagnostics',async t=>{
    const {base,profile,lock}=fixture();
    const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-project-diag-'));
    const db=new Database(path.join(temp,'workflow.sqlite'));
    t.after(()=>{db.close();fs.rmSync(temp,{recursive:true});});
    const packet=freezePacket({implementationPacket:{authoritativeTask:{rawTask:'Repair value and its helper.',
        specificationCompleteness:'ARCHITECT_SPECIFIED',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Compile and independently check both changes']}},
        persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const bundle={schemaVersion:1,packet,proposal:{schemaVersion:1,tasks:[
        {id:'repair',summary:'Edit the value and its helper',dependsOn:[],acceptanceCriteria:[0]},
    ]}};
    const execution={packetSha256:packet.sha256,model:'fixture:q4_k_m',modelDigest,profileSha256:profile.profileSha256,
        independentTestPaths:[oracle]};
    const store=new WorkflowStore(db);
    store.create({id:'diag-fail',bundle,sourceRevision:base.sha256,packetSha256:packet.sha256,
        proposalSha256:reviewPlan(bundle,{expectedRevision:base.sha256,expectedSha256:packet.sha256}).proposalSha256,
        scopes:{repair:[app,helper]},reviewedPaths:[app,helper]});
    const protectedInputsSha256=sha(canonicalJson(profile.protectedTestPaths.map(name=>[name,base.files.find(file=>file.path===name).sha256,name===oracle])));
    const approval={sha256:'e'.repeat(64),profileSha256:profile.profileSha256,protectedInputsSha256,
        executionSha256:projectTaskExecutionSha256(execution)};
    const sandbox={inspect:async()=>({rootless:true,imageDigest:image,lockfileSha256:lock.sha256,dependencyLayers:[dependency]}),
        execute:async()=>({exitCode:0,diagnostics:'',cleanupConfirmed:true,compiledPaths:[app,helper]}),
        verifyIndependent:async()=>({passed:true,cleanupConfirmed:true})};
    const budget={wallMs:90000,toolCalls:50,modelCalls:16,modelTokens:300000,retries:0,outputBytes:300000};
    const headroom={wallMs:30000,toolCalls:4,modelCalls:0,modelTokens:0,retries:0,outputBytes:12000};
    const result=await runNextProjectDevelopment({store,workflow:'diag-fail',owner:'worker',leaseMs:120000,
        budget,verificationHeadroom:headroom,verifyFreshApproval:()=>approval,acceptanceKey:key,
        signal:new AbortController().signal,resolveExecution:()=>({
            packet,profile,initialSource:base,execution,sandbox,assertEnvironmentQualified:()=>{},
            provider:{generate:async()=>({capability:{provider:'ollama',model:execution.model,digest:modelDigest,dataBoundary:'local'},
                output:JSON.stringify({op:'test'}),outcome:'complete',usage:{inputTokens:100,outputTokens:10}})},
        })});
    assert.equal(result.status,'finished');
    assert.equal(result.outcome.kind,'failed');
    assert.equal(result.diagnostics.failingStage,'test');
    assert.equal(result.diagnostics.terminalReason,'no-progress');
    assert.equal(result.diagnostics.steps,3);
    assert.ok(result.diagnostics.lastActions.some(entry=>entry.operation==='test' && entry.reason==='no-changes'));

    assert.ok(result.diagnostics.lastActions.some(entry=>entry.operation==='test' && entry.reason==='repeat'));

    await t.test('preserves an unsigned candidate and the interrupted model stage', async () => {
        store.create({id:'diag-timeout',bundle,sourceRevision:base.sha256,packetSha256:packet.sha256,
            proposalSha256:reviewPlan(bundle,{expectedRevision:base.sha256,expectedSha256:packet.sha256}).proposalSha256,
            scopes:{repair:[app,helper]},reviewedPaths:[app,helper]});
        const reserve=store.reserve.bind(store);
        store.reserve=(...args)=>{
            const grant=reserve(...args);
            return args[4]==='coding-2-model' && grant.status==='reserved'
                ? {...grant,deadline:Date.now()+60} : grant;
        };
        let calls=0;
        let retained;
        const timedOut=await runNextProjectDevelopment({store,workflow:'diag-timeout',owner:'worker',
            leaseMs:120000,budget,verificationHeadroom:headroom,verifyFreshApproval:()=>({...approval,sha256:'f'.repeat(64)}),acceptanceKey:key,
            signal:new AbortController().signal,confirmWorkerCleanup:()=>true,resolveExecution:()=>({
                packet,profile,initialSource:base,execution,sandbox,assertEnvironmentQualified:()=>{},
                onUnverified:evidence=>{retained=evidence;},
                provider:{generate:async input=>{
                    if (++calls===2) {
                        await require('node:timers/promises').setTimeout(1000,undefined,{signal:input.signal});
                    }
                    return {capability:{provider:'ollama',model:execution.model,digest:modelDigest,dataBoundary:'local'},
                        output:JSON.stringify({op:'replace',path:helper,before:'= 0',after:'= 1'}),
                        outcome:'complete',usage:{inputTokens:100,outputTokens:10}};
                }},
            })});
        assert.equal(timedOut.status,'finished');
        assert.equal(timedOut.outcome.kind,'failed');
        assert.equal(retained.diagnostics.failingStage,'model');
        assert.equal(retained.diagnostics.terminalReason,'deadline');
        assert.equal(retained.diagnostics.steps,2);
        assert.deepEqual(retained.diagnostics.changedPaths,[helper]);
        assert.ok(retained.diagnostics.inferenceMs>0);
        assert.match(JSON.parse(retained.review)[0].after,/= 1/);
        assert.equal(store.readVerifiedSource('diag-timeout',retained.diagnostics.candidateRevision),undefined);
    });
});
