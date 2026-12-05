const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const {createHash} = require('node:crypto');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const {runCodingLoop} = require(path.join(build,'v2/runtime/coding-loop.js'));
const hash = text => createHash('sha256').update(text).digest('hex');

function fixture(original = {'src/app.cjs':'old app','src/logic.cjs':'old logic'}) {
    const files = {...original};
    const reads = [], reservations = [];
    const snapshot = () => ({sha256:hash(JSON.stringify(files)),files:Object.entries(files).map(([path,text])=>({path,sha256:hash(text),contentBase64:Buffer.from(text).toString('base64')}))});
    const workspace = {
        authoritativeTask:()=>({rawTask:'Update both sources and create a helper.'}),
        projectGuidance:()=>[],
        list:()=>Object.entries(files).map(([path,text])=>({path,writable:true,bytes:Buffer.byteLength(text),sha256:hash(text)})),
        read:(path,startLine)=>{reads.push(path);return {path,startLine,sha256:hash(files[path]),text:files[path],truncated:false};},
        readPage:(path,byteOffset)=>{
            reads.push(path);
            const source=Buffer.from(files[path]);
            const endByte=Math.min(byteOffset+4096,source.length);
            return {path,sha256:hash(files[path]),byteOffset,endByte,totalBytes:source.length,
                nextByteOffset:endByte<source.length?endByte:null,text:source.subarray(byteOffset,endByte).toString('utf8')};
        },
        apply:({path,expectedSha256,content})=>{
            assert.equal(expectedSha256,hash(files[path])); files[path]=content;
            return {path,beforeSha256:expectedSha256,afterSha256:hash(content),revision:snapshot().sha256};
        },
        create:({path,content,expectedBaseSha256})=>{
            assert.equal(path,'src/helper.cjs');assert.equal(expectedBaseSha256,null);assert.equal(files[path],undefined);
            files[path]=content;return {path,afterSha256:hash(content),revision:snapshot().sha256};
        },
        creationPaths:()=>files['src/helper.cjs']===undefined?['src/helper.cjs']:[],
        changes:()=>Object.keys(files).filter(path=>files[path]!==original[path]).map(path=>({path})),snapshot,
    };
    const authority={runId:'fixture',owner:'owner',fence:1,assertAuthorized:()=>{},budget:{reserve:(_run,_owner,_fence,id,counters)=>{
        assert.ok(!reservations.some(item=>item.id===id));reservations.push({id,counters});
        return {status:'reserved',deadline:Date.now()+counters.wallMs};
    }}};
    return {workspace,authority,files,reads,reservations};
}
function modelWith(actions) {
    return {id:'fixture',provider:{generate:async ({prompt,timeoutMs})=>{assert.ok(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 120000);return ({outcome:'complete',capability:{model:'fixture',provider:'ollama',dataBoundary:'local'},usage:{inputTokens:100,outputTokens:40},output:JSON.stringify(actions.shift()(prompt))});}}};
}

test('multi-file progress preloads charged reads, refreshes exact edit text, corrects and verifies',async()=>{
    const f=fixture();
    const actions=[
        prompt=>{assert.match(prompt,/old app/);assert.match(prompt,/old logic/);return {op:'replace',path:'src/app.cjs',before:'old app',after:'new app'};},
        prompt=>{assert.match(prompt,/changedPaths.*src\/app.cjs/);assert.match(prompt,/new app/);return {op:'replace',path:'src/logic.cjs',before:'old logic',after:'wrong logic'};},
        ()=>({op:'create',path:'src/helper.cjs',content:'helper'}),
        ()=>({op:'test'}),
        prompt=>{assert.match(prompt,/wrong logic/);assert.match(prompt,/incorrect/);return {op:'replace',path:'src/logic.cjs',before:'wrong logic',after:'new logic'};},
        ()=>({op:'test'}),()=>({op:'finish'}),
    ];
    const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,allowCreation:true,maxSteps:10,timeoutMs:180000,
        protectedTest:async snapshot=>({revision:snapshot.sha256,passed:f.files['src/logic.cjs']==='new logic',feedback:f.files['src/logic.cjs']==='new logic'?'passed':'incorrect'}),
        independentVerify:async snapshot=>{assert.deepEqual(f.files,{'src/app.cjs':'new app','src/logic.cjs':'new logic','src/helper.cjs':'helper'});return {revision:snapshot.sha256,passed:true,feedback:'independent pass'};}});
    assert.equal(result.status,'verified-candidate');assert.equal(result.steps,7);
    assert.deepEqual(f.reads,['src/app.cjs','src/logic.cjs']);
    assert.equal(f.reservations.filter(x=>x.id.endsWith('-model')).length,7);
    assert.equal(f.reservations.filter(x=>x.id.endsWith('-read')).length,2);
    assert.equal(actions.length,0);
});

test('a retained initial read guides an exact edit and still stops repeated reads without progress', async t => {
    const read = {op:'read',path:'src/app.cjs',startLine:1};
    const context = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
    function assertGuidance(prompt) {
        const {observations,changedPaths}=context(prompt);
        assert.deepEqual(changedPaths,[]);
        const visible=observations.find(item=>item.op==='read' && item.result.path===read.path);
        const reply=observations.find(item=>item.op==='rejected');
        assert.equal(visible?.result.text,'old app');
        assert.match(reply?.result ?? '',/already in the current observations/);
        assert.match(reply?.result ?? '',/"op":"replace","path":"<writable path>","before":"<exact text>","after":"<updated text>"/);
        return visible.result.text;
    }

    await t.test('turns a duplicate read into a verified two-file candidate without reading again', async()=>{
        const f=fixture();
        const checks=[];
        const actions=[
            ()=>read,
            prompt=>({op:'replace',path:read.path,before:assertGuidance(prompt),after:'new app'}),
            prompt=>{
                const original=context(prompt).observations.find(item=>item.op==='read' && item.result.path==='src/logic.cjs');
                return {op:'replace',path:'src/logic.cjs',before:original.result.text,after:'new logic'};
            },
            ()=>({op:'test'}),
            ()=>({op:'finish'}),
        ];
        const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,
            maxSteps:5,timeoutMs:10000,
            protectedTest:async snapshot=>{
                checks.push(snapshot.sha256);
                assert.deepEqual(f.files,{'src/app.cjs':'new app','src/logic.cjs':'new logic'});
                return {revision:snapshot.sha256,passed:true,feedback:'candidate passed'};
            },
            independentVerify:async snapshot=>{
                assert.deepEqual(checks,[snapshot.sha256]);
                return {revision:snapshot.sha256,passed:true,feedback:'independent pass'};
            }});
        assert.deepEqual(result,{status:'verified-candidate',revision:checks[0],steps:5});
        assert.deepEqual(f.reads,['src/app.cjs','src/logic.cjs']);
        assert.deepEqual(f.reservations.filter(receipt=>receipt.id.endsWith('-read')).map(receipt=>receipt.id),
            ['coding--1-read','coding--2-read']);
    });

    await t.test('rejects three unchanged repeats even when the guidance remains visible',async()=>{
        const f=fixture(), traces=[];
        const repeat=prompt=>{assertGuidance(prompt);return read;};
        const noCheck=async()=>assert.fail('No candidate should be checked');
        const result=await runCodingLoop({...f,model:modelWith([()=>read,repeat,repeat]),
            capacity:'expanded',multiFileProgress:true,maxSteps:5,timeoutMs:10000,
            protectedTest:noCheck,independentVerify:noCheck,onTrace:trace=>traces.push(trace)});
        assert.deepEqual(result,{status:'no-progress',steps:3,operation:'read'});
        assert.deepEqual(f.reads,['src/app.cjs','src/logic.cjs']);
        assert.deepEqual(traces[0].entries.filter(entry=>entry.reason==='repeat').map(entry=>entry.step),[1,2,3]);
    });
});

test('returning to earlier file bytes redirects the model to a dependency named by the check',async()=>{
    const suffix='\n// '+'.'.repeat(512);
    const f=fixture({'src/app.cjs':'old app','src/unrelated.cjs':'unrelated','src/logic.cjs':'old logic'+suffix});
    const checks=[], traces=[];
    const replace=(path,before,after)=>({op:'replace',path,before,after});
    let calls=0;
    const model=modelWith(Array.from({length:8},()=>prompt=>{
        assert.ok(Buffer.byteLength(prompt)<=12_000);
        const context=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
        switch (++calls) {
            case 1: return replace('src/app.cjs','old app','new app');
            case 2: return {op:'test'};
            case 3: return replace('src/app.cjs','new app','alternate app');
            case 4: return replace('src/app.cjs','alternate app','new app');
            case 5:
                if (!context.progress?.strategy) return replace('src/app.cjs','new app','alternate app');
                assert.deepEqual(context.changedPaths,['src/app.cjs']);
                assert.equal(context.progress.lastEdit.revisited,true);
                assert.equal(context.progress.lastEdit.edits,3);
                assert.match(context.progress.strategy,/read.*dependency/i);
                assert.equal(context.progress.dependencyCandidates[0],'src/logic.cjs');
                assert.ok(context.observations.some(item=>item.op==='test' && !item.result.passed));
                return {op:'read',path:context.progress.dependencyCandidates[0],startLine:1};
            case 6:
                return context.observations.some(item=>item.op==='read' && item.result.path==='src/logic.cjs') &&
                    context.progress?.strategy ? replace('src/logic.cjs','old logic','new logic') : {op:'test'};
            case 7:
                assert.equal(context.progress?.strategy,undefined);
                assert.deepEqual(context.changedPaths,['src/app.cjs','src/logic.cjs']);
                return {op:'test'};
            default: return {op:'finish'};
        }
    }));
    const result=await runCodingLoop({...f,model,capacity:'expanded',multiFileProgress:true,
        maxSteps:8,timeoutMs:10_000,onTrace:trace=>traces.push(trace),
        protectedTest:async snapshot=>{
            const passed=f.files['src/app.cjs']==='new app' && f.files['src/logic.cjs']==='new logic'+suffix;
            checks.push(snapshot.sha256);
            return {revision:snapshot.sha256,passed,feedback:passed?'Candidate passed':'Contract mismatch in src/logic.cjs'};
        },
        independentVerify:async snapshot=>{
            assert.equal(snapshot.sha256,checks[1]);
            assert.notEqual(snapshot.sha256,checks[0]);
            return {revision:snapshot.sha256,passed:true,feedback:'Independent pass'};
        }});
    assert.deepEqual(result,{status:'verified-candidate',revision:checks[1],steps:8});
    assert.equal(checks.length,2);
    assert.deepEqual(f.reads,['src/app.cjs','src/unrelated.cjs','src/logic.cjs']);
    assert.ok(f.reservations.some(receipt=>receipt.id==='coding-5-read'));
    assert.deepEqual(traces[0].entries.filter(event=>event.step>0 && event.operation==='test').map(event=>event.trigger),
        ['explicit','explicit']);
});

test('duplicate repeat feedback occupies one prompt observation without suppressing trace events',async()=>{
    const f=fixture(), traces=[];
    const list=()=>({op:'list'});
    const read=()=>({op:'read',path:'src/logic.cjs',startLine:1});
    const model=modelWith([list,list,read,read,prompt=>{
        const {observations}=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
        assert.equal(observations.filter(item=>item.op==='rejected' && /same action already ran/.test(item.result)).length,1);
        return {op:'finish'};
    }]);
    const noCheck=async()=>assert.fail('No candidate was staged');
    const result=await runCodingLoop({...f,model,capacity:'expanded',multiFileProgress:true,
        maxSteps:5,timeoutMs:10_000,onTrace:trace=>traces.push(trace),protectedTest:noCheck,independentVerify:noCheck});
    assert.deepEqual(result,{status:'step-limit',steps:5});
    assert.deepEqual(traces[0].entries.filter(event=>event.reason==='repeat').map(event=>event.operation),['list','read','read']);
});

test('complete prefetch covers either starting selector across an unrelated edit',async()=>{
    const f=fixture();
    const traces=[];
    const logic='src/logic.cjs';
    const actions=[
        ()=>({op:'read',path:logic,byteOffset:0}),
        pendingEdit,
        prompt=>{
            assert.match(prompt,/old logic/);
            return {op:'read',path:logic,startLine:1};
        },
        ()=>({op:'replace',path:logic,before:'old logic',after:'new logic'}),
        ()=>({op:'finish'}),
    ];
    const check=async snapshot=>({revision:snapshot.sha256,passed:f.files[logic]==='new logic',feedback:'Exact candidate'});
    const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,
        maxSteps:5,timeoutMs:10_000,onTrace:trace=>traces.push(trace),protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
    assert.deepEqual(f.reads,['src/app.cjs',logic]);
    assert.deepEqual(f.reservations.filter(item=>item.id.endsWith('-read')).map(item=>item.id),['coding--1-read','coding--2-read']);
    assert.deepEqual(traces[0].entries.filter(event=>event.reason==='repeat').map(event=>event.step),[1,3]);
});

test('a read evicted by the prompt budget can be reacquired under a fresh reservation',async()=>{
    const f=fixture({'a.ts':'a'.repeat(4100),'b.ts':'b'.repeat(4100),'c.ts':'c'.repeat(4100)});
    const page=path=>({op:'read',path,byteOffset:0});
    const observations=prompt=>JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)).observations;
    const actions=[()=>page('a.ts'),()=>page('b.ts'),()=>page('c.ts'),prompt=>{
        assert.ok(!observations(prompt).some(item=>item.result.path==='a.ts'));
        return page('a.ts');
    },prompt=>{
        assert.equal(observations(prompt).at(-1).result.path,'a.ts');
        assert.ok(Buffer.byteLength(prompt)<=12_000);
        return {op:'finish'};
    }];
    const noCheck=async()=>assert.fail('No candidate was staged');
    const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,
        maxSteps:5,timeoutMs:10_000,protectedTest:noCheck,independentVerify:noCheck});
    assert.deepEqual(result,{status:'step-limit',steps:5});
    assert.deepEqual(f.reads,['a.ts','b.ts','c.ts','a.ts']);
    assert.deepEqual(f.reservations.filter(item=>item.id.endsWith('-read')).map(item=>item.id),
        ['coding-1-read','coding-2-read','coding-3-read','coding-4-read']);
});

test('search evidence from before an edit is removed and the same query can run on the new revision',async()=>{
    const f=fixture();
    f.workspace.search=query=>Object.entries(f.files).flatMap(([path,text])=>text.includes(query)?[{path,line:1,text}]:[]);
    const query=()=>({op:'search',query:'app'});
    const observations=prompt=>JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)).observations;
    const actions=[query,prompt=>{
        assert.equal(observations(prompt).find(item=>item.op==='search').result.matches[0].text,'old app');
        return pendingEdit();
    },prompt=>{
        assert.ok(!observations(prompt).some(item=>item.op==='search'));
        return query();
    },prompt=>{
        assert.equal(observations(prompt).find(item=>item.op==='search').result.matches[0].text,'new app');
        return {op:'finish'};
    }];
    const check=async snapshot=>({revision:snapshot.sha256,passed:true,feedback:'Exact candidate'});
    const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,
        maxSteps:4,timeoutMs:10_000,protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
    assert.deepEqual(f.reservations.filter(item=>item.id.endsWith('-search')).map(item=>item.id),['coding-1-search','coding-3-search']);
});

test('longer deadline remains opt-in and prefetch respects authority',async()=>{
    const f=fixture();const noop=async()=>{throw Error('unexpected check');};
    const opts={...f,model:modelWith([]),maxSteps:1,timeoutMs:180000,capacity:'expanded',protectedTest:noop,independentVerify:noop};
    await assert.rejects(runCodingLoop(opts),/Invalid coding loop limits/);
    await assert.rejects(runCodingLoop({...opts,multiFileProgress:true,timeoutMs:180001}),/Invalid coding loop limits/);
    await assert.rejects(runCodingLoop({...opts,multiFileProgress:true,authority:{...f.authority,assertAuthorized:()=>{throw Error('revoked');}}}),/revoked/);
    assert.equal(f.reads.length,0);assert.equal(f.reservations.length,0);
});

const pendingEdit=()=>({op:'replace',path:'src/app.cjs',before:'old app',after:'new app'});

test('a failed candidate surfaces a named dependency with its current text after the first edit',async()=>{
    const f=fixture({'src/app.cjs':'old app','src/unrelated.cjs':'unrelated','src/logic.cjs':'old logic'});
    const logic='src/logic.cjs';
    const actions=[pendingEdit,()=>({op:'test'}),prompt=>{
        const {progress,observations}=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
        assert.equal(progress.dependencyCandidates[0],logic);
        assert.match(progress.strategy,/current candidate failed/);
        assert.ok(observations.some(item=>item.op==='read' && item.result.path===logic && item.result.text==='old logic'));
        return {op:'replace',path:logic,before:'old logic',after:'new logic'};
    },()=>({op:'finish'})];
    const check=async snapshot=>({revision:snapshot.sha256,passed:f.files[logic]==='new logic',feedback:`Check at ${logic}`});
    const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,
        maxSteps:4,timeoutMs:10_000,preferredPaths:['src/unrelated.cjs'],protectedTest:check,independentVerify:check});
    assert.equal(result.status,'verified-candidate');
    assert.deepEqual(f.reads,['src/unrelated.cjs','src/app.cjs',logic]);
});

test('a passing repeat-triggered check verifies with separate authority and budget before another model turn',async()=>{
    const f=fixture(), traces=[], authorized=[];
    f.authority.assertAuthorized=operation=>authorized.push(operation);
    const list=()=>({op:'list'});
    const check=async snapshot=>({revision:snapshot.sha256,passed:true,feedback:'Exact candidate'});
    const result=await runCodingLoop({...f,model:modelWith([pendingEdit,list,list,list]),capacity:'expanded',multiFileProgress:true,
        maxSteps:6,timeoutMs:10_000,onTrace:trace=>traces.push(trace),protectedTest:check,independentVerify:check});
    assert.deepEqual(result,{status:'verified-candidate',revision:f.workspace.snapshot().sha256,steps:4});
    assert.deepEqual(f.reservations.slice(-2).map(item=>[item.id,item.counters.toolCalls]),[['coding-4-test',1],['coding-4-verify',1]]);
    assert.ok(authorized.includes('verify'));
    assert.deepEqual(traces[0].entries.filter(event=>event.trigger==='repeat').map(event=>event.operation),['test','verify']);
});

test('third repeat checks pending changes once and feeds back failure without resetting dedup',async()=>{
    const f=fixture(), traces=[];
    const list=()=>({op:'list'});
    const actions=[pendingEdit,list,list,list,prompt=>{
        assert.match(prompt,/candidate still needs correction/);
        return list();
    }];
    let checked=0;
    const result=await runCodingLoop({...f,model:modelWith(actions),capacity:'expanded',multiFileProgress:true,
        maxSteps:6,timeoutMs:10_000,onTrace:trace=>traces.push(trace),
        protectedTest:async snapshot=>{
            checked++;
            return {revision:snapshot.sha256,passed:false,feedback:'candidate still needs correction'};
        },
        independentVerify:async()=>assert.fail('A failed candidate must not be independently verified')});
    assert.deepEqual(result,{status:'no-progress',steps:5,operation:'list'});
    assert.equal(checked,1);
    assert.equal(actions.length,0);
    assert.equal(traces.length,1);
    assert.deepEqual(traces[0].terminal,{step:5,operation:'list',reason:'no-progress'});
    assert.deepEqual(traces[0].entries.filter(event=>event.operation==='test').map(event=>[event.trigger,event.outcome]),
        [['repeat','failed']]);
    assert.equal(f.reservations.filter(receipt=>receipt.id==='coding-4-test').length,1);
});

test('step limit tests and independently verifies the current revision without another model call',async()=>{
    const f=fixture(), traces=[];
    let tested;
    const result=await runCodingLoop({...f,model:modelWith([pendingEdit]),capacity:'expanded',multiFileProgress:true,
        maxSteps:1,timeoutMs:10_000,onTrace:trace=>traces.push(trace),
        protectedTest:async snapshot=>{
            tested=snapshot.sha256;
            return {revision:tested,passed:true,feedback:'Candidate passed'};
        },
        independentVerify:async snapshot=>{
            assert.equal(snapshot.sha256,tested);
            return {revision:tested,passed:true,feedback:'Independent pass'};
        }});
    assert.deepEqual(result,{status:'verified-candidate',revision:tested,steps:1});
    assert.deepEqual(f.reservations.map(item=>item.id),
        ['coding--1-read','coding--2-read','coding-1-model','coding-1-replace','coding-1-test','coding-1-verify']);
    assert.deepEqual(traces[0].entries.filter(event=>event.trigger==='step-limit').map(event=>event.operation),['test','verify']);
});

test('terminal checks respect exhausted budget, expiry, cancellation, revocation and stale evidence',async t=>{
    for (const mode of ['budget','expiry','cancel','revoke','stale']) await t.test(mode,async t=>{
        const f=fixture(), traces=[];
        const controller=new AbortController();
        let checkCalls=0, revoked=false;
        const reserve=f.authority.budget.reserve;
        const now=Date.now;
        let offset=0;
        if (mode==='expiry') t.mock.method(Date,'now',()=>now()+offset);
        f.authority.assertAuthorized=()=>{
            if (revoked) throw Error('fixture lease was revoked');
        };
        f.authority.budget.reserve=(run,owner,fence,id,counters)=>{
            if (mode==='budget' && id==='coding-1-test') return {status:'denied',reason:'toolCalls'};
            return reserve(run,owner,fence,id,counters);
        };
        const result=runCodingLoop({...f,model:modelWith([pendingEdit]),capacity:'expanded',multiFileProgress:true,
            maxSteps:1,timeoutMs:10_000,signal:controller.signal,onTrace:trace=>traces.push(trace),
            onStep:event=>{
                if (mode==='revoke' && event.operation==='replace' && event.outcome==='observed') revoked=true;
            },
            protectedTest:async snapshot=>{
                checkCalls++;
                if (mode==='cancel') controller.abort();
                if (mode==='expiry') offset=20_000;
                if (mode==='stale') f.files['src/app.cjs']='changed after check admission';
                return {revision:snapshot.sha256,passed:true,feedback:'Candidate passed'};
            },independentVerify:async()=>assert.fail('Independent check was not authorized')});
        if (mode==='budget') {
            assert.deepEqual(await result,{status:'step-limit',steps:1});
            assert.ok(traces[0].entries.some(event=>event.reason==='budget-denied'&&!event.reservationId));
        } else {
            const expected={
                expiry:['deadline',/deadline elapsed/],
                cancel:['cancelled',/aborted/i],
                revoke:['authorization-denied',/lease was revoked/],
                stale:['ineligible-revision',/evidence does not match/],
            }[mode];
            await assert.rejects(result,expected[1]);
            assert.equal(traces[0].terminal.reason,expected[0]);
        }
        assert.equal(traces.length,1);
        assert.equal(checkCalls,['budget','revoke'].includes(mode)?0:1);
        assert.equal(f.reservations.some(item=>item.id.endsWith('-verify')),false);
    });
});
