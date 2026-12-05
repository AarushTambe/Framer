const assert = require('node:assert/strict');
const test = require('node:test');
const children = require('node:child_process');
const {createHash} = require('node:crypto');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {setTimeout: delay} = require('node:timers/promises');
const {promisify} = require('node:util');
const {Script} = require('node:vm');
const path = require('node:path');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const {
    multiPodmanProfileSha256, multiPodmanArguments, prepareMultiPodmanCheck, podmanImage, podmanProfileSha256, assertMultiPodmanRootless,
} = require(path.join(build,'v2/runtime/podman-execution.js'));
const {createSourceManifest} = require(path.join(build,'v2/runtime/source-manifest.js'));
const ready = 'framer-multifile-ready-v1\n';
const entrypoint = 'src/main.cjs';
const dependency = 'src/dependency.cjs';
const creation = 'src/created.cjs';
const readOnly = 'src/read-only.cjs';

function entry(name,text) {
    const bytes=Buffer.from(text);
    return {path:name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),
        contentBase64:bytes.toString('base64')};
}

function fixture({expected=9,independentExpected=12}={}) {
    const candidate=entry('checks/candidate.json',JSON.stringify({schemaVersion:1,cases:[{args:[3],expected}]}));
    const independent=entry('checks/independent.json',JSON.stringify({schemaVersion:1,cases:[{args:[4],expected:independentExpected}]}));
    const scope={entrypoint,editablePaths:[entrypoint,dependency],expectedAbsentPaths:[creation],
        candidateSpec:candidate.path,independentSpec:independent.path};
    const main="module.exports = x => require('./dependency.cjs')(x);";
    const snapshot=(util='module.exports = x => 2*x;',app=main,more=[])=>createSourceManifest([
        entry(entrypoint,app),entry(dependency,util),entry(readOnly,'exports.constant = 1;'),candidate,independent,...more,
    ]);
    const base=snapshot();
    return {candidate,independent,scope,base,snapshot,
        prepare:()=>prepareMultiPodmanCheck(base,scope,candidate.path,candidate.sha256)};
}

function fakeWsl(t) {
    const root=process.env.SystemRoot;
    const platform=Object.getOwnPropertyDescriptor(process,'platform');
    Object.defineProperty(process,'platform',{...platform,value:'win32'});
    process.env.SystemRoot='C:\\Windows';
    t.after(()=>{
        Object.defineProperty(process,'platform',platform);
        if(root===undefined) delete process.env.SystemRoot; else process.env.SystemRoot=root;
    });
    const running=[], removed=[];
    t.mock.method(children,'spawn',(_file,args)=>{
        const child=new EventEmitter();
        child.stdin=new PassThrough();
        child.stdout=new PassThrough();
        child.stderr=new PassThrough();
        child.kill=()=>{child.emit('close',null);return true;};
        const record={name:args[args.indexOf('--name')+1],child,inputs:[]};
        child.stdin.on('data',chunk=>record.inputs.push(JSON.parse(String(chunk))));
        running.push(record);
        return child;
    });
    t.mock.method(children,'execFile',(_file,args,options,callback)=>{
        assert.deepEqual(args,['-d','Ubuntu','--exec','/usr/bin/podman','rm','--force','--ignore','--time','0',running.at(-1).name]);
        assert.equal(options.timeout,2000);
        removed.push(running.at(-1).name);
        callback(null);
    });
    return {running,removed};
}

test('multi-file transport pins valid runner syntax, image and containment arguments',()=>{
    const args=multiPodmanArguments('framer-00000000-0000-0000-0000-000000000000');
    assert.doesNotThrow(()=>new Script(args.at(-1)));
    assert.match(multiPodmanProfileSha256,/^[0-9a-f]{64}$/);
    assert.notEqual(multiPodmanProfileSha256,podmanProfileSha256);
    for(const flag of [podmanImage,'--network=none','--read-only','--pids-limit=64','--memory=512m',
        '--cpus=1','--cap-drop=ALL','--security-opt=no-new-privileges','--timeout=10','--pull=never',
        '--http-proxy=false','--user=1000:1000','--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=16m']) {
        assert.ok(args.includes(flag),flag);
    }
    assert.ok(!args.some(arg=>/^(?:--volume|--mount|-v|--privileged)(?:=|$)/.test(arg)));
    assert.throws(()=>multiPodmanArguments('../outside'),/Invalid container name/);
});

test('multi-file admission requires a positive rootless result from the fixed preflight',async t=>{
    const {running}=fakeWsl(t);
    let result='false\n', stderr='';
    t.mock.method(children,'execFile',(_file,args,options,callback)=>{
        assert.deepEqual(args,['-d','Ubuntu','--exec','/usr/bin/podman','info','--format','{{.Host.Security.Rootless}}']);
        assert.equal(options.timeout,5000);
        callback(null,result,stderr);
    });
    const signal=new AbortController().signal;
    await assert.rejects(assertMultiPodmanRootless(signal),/requires a successful rootless Podman preflight/);
    result='true\n';
    stderr='WSL diagnostic';
    await assert.rejects(assertMultiPodmanRootless(signal),/requires a successful rootless Podman preflight/);
    stderr='';
    await assertMultiPodmanRootless(signal);
    assert.equal(running.length,0);
});

test('multi-file host comparator withholds oracles, enforces protected scope and distinguishes failures',async t=>{
    const {running,removed}=fakeWsl(t);
    const f=fixture(), check=f.prepare();
    const signal=new AbortController().signal;
    const valid=f.snapshot("module.exports = x => require('./created.cjs')(x);",undefined,
        [entry(creation,'module.exports = x => 3*x;')]);
    const thatChange=f.snapshot(undefined,undefined,[entry('src/unapproved.cjs','module.exports = 1;')]);
    await assert.rejects(check(thatChange,signal,()=>{}),/protected or out-of-profile/);
    const altered=createSourceManifest(f.base.files.map(file=>file.path===f.independent.path?entry(file.path,'{}'):file));
    await assert.rejects(check(altered,signal,()=>{}),/protected or out-of-profile/);
    assert.equal(running.length,0);
    assert.throws(()=>prepareMultiPodmanCheck(f.base,{...f.scope,expectedAbsentPaths:['src/Dependency.cjs']},
        f.candidate.path,f.candidate.sha256),/path collision/i);
    for(const [output,exit,expect] of [
        [{kind:'functional',value:6},0,/acceptance case 1 failed/],
        [{kind:'syntax'},0,/syntax validation failed/],
        [{kind:'execution'},0,/entry point did not complete normally/],
        [{kind:'functional',value:9},0,/cases passed/],
        [{kind:'functional',value:9},125,/normal result/],
        [{kind:'invalid'},0,/result envelope/],
        [{kind:'overflow'},0,/output limit/],
    ]) {
        let reservations=0,checks=0;
        const pending=check(valid,signal,()=>{},s=>{
            reservations++;return {signal:s,assertCurrent:()=>{checks++;}};
        });
        const record=running.at(-1);
        assert.equal(record.inputs.length,0);
        record.child.stdout.write(ready.slice(0,6));
        assert.equal(record.inputs.length,0);
        record.child.stdout.write(ready.slice(6));
        assert.equal(record.inputs.length,1);
        assert.deepEqual(Object.keys(record.inputs[0]).sort(),['args','entrypoint','files']);
        assert.deepEqual(record.inputs[0].files.map(file=>file.path),[creation,dependency,entrypoint,readOnly].sort());
        assert.deepEqual(record.inputs[0].args,[3]);
        record.child.stdout.write(JSON.stringify(output));
        record.child.emit('close',exit);
        if(exit===0 && !['invalid','overflow'].includes(output.kind)) {
            const result=await pending;
            assert.match(result.feedback,expect);
            assert.equal(result.passed,output.kind==='functional' && output.value===9);
            assert.equal(result.revision,valid.sha256);
        } else {
            await assert.rejects(pending,expect);
        }
        assert.equal(reservations,1);
        assert.ok(checks>=2);
    }
    assert.equal(removed.length,1);
});

test('multi-file startup cancellation, revoked readiness and excess output wait for exact-name cleanup', async t=>{
    const {running,removed}=fakeWsl(t), f=fixture(), check=f.prepare();
    for(const action of ['startup','revoked','overflow','running','deadline']) {
        const controller=new AbortController();
        let revoked=false;
        if(action==='deadline') t.mock.timers.enable({apis:['setTimeout']});
        const pending=check(f.base,controller.signal,()=>{if(revoked) throw Error('Authority revoked');});
        const {child,name,inputs}=running.at(-1);
        const expected={startup:/cancelled.*withheld/i,revoked:/authorization expired/i,overflow:/output limit/i,
            running:/cancelled/i,deadline:/deadline exceeded/i}[action];
        const rejection=assert.rejects(pending,expected);
        if(action==='startup') controller.abort();
        if(action==='revoked') { revoked=true;child.stdout.write(ready); }
        if(action==='overflow') { child.stdout.write(ready);child.stderr.write(Buffer.alloc(8193)); }
        if(action==='running') { child.stdout.write(ready);controller.abort(); }
        if(action==='deadline') { child.stdout.write(ready);t.mock.timers.tick(15000); }
        await rejection;
        if(action==='deadline') t.mock.timers.reset();
        assert.equal(removed.at(-1),name);
        assert.equal(inputs.length,['startup','revoked'].includes(action)?0:1);
    }
});

const live = process.env.FRAMER_TEST_MULTIFILE_PODMAN==='1' && process.platform==='win32';
const liveOptions = {skip:!live,timeout:45000};
const invoke=promisify(children.execFile);
const hanging='module.exports = async () => { await new Promise(resolve => setInterval(resolve,60000)); };';

test('multi-file live: fixed containment and acceptance',liveOptions,async t=>{
    t.diagnostic('profile-sha256='+multiPodmanProfileSha256);
    const f=fixture(), check=f.prepare(), signal=AbortSignal.timeout(30000);
    await assertMultiPodmanRootless(signal);
    assert.equal((await check(f.base,signal,()=>{})).passed,false);
    assert.equal((await check(f.snapshot('module.exports = ;'),signal,()=>{})).feedback,'Pinned Node syntax validation failed.');
    const fixed=f.snapshot("module.exports = x => require('./created.cjs')(x);",undefined,
        [entry(creation,'module.exports = x => 3*x;')]);
    assert.equal((await check(fixed,signal,()=>{})).passed,true);
    const independent=prepareMultiPodmanCheck(f.base,f.scope,f.independent.path,f.independent.sha256);
    assert.equal((await independent(fixed,signal,()=>{})).passed,true);
    const containment=fixture({expected:[true,true,true,true,true,true,true,true]});
    const probe=[
        "module.exports = () => [process.getuid()===1000,process.getgid()===1000,",
        "!process.permission.has('child'),!process.permission.has('fs.write',process.cwd()),",
        "!process.permission.has('fs.read','/etc/passwd'),Object.keys(process.env).length===0,",
        "Object.values(process.getBuiltinModule('node:os').networkInterfaces()).flat().every(n=>n.internal),",
        "(()=>{try{require('node:child_process');return false;}catch{return true;}})()];",
    ].join('\n');
    assert.equal((await containment.prepare()(containment.snapshot(undefined,probe),signal,()=>{})).passed,true);
    t.diagnostic('probes=baseline,syntax,candidate,independent,uid,gid,child-permission,write-permission,outside-read,empty-env,network,dependency-gate');
});

async function observedInvocation(t) {
    const wsl=path.join(process.env.SystemRoot,'System32','wsl.exe');
    const controller=new AbortController();
    const spawn=children.spawn;
    const invocation={controller,released:false,name:undefined};
    const exists=async()=>{
        assert.match(invocation.name,/^framer-[a-f0-9-]{36}$/);
        try {
            await invoke(wsl,['-d','Ubuntu','--exec','/usr/bin/podman','container','exists',invocation.name],
                {timeout:3000,maxBuffer:8192,windowsHide:true});
            return true;
        } catch (error) {
            if(error.code===1 && String(error.stdout??'').trim()==='' && String(error.stderr??'').trim()==='') return false;
            throw error;
        }
    };
    t.mock.method(children,'spawn',(file,args,options)=>{
        const child=spawn(file,args,options);
        if(file===wsl && args[4]==='run') {
            assert.equal(invocation.name,undefined);
            invocation.name=args[args.indexOf('--name')+1];
            const end=child.stdin.end.bind(child.stdin);
            child.stdin.end=(chunk,...rest)=>{
                if(chunk) invocation.released=true;
                return end(chunk,...rest);
            };
            if(invocation.cancelAtSpawn) controller.abort();
        }
        return child;
    });
    const inspect=async()=>{
        assert.match(invocation.name,/^framer-[a-f0-9-]{36}$/);
        const {stdout}=await invoke(wsl,['-d','Ubuntu','--exec','/usr/bin/podman','container','inspect',invocation.name],
            {timeout:3000,maxBuffer:65536,windowsHide:true});
        const records=JSON.parse(stdout);
        assert.equal(records.length,1);
        return records[0];
    };
    return {invocation,exists,inspect};
}

test('multi-file live: output and timeout limits',liveOptions,async t=>{
    const f=fixture(), check=f.prepare();
    await assert.rejects(check(f.snapshot(undefined,"module.exports = () => 'x'.repeat(12000);"),
        AbortSignal.timeout(16000),()=>{}),/output limit/i);
    const {invocation,exists}=await observedInvocation(t);
    const started=performance.now();
    await assert.rejects(check(f.snapshot(undefined,hanging),invocation.controller.signal,()=>{}),
        /normal result|deadline exceeded/i);
    const elapsedMs=Math.round(performance.now()-started);
    assert.ok(invocation.released && elapsedMs>=7500 && elapsedMs<=17500);
    assert.equal(await exists(),false);
    t.diagnostic('probes=output-overflow,container-timeout exact-container='+invocation.name+' absent=true elapsed-ms='+elapsedMs);
});

test('multi-file live: exact-name running cancellation',liveOptions,async t=>{
    const f=fixture(), {invocation,exists,inspect}=await observedInvocation(t);
    const pending=f.prepare()(f.snapshot(undefined,hanging),invocation.controller.signal,()=>{}).catch(error=>error);
    let started;
    try {
        const deadline=performance.now()+5000;
        while(performance.now()<deadline && (!invocation.released || !(await exists()))) await delay(50);
        assert.equal(invocation.released,true);
        assert.equal(await exists(),true);
        const {HostConfig,Mounts}=await inspect();
        assert.equal(HostConfig.Memory,512*1024*1024);
        assert.equal(HostConfig.PidsLimit,64);
        assert.ok(Number(HostConfig.NanoCpus)===1e9 ||
            (Number(HostConfig.CpuPeriod)>0 && Number(HostConfig.CpuQuota)===Number(HostConfig.CpuPeriod)));
        assert.equal(HostConfig.ReadonlyRootfs,true);
        assert.equal(HostConfig.NetworkMode,'none');
        assert.ok((Mounts??[]).every(mount=>mount.Type==='tmpfs' && mount.Destination==='/tmp'));
        t.diagnostic('observed=readonly-root,network-none,512MiB,64-pids,one-cpu,no-host-mounts');
        started=performance.now();
    } finally {
        invocation.controller.abort();
        await pending;
    }
    assert.match((await pending)?.message??'',/cancelled/i);
    assert.equal(await exists(),false);
    const elapsedMs=Math.round(performance.now()-started);
    assert.ok(elapsedMs<2500,'The exact running container must disappear within 2500 ms.');
    t.diagnostic('probe=running-cancellation exact-container='+invocation.name+' absent=true elapsed-ms='+elapsedMs);
});

test('multi-file live: exact-name startup cancellation',liveOptions,async t=>{
    const f=fixture(), {invocation,exists}=await observedInvocation(t);
    invocation.cancelAtSpawn=true;
    await assert.rejects(f.prepare()(f.snapshot(undefined,hanging),invocation.controller.signal,()=>{}),/cancelled.*withheld/i);
    assert.equal(invocation.released,false);
    // Observe through the fallback window for a startup that races initial removal.
    const deadline=performance.now()+10500;
    let observedLate=false;
    while(performance.now()<deadline) {
        if(await exists()) observedLate=true;
        await delay(200);
    }
    assert.equal(await exists(),false);
    t.diagnostic('probe=startup-cancellation exact-container='+invocation.name+' absent=true candidate-input=false observed-late='+observedLate);
});
