const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const load = name => require(path.join(build,'v2/runtime',name+'.js'));
const {runCodingLoop} = load('coding-loop');
const {createCodingWorkspace} = load('coding-workspace');
const {createSourceManifest,captureSources,restoreSources} = load('source-manifest');
const {freezePacket} = load('packet-seal');
const {RunBudgetStore} = load('run-budget');
const {RunLeaseStore} = load('run-lease');

const sourcePath = 'src/metric.ts';
const testPath = 'tests/protected.cjs';
const entry = (name, text) => {
    const bytes = Buffer.from(text);
    return {path:name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),
        contentBase64:bytes.toString('base64')};
};
const source = entry(sourcePath,'// metric\r\nexport const limit = 0;\r\n');
const protectedFile = entry(testPath,'protected fixture bytes\n');

const packet = (revision, requirement, newPaths) => freezePacket({implementationPacket:{
    authoritativeTask:{rawTask:requirement,specificationCompleteness:'TASK_ONLY',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals',
            'authoritativeAcceptanceCriteria'],authoritativeAcceptanceCriteria:{status:'EMPTY_FOUND',items:[]}},
    persistentProjectState:{}, repositoryFacts:newPaths ? {nativeDevelopmentRequest:{expectedAbsentPaths:newPaths}} : {},
    framerAnalysis:{},diagnosticTelemetry:{},
}},revision);

function fixture(t, sourceEntry = source, modelTokens = 100_000, outputBytes = 120_000, hiddenPaths = [], newPaths) {
    const base = createSourceManifest([sourceEntry,protectedFile]);
    const requirement = 'Set the limit to three.';
    const sealed = packet(base.sha256,requirement,newPaths);
    const workspace = createCodingWorkspace({base,baseSha256:base.sha256,packet:sealed,
        packetSha256:sealed.sha256,approvedPaths:[sourcePath],hiddenPaths,approvedNewPaths:newPaths});
    const db = new Database(':memory:');
    t.after(()=>db.close());
    const leases = new RunLeaseStore(db);
    const {lease} = leases.acquire('coding-test','fixture-owner','first',60_000);
    const budget = new RunBudgetStore(db);
    budget.initialize('coding-test',lease.owner,lease.fence,{wallMs:50_000,toolCalls:16,modelCalls:16,
        modelTokens,retries:0,outputBytes});
    const authority={runId:'coding-test',owner:lease.owner,fence:lease.fence,budget,
        assertAuthorized:()=>leases.withOwnership('coding-test',lease.owner,lease.fence,()=>{})};
    return {workspace,requirement,authority,leases,lease,db,base};
}

function modelWith(generate) {
    return {id:'local-fixture',provider:{generate:async input=>({
        capability:{provider:'ollama',model:'local-fixture',dataBoundary:'local'},
        output:JSON.stringify(await generate(input.prompt)),
        outcome:'complete',usage:{inputTokens:80,outputTokens:30},
    })}};
}

test('binds creation to its exact digest and retains independent feedback while redacting trace data', async t=>{
    const created='src/created.ts', unapproved='../RAW_MODEL_PATH.ts', compilerText='PRIVATE_COMPILER_FEEDBACK';
    const secret='RAW_MODEL_PAYLOAD';
    const initial='export const candidate = 1;\r\n';
    const run=fixture(t,source,250_000,250_000,[testPath],[created]);
    function restore(snapshot) {
        const {workspace:directory}=restoreSources(snapshot,snapshot.sha256);
        t.after(()=>fs.rmSync(directory,{recursive:true}));
        return directory;
    }
    const original=restore(run.base);
    const actions=[
        ()=>'{"'+secret,
        ()=>({op:'read',path:testPath,startLine:1}),
        ()=>({op:'create',path:unapproved,content:secret}),
        ()=>({op:'create',path:created,content:initial}),
        prompt=>{
            assert.match(prompt,/export const candidate = 1/);
            assert.ok(prompt.includes(entry(created,initial).sha256));
            return {op:'replace',path:created,before:'missing literal',after:secret};
        },
        prompt=>{
            assert.match(prompt,/anchor is missing or ambiguous/);
            return {op:'replace',path:created,before:'candidate = 1',after:'candidate = 2'};
        },
        ()=>({op:'finish'}),
        prompt=>{
            assert.ok(prompt.includes(compilerText));
            assert.match(prompt,/revise the candidate, then test the new revision/);
            return {op:'replace',path:created,before:'candidate = 2',after:'candidate = 3'};
        },
        ()=>({op:'finish'}),
    ];
    const model=modelWith(()=>null), generate=model.provider.generate;
    model.provider.generate=async input=>{
        const action=actions.shift()(input.prompt);
        return {...await generate(input),output:typeof action==='string'?action:JSON.stringify(action)};
    };
    const checked=[], verified=[], traces=[];
    const content=value=>initial.replace('candidate = 1',`candidate = ${value}`);
    const result=await runCodingLoop({...run,model,capacity:'expanded',multiFileProgress:true,allowCreation:true,
        maxSteps:9,timeoutMs:15_000,onTrace:trace=>traces.push(trace),
        protectedTest:async snapshot=>{
            checked.push(snapshot.sha256);
            const directory=restore(snapshot);
            assert.equal(fs.readFileSync(path.join(directory,testPath),'utf8'),'protected fixture bytes\n');
            assert.equal(fs.readFileSync(path.join(directory,created),'utf8'),content(checked.length+1));
            return {revision:snapshot.sha256,passed:true,feedback:'Candidate passed'};
        },
        independentVerify:async snapshot=>{
            verified.push(snapshot.sha256);
            assert.equal(snapshot.sha256,checked.at(-1));
            const passed=fs.readFileSync(path.join(restore(snapshot),created),'utf8')===content(3);
            return {revision:snapshot.sha256,passed,feedback:compilerText};
        }});
    assert.deepEqual(result,{status:'verified-candidate',revision:checked[1],steps:9});
    assert.deepEqual(verified,checked);
    assert.notEqual(checked[0],checked[1]);
    assert.equal(actions.length,0);
    assert.equal(captureSources(original,[sourcePath,testPath]).sha256,run.base.sha256);
    assert.equal(fs.existsSync(path.join(original,created)),false);
    const [trace]=traces;
    assert.equal(traces.length,1);
    assert.equal(trace.truncated,false);
    assert.deepEqual(trace.terminal,{step:9,reason:'verified-candidate'});
    const serialized=JSON.stringify(trace);
    for (const text of [secret,unapproved,testPath,compilerText,'export const candidate','missing literal']) {
        assert.equal(serialized.includes(text),false,text);
    }
    const entries=trace.entries;
    assert.deepEqual(entries.filter(event=>event.path && event.path!==sourcePath).map(event=>event.path),
        [created,created,created]);
    const creation=entries.find(event=>event.operation==='create' && event.outcome==='observed');
    assert.equal(creation.beforeSha256,null);
    assert.equal(creation.afterSha256,entry(created,initial).sha256);
    assert.ok(entries.some(event=>event.reason==='invalid-action' && !event.reservationId));
    assert.ok(entries.some(event=>event.reason==='anchor-mismatch' && event.reservationId==='coding-5-replace'));
    assert.ok(entries.some(event=>event.operation==='verify' && event.reason==='check-failed' && event.trigger==='finish'));
    const modelCalls=entries.filter(event=>event.operation==='model' && event.outcome==='observed');
    assert.equal(modelCalls.length,9);
    assert.deepEqual(modelCalls[0].usage,{inputTokens:80,outputTokens:30});
    const recorded=new Set(run.db.prepare('SELECT request_id FROM runtime_budget_receipt_v1').all().map(row=>row.request_id));
    for (const event of entries.filter(event=>event.reservationId)) assert.ok(recorded.has(event.reservationId));
});

test('restoring a tested digest requires a fresh check while workspace action dedup survives',async t=>{
    for (const trigger of ['explicit','finish','step-limit']) await t.test(trigger,async t=>{
        const run=fixture(t,source,250_000,250_000,[testPath]);
        const replace=(before,after)=>({op:'replace',path:sourcePath,before:`limit = ${before}`,after:`limit = ${after}`});
        const read={op:'read',path:sourcePath,startLine:1};
        const check={op:'test'}, finish={op:'finish'};
        const actions=[replace(0,3),read,check,check];
        if (trigger==='finish') actions.push(finish);
        actions.push(replace(3,2),check,replace(2,3),read);
        if (trigger==='explicit') actions.push(check,finish);
        if (trigger==='finish') actions.push(finish);
        const checks=[], traces=[];
        const maxSteps=actions.length;
        const result=await runCodingLoop({...run,capacity:'expanded',multiFileProgress:true,maxSteps,timeoutMs:15_000,
            model:modelWith(()=>actions.shift()),onTrace:trace=>traces.push(trace),
            protectedTest:async snapshot=>{
                const text=run.workspace.read(sourcePath).text;
                const passed=text.includes('limit = 3');
                checks.push(['candidate',snapshot.sha256,passed]);
                return {revision:snapshot.sha256,passed,feedback:passed?'Candidate passed':'Expected three'};
            },
            independentVerify:async snapshot=>{
                assert.deepEqual(checks.at(-1),['candidate',snapshot.sha256,true]);
                const passed=checks.filter(([phase])=>phase==='candidate').length===3;
                checks.push(['independent',snapshot.sha256,passed]);
                return {revision:snapshot.sha256,passed,feedback:passed?'Independent pass':'Revise and recheck'};
            }});
        const revisionA=checks[0][1], revisionB=checks.find(([phase,,passed])=>phase==='candidate'&&!passed)[1];
        assert.notEqual(revisionA,revisionB);
        assert.deepEqual(checks,[
            ['candidate',revisionA,true],
            ...(trigger==='finish'?[['independent',revisionA,false]]:[]),
            ['candidate',revisionB,false],
            ['candidate',revisionA,true],
            ['independent',revisionA,true],
        ]);
        assert.deepEqual(result,{status:'verified-candidate',revision:revisionA,steps:maxSteps});
        assert.equal(actions.length,0);
        assert.equal(traces.length,1);
        const events=traces[0].entries.filter(event=>event.step>0);
        assert.deepEqual(events.filter(event=>event.operation==='read').map(event=>event.outcome),['observed','rejected']);
        assert.ok(events.some(event=>event.operation==='test'&&event.reason==='repeat'));
        assert.equal(events.filter(event=>event.operation==='test'&&event.outcome==='observed').at(-1).trigger,trigger);
    });
});

test('uses observed test failure to revise a scoped edit, then verifies the accepted revision independently', async t=>{
    const run=fixture(t);
    const {workspace}=run;
    const actions=[
        prompt=>{assert.match(prompt,/Set the limit to three/);return {op:'search',query:'limit'};},
        prompt=>{assert.match(prompt,/src\/metric.ts/);return {op:'read',path:sourcePath,startLine:1};},
        prompt=>{assert.match(prompt,/export const limit = 0/);return {
            op:'replace',path:sourcePath,
            before:'// metric\r\nexport const limit = 0;',after:'// metric\r\nexport const limit = 2;'};},
        ()=>({op:'test'}),
        prompt=>{assert.match(prompt,/Expected three, received two/);return {
            op:'replace',path:sourcePath,before:'limit = 2',after:'limit = 3'};},
        ()=>({op:'test'}),
        ()=>({op:'finish'}),
    ];
    let verified=0;
    const seen=[];
    const result=await runCodingLoop({...run,model:modelWith(prompt=>actions.shift()(prompt)),maxSteps:10,timeoutMs:15_000,
        protectedTest:async snapshot=>{
            assert.equal(snapshot.files.find(file=>file.path===testPath).sha256,protectedFile.sha256);
            const passed=workspace.read(sourcePath).text.includes('limit = 3');
            return {revision:snapshot.sha256,passed,feedback:passed?'Passed':'Expected three, received two'};
        },
        independentVerify:async snapshot=>{
            verified++;
            assert.equal(workspace.read(sourcePath).text,'// metric\r\nexport const limit = 3;\r\n');
            return {revision:snapshot.sha256,passed:true,feedback:'Independently accepted'};
        },
        onStep:event=>seen.push(event),
    });
    assert.deepEqual(result,{status:'verified-candidate',revision:workspace.snapshot().sha256,steps:7});
    assert.equal(verified,1);
    assert.ok(seen.some(event=>event.operation==='test'&&event.outcome==='failed'));
});

test('rejects unauthorized operations and protected-file writes without invoking checks',async t=>{
    const run=fixture(t);
    const actions=[
        {op:'shell',command:'disallowed'},
        {op:'read',path:testPath,startLine:1},
        {op:'replace',path:testPath,before:'fixture',after:'changed'},
        {op:'finish'},
    ];
    const check=async()=>assert.fail('Unexpected check');
    const result=await runCodingLoop({...run,model:modelWith(()=>actions.shift()),maxSteps:4,timeoutMs:10_000,
        protectedTest:check,independentVerify:check});
    assert.equal(result.status,'step-limit');
    assert.deepEqual(run.workspace.changes(),[]);
});

test('a revoked lease after an awaited model result cannot apply the proposed edit',async t=>{
    const run=fixture(t);
    const check=async()=>assert.fail('Unexpected check');
    await assert.rejects(runCodingLoop({...run,maxSteps:1,timeoutMs:10_000,protectedTest:check,independentVerify:check,
        model:modelWith(()=>{
            run.leases.revoke('coding-test',run.lease.fence,'revoke');
            return {op:'replace',path:sourcePath,before:'limit = 0',after:'limit = 3'};
        })}),/lease is stale/);
    assert.deepEqual(run.workspace.changes(),[]);
});

test('a post-verification notification cannot return a candidate after revoking its authority',async t=>{
    const run=fixture(t);
    const actions=[
        {op:'read',path:sourcePath,startLine:1},
        {op:'replace',path:sourcePath,before:'limit = 0',after:'limit = 3'},
        {op:'test'},{op:'finish'},
    ];
    const pass=async snapshot=>({revision:snapshot.sha256,passed:true,feedback:'Passed'});
    const traces=[];
    await assert.rejects(runCodingLoop({...run,model:modelWith(()=>actions.shift()),maxSteps:4,timeoutMs:10000,
        protectedTest:pass,independentVerify:pass,onTrace:trace=>traces.push(trace),onStep:event=>{
            if(event.operation==='verify') run.leases.revoke('coding-test',run.lease.fence,'verification-revoked');
        }}),/lease is stale/);
    assert.deepEqual(traces.map(trace=>trace.terminal),[{step:4,operation:'verify',reason:'authorization-denied'}]);
});

test('automatic checks feed a failed result back before verifying the corrected revision',async t=>{
    const run=fixture(t);
    const {workspace}=run;
    const actions=[
        ()=>({op:'read',path:sourcePath,startLine:1}),
        ()=>({op:'replace',path:sourcePath,before:'limit = 0',after:'limit = 2'}),
        prompt=>{
            assert.match(prompt,/Observed value two/);
            return {op:'replace',path:sourcePath,before:'limit = 2',after:'limit = 3'};
        },
    ];
    const tool=async snapshot=>{
        const passed=workspace.read(sourcePath).text.includes('limit = 3');
        return {revision:snapshot.sha256,passed,feedback:passed?'Passed':'Observed value two'};
    };
    let independent=0;
    const result=await runCodingLoop({...run,model:modelWith(prompt=>actions.shift()(prompt)),maxSteps:3,
        timeoutMs:10_000,checkAfterEdit:true,protectedTest:tool,independentVerify:async snapshot=>{
            independent++;
            return tool(snapshot);
        }});
    assert.equal(result.status,'verified-candidate');
    assert.equal(result.revision,workspace.snapshot().sha256);
    assert.equal(independent,1);
});

test('preserves the full bounded source read for a later exact-anchor edit', async t=>{
    const prefix = '// ' + 'é'.repeat(850) + '\r\n';
    const initial = prefix + 'export const limit = 0;\r\n';
    const run = fixture(t,entry(sourcePath,initial));
    const actions = [
        ()=>({op:'read',path:sourcePath,startLine:1}),
        prompt=>{
            const context = JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
            const read = context.observations.find(item=>item.op==='read').result;
            assert.equal(read.text,initial);
            assert.equal(read.truncated,false);
            assert.equal(read.endLine,read.totalLines);
            return {op:'replace',path:sourcePath,before:'limit = 0',after:'limit = 3'};
        },
    ];
    const check = async snapshot=>({
        revision:snapshot.sha256,
        passed:run.workspace.read(sourcePath).text===initial.replace('limit = 0','limit = 3'),
        feedback:'Checked exact scoped replacement',
    });
    const result = await runCodingLoop({...run,model:modelWith(prompt=>actions.shift()(prompt)),
        maxSteps:2,timeoutMs:10_000,checkAfterEdit:true,protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
});

test('expanded capacity is explicit, reserved before inference and still subject to the budget', async t=>{
    const run = fixture(t);
    const requests=[];
    const reservations=[];
    const budget=run.authority.budget;
    const authority={...run.authority,budget:{reserve(...args){
        reservations.push(args[4]);
        return budget.reserve(...args);
    }}};
    const model={id:'local-fixture',provider:{generate:async input=>{
        requests.push(input);
        assert.equal(reservations.at(-1).modelTokens,18432);
        assert.equal(reservations.at(-1).outputBytes,10000);
        return {capability:{provider:'ollama',model:'local-fixture',dataBoundary:'local'},
            outcome:'complete',output:'{"op":"list"}',usage:{inputTokens:5000,outputTokens:10}};
    }}};
    const check=async()=>assert.fail('Unexpected verification');
    const options={...run,authority,model,capacity:'expanded',maxSteps:1,timeoutMs:10000,
        protectedTest:check,independentVerify:check};
    assert.equal((await runCodingLoop(options)).status,'step-limit');
    assert.equal(requests[0].contextTokens,16384);
    assert.equal(requests[0].maxOutputTokens,2048);
    const denied=fixture(t,source,18431);
    let called=false;
    await assert.rejects(runCodingLoop({...options,...denied,model:{...model,provider:{generate:async()=>{
            called=true;throw new Error('Unexpected inference');
        }}}}),/no fresh budget reservation/);
    assert.equal(called,false);
});

test('expanded memory retains correction evidence across exploration and removes obsolete source reads', async t=>{
    const run = fixture(t,source,300_000,220_000);
    const context = prompt=>JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)).observations;
    const actions = [
        ()=>({op:'read',path:sourcePath,startLine:1}),
        ()=>({op:'replace',path:sourcePath,before:'limit = 0',after:'limit = 2'}),
        ...['limit','export','const','two','source','unrelated','declaration'].map(query=>()=>({op:'search',query})),
        prompt=>{
            const memory=context(prompt);
            assert.ok(memory.some(item=>item.op==='test' && item.result.feedback==='Expected three'));
            assert.ok(memory.some(item=>item.op==='replace'));
            assert.equal(memory.some(item=>item.op==='read' && item.result.path===sourcePath),false);
            assert.ok(Buffer.byteLength(prompt)<=12000);
            return {op:'replace',path:sourcePath,before:'limit = 2',after:'limit = 3'};
        },
    ];
    const check=async snapshot=>{
        const passed=run.workspace.read(sourcePath).text.includes('limit = 3');
        return {revision:snapshot.sha256,passed,feedback:passed?'Passed':'Expected three'};
    };
    const result=await runCodingLoop({...run,capacity:'expanded',model:modelWith(prompt=>actions.shift()(prompt)),
        maxSteps:10,timeoutMs:10000,checkAfterEdit:true,protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
});

test('expanded inventory omits hidden paths and bounds repeated identical no-progress actions', async t=>{
    const run=fixture(t,source,300_000,220_000,[testPath]);
    const context=prompt=>JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
    let calls=0;
    const model=modelWith(prompt=>{
        const {inventory,observations}=context(prompt);
        assert.deepEqual(inventory,[{path:sourcePath,writable:true}]);
        if (++calls===3) assert.ok(observations.some(item=>item.op==='rejected' && /same action already ran/.test(item.result)));
        return {op:'read',path:'unavailable.cjs',startLine:1};
    });
    const check=async()=>assert.fail('No change should be checked');
    const result=await runCodingLoop({...run,model,capacity:'expanded',maxSteps:10,timeoutMs:10000,
        protectedTest:check,independentVerify:check});
    assert.deepEqual(result,{status:'no-progress',steps:3,operation:'read'});
    assert.equal(calls,3);
});

test('expanded correction can retry an edit after the requested read and rejects nested action fields', async t=>{
    const run=fixture(t,source,300_000,220_000);
    const replacement={op:'replace',path:sourcePath,before:'limit = 0',after:'limit = 3'};
    const actions=[
        ()=>({op:'read',path:Array.from({length:70}).reduce(value=>[value],'nested'),startLine:1}),
        prompt=>{assert.match(prompt,/one supported JSON action/);return replacement;},
        prompt=>{assert.match(prompt,/Read the exact target/);return {op:'read',path:sourcePath,startLine:1};},
        ()=>replacement,
    ];
    const check=async snapshot=>({revision:snapshot.sha256,passed:run.workspace.read(sourcePath).text.includes('limit = 3'),
        feedback:'Checked the exact snapshot'});
    const result=await runCodingLoop({...run,model:modelWith(prompt=>actions.shift()(prompt)),capacity:'expanded',
        maxSteps:4,timeoutMs:10000,checkAfterEdit:true,protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
});

test('expanded coding can continue a long source page and replace a larger exact anchor', async t=>{
    const anchor='a'.repeat(1900)+' unique';
    const initial='// '+'x'.repeat(4093)+anchor+'\n';
    const run=fixture(t,entry(sourcePath,initial),150_000,120_000);
    const actions=[
        ()=>({op:'read',path:sourcePath,byteOffset:0}),
        prompt=>{
            const read=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)).observations.at(-1).result;
            assert.equal(read.nextByteOffset,4096);
            return {op:'read',path:sourcePath,byteOffset:read.nextByteOffset};
        },
        prompt=>{
            const read=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)).observations.at(-1).result;
            assert.equal(read.text,anchor+'\n');
            assert.equal(read.nextByteOffset,null);
            return {op:'replace',path:sourcePath,before:anchor,after:'corrected'};
        },
    ];
    const check=async snapshot=>({revision:snapshot.sha256,
        passed:Buffer.from(snapshot.files.find(file=>file.path===sourcePath).contentBase64,'base64').toString('utf8')===initial.replace(anchor,'corrected'),feedback:'Exact candidate check'});
    const result=await runCodingLoop({...run,capacity:'expanded',model:modelWith(prompt=>actions.shift()(prompt)),
        maxSteps:3,timeoutMs:10000,checkAfterEdit:true,protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
});
