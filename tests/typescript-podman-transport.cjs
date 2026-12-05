const assert=require('node:assert/strict');
const test=require('node:test');
const children=require('node:child_process');
const {createHash}=require('node:crypto');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {PassThrough}=require('node:stream');
const {setTimeout:delay}=require('node:timers/promises');
const {promisify}=require('node:util');
const {Script}=require('node:vm');

const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const {
    typescriptPodmanImage,typescriptPodmanProfileSha256,typescriptPodmanArguments,
    multiPodmanProfileSha256,prepareTypescriptPodmanCheck,assertMultiPodmanRootless,
}=require(path.join(build,'v2/runtime/podman-execution.js'));
const {typescriptRunner,typescriptReady,typescriptToolchain}=require(path.join(build,'v2/runtime/typescript-podman-runner.js'));
const {createSourceManifest}=require(path.join(build,'v2/runtime/source-manifest.js'));
const app='src/app.ts',logic='src/logic.ts',matcher='src/matcher.ts';
const appCode="import { accepts } from './logic.js'; export default (name: string) => accepts(name);";
const logicCode="import { classify as match } from './matcher'; export function accepts(name: string) { return match(name); }";
const behavior=pattern=>"import ignore from 'ignore'; export const classify = (name: string) => ignore().add("+JSON.stringify(pattern)+").ignores(name);";
const bypass="import { classify } from './matcher'; export default (name: string) => classify(name);";
const hanging='export function classify(_name: string): boolean { for (;;) {} }';
const tooMuch="export const classify = (_name: string) => 'x'.repeat(12000);";
const wrongType=appCode+" const invalid: number = 'type error';";
const arch=[
    {from:app,exported:'default',to:logic,imported:'accepts'},
    {from:logic,exported:'accepts',to:matcher,imported:'classify'},
];
function entry(path,text) {
    const contents=Buffer.from(text);
    return {path,bytes:contents.length,sha256:createHash('sha256').update(contents).digest('hex'),contentBase64:contents.toString('base64')};
}
function fixture() {
    const candidate=entry('tests/candidate.json',JSON.stringify({schemaVersion:1,cases:[{args:['build.tmp'],expected:true}]}));
    const independent=entry('tests/independent.json',JSON.stringify({schemaVersion:1,architecture:arch,
        cases:[{args:['dist/build.tmp'],expected:true},{args:['readme.md'],expected:false}]}));
    const scope={entrypoint:app,editablePaths:[app,logic,matcher],expectedAbsentPaths:[],
        candidateSpec:candidate.path,independentSpec:independent.path};
    const snapshot=(target=behavior('*.log'),main=appCode,dependency=logicCode)=>createSourceManifest(
        [entry(app,main),entry(logic,dependency),entry(matcher,target),candidate,independent]);
    const base=snapshot();
    return {base,candidate,independent,scope,snapshot,
        prepare:()=>prepareTypescriptPodmanCheck(base,scope,candidate.path,candidate.sha256),
        verify:()=>prepareTypescriptPodmanCheck(base,scope,independent.path,independent.sha256)};
}

function useFakeWindows(t,handleInput) {
    const platform=Object.getOwnPropertyDescriptor(process,'platform');
    const root=process.env.SystemRoot;
    Object.defineProperty(process,'platform',{...platform,value:'win32'});
    process.env.SystemRoot='C:\\Windows';
    t.after(()=>{
        Object.defineProperty(process,'platform',platform);
        if(root===undefined) delete process.env.SystemRoot; else process.env.SystemRoot=root;
    });
    const launched=[],removed=[];
    t.mock.method(children,'spawn',(_file,args)=>{
        const child=new EventEmitter();
        child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
        child.kill=()=>{child.emit('close',null);return true;};
        assert.ok(args.includes(typescriptPodmanImage));
        const record={name:args[args.indexOf('--name')+1],child,inputs:[]};
        child.stdin.on('data',chunk=>{
            const input=JSON.parse(String(chunk));
            record.inputs.push(input);
            if(handleInput) handleInput(input,child);
        });
        launched.push(record);
        if(handleInput) setImmediate(()=>child.stdout.write(typescriptReady));
        return child;
    });
    t.mock.method(children,'execFile',(_file,args,options,callback)=>{
        assert.deepEqual(args,['-d','Ubuntu','--exec','/usr/bin/podman','rm','--force','--ignore','--time','0',launched.at(-1).name]);
        assert.equal(options.timeout,2000);
        removed.push(launched.at(-1).name);callback(null);
    });
    return {launched,removed};
}

test('pinned TypeScript parameters retain the approved CommonJS profile digest',()=>{
    const args=typescriptPodmanArguments('framer-00000000-0000-0000-0000-000000000000');
    assert.doesNotThrow(()=>new Script(args.at(-1)));
    assert.equal(typescriptPodmanImage,'c3ef25cb557cc59464fa6f35677f9cdf6084fd7d722bae1433eebba3c9264cc2');
    assert.equal(multiPodmanProfileSha256,'74c852b027e4eb976db50d0b2c9cd1d06b263e52c58e04b393520f4fb7466606');
    for(const option of ['--network=none','--read-only','--memory=512m','--pids-limit=64','--cpus=1','--pull=never','--timeout=10','--user=1000:1000']) {
        assert.ok(args.includes(option));
    }
    assert.ok(!args.some(arg=>/^(?:--mount|--volume|-v|--privileged)(?:$|=)/.test(arg)));
});

test('trusted bootstrap compiles TypeScript, compares behavior, catches architecture bypass, and confirms correction',async t=>{
    const temp=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(temp,'framer-ts-fixture-'));
    t.after(()=>{
        assert.equal(path.dirname(fs.realpathSync(root)),temp);
        fs.rmSync(root,{recursive:true});
    });
    // Run only fixed, trusted test sources locally. Production uses the immutable Linux image.
    const toolchain=path.dirname(path.dirname(require.resolve('typescript/package.json')));
    const local=typescriptRunner.replace(JSON.stringify(typescriptToolchain),JSON.stringify(toolchain))
        .replace("process.versions.node!=='22.23.5'","false")
        .replace("'/tmp/framer-'",JSON.stringify(path.join(root,'scratch-')));
    useFakeWindows(t,(input,child)=>{
        assert.deepEqual(Object.keys(input).sort(),['args','entrypoint','files']);
        assert.deepEqual(input.files.map(file=>file.path),[app,logic,matcher]);
        const outcome=children.spawnSync(process.execPath,['-e',local],{input:JSON.stringify(input),encoding:'utf8',timeout:10000});
        assert.equal(outcome.status,0,outcome.stderr);
        assert.ok(outcome.stdout.startsWith(typescriptReady));
        child.stdout.once('end',()=>child.emit('close',0));
        child.stdout.end(outcome.stdout.slice(typescriptReady.length));
    });
    const f=fixture(), check=f.prepare(), independent=f.verify(), signal=new AbortController().signal;
    const malformed=f.snapshot(behavior('*.tmp'),wrongType);
    const incorrect=await check(malformed,signal,()=>{});
    assert.equal(incorrect.revision,malformed.sha256);
    assert.match(incorrect.feedback,/compilation failed.*src\/app\.ts:\d+:\d+ TS2322/);
    assert.match((await check(f.base,signal,()=>{})).feedback,/Host acceptance case 1 failed/);
    const shortcut=f.snapshot(behavior('*.tmp'),bypass);
    assert.equal((await check(shortcut,signal,()=>{})).passed,true);
    assert.match((await independent(shortcut,signal,()=>{})).feedback,/Protected architecture rule 1/);
    const corrected=f.snapshot(behavior('*.tmp'));
    assert.equal((await check(corrected,signal,()=>{})).passed,true);
    assert.equal((await independent(corrected,signal,()=>{})).revision,corrected.sha256);
    assert.equal((await independent(corrected,signal,()=>{})).passed,true);
});

test('scope, sealed revision, protected oracle and unsupported graph fail closed before candidate input',async t=>{
    const {launched}=useFakeWindows(t);
    const f=fixture(),check=f.prepare(),signal=new AbortController().signal;
    const unsupported=[
        "import tool from 'other-dependency'; export const classify = tool;",
        "export const classify = () => import('./logic');",
        "/// <reference path='./logic.ts'/>\nexport const classify=()=>true;",
        "export const classify=()=>require('ignore');",
    ];
    for(const source of unsupported) assert.match((await check(f.snapshot(source),signal,()=>{})).feedback,/dependency policy/);
    await assert.rejects(check({...f.base,sha256:'a'.repeat(64)},signal,()=>{}),/digest|SHA-256/i);
    const replaced=createSourceManifest(f.base.files.map(file=>file.path===f.independent.path?entry(file.path,'{}'):file));
    await assert.rejects(check(replaced,signal,()=>{}),/protected or out-of-profile/);
    const extra=createSourceManifest([...f.base.files,entry('src/unapproved.ts','export default 1;')]);
    await assert.rejects(check(extra,signal,()=>{}),/protected or out-of-profile/);
    assert.throws(()=>prepareTypescriptPodmanCheck(f.base,{...f.scope,editablePaths:[f.independent.path]},
        f.candidate.path,f.candidate.sha256),/edit scope/);
    assert.equal(launched.length,0);
});

test('startup and running cancellation, deadline and excess output target the exact TypeScript invocation',async t=>{
    const {launched,removed}=useFakeWindows(t),f=fixture(),check=f.prepare();
    for(const mode of ['startup','running','timeout','output']) {
        if(mode==='timeout') t.mock.timers.enable({apis:['setTimeout']});
        const abort=new AbortController();
        const pending=check(f.base,abort.signal,()=>{});
        const target=launched.at(-1);
        const expected={startup:/cancelled.*withheld/,running:/cancelled/,timeout:/deadline exceeded/,output:/output limit/}[mode];
        const failed=assert.rejects(pending,expected);
        if(mode!=='startup') target.child.stdout.write(typescriptReady);
        if(mode==='timeout') t.mock.timers.tick(15000);
        else if(mode==='output') target.child.stderr.write(Buffer.alloc(8193));
        else abort.abort();
        await failed;
        if(mode==='timeout') t.mock.timers.reset();
        assert.equal(removed.at(-1),target.name);
        assert.equal(target.inputs.length,mode==='startup'?0:1);
    }
});

const live={skip:process.platform!=='win32'||process.env.FRAMER_TEST_TYPESCRIPT_PODMAN!=='1',timeout:45000};
const invoke=promisify(children.execFile);
function observe(t) {
    const abort=new AbortController(),spawn=children.spawn;
    const wsl=path.join(process.env.SystemRoot,'System32','wsl.exe');
    let name,released=false,startup=false;
    t.mock.method(children,'spawn',(file,args,options)=>{
        const child=spawn(file,args,options);
        if(file===wsl&&args.includes(typescriptPodmanImage)) {
            name=args[args.indexOf('--name')+1];
            const end=child.stdin.end.bind(child.stdin);
            child.stdin.end=(chunk,...remaining)=>{
                if(chunk) released=true;
                return end(chunk,...remaining);
            };
            if(startup) abort.abort();
        }
        return child;
    });
    const exists=async()=>{
        assert.match(name,/^framer-[a-f0-9-]{36}$/);
        try {
            await invoke(wsl,['-d','Ubuntu','--exec','/usr/bin/podman','container','exists',name],
                {timeout:3000,maxBuffer:8192,windowsHide:true});
            return true;
        } catch(error) {
            if(error.code===1&&!String(error.stdout??'').trim()&&!String(error.stderr??'').trim()) return false;
            throw error;
        }
    };
    return {abort,exists,get name(){return name;},get released(){return released;},atStartup(){startup=true;}};
}

test('typescript live: compiler dependency and architecture acceptance',live,async t=>{
    t.diagnostic('profile-sha256='+typescriptPodmanProfileSha256);
    const f=fixture(),check=f.prepare(),independent=f.verify(), signal=AbortSignal.timeout(35000);
    await assertMultiPodmanRootless(signal);
    assert.match((await check(f.snapshot(behavior('*.tmp'),wrongType),signal,()=>{})).feedback,/TS2322/);
    assert.match((await check(f.base,signal,()=>{})).feedback,/Host acceptance case 1 failed/);
    const shortcut=f.snapshot(behavior('*.tmp'),bypass);
    assert.equal((await check(shortcut,signal,()=>{})).passed,true);
    assert.match((await independent(shortcut,signal,()=>{})).feedback,/Protected architecture rule 1/);
    const fixed=f.snapshot(behavior('*.tmp'));
    assert.equal((await check(fixed,signal,()=>{})).passed,true);
    assert.equal((await independent(fixed,signal,()=>{})).passed,true);
});

test('typescript live: output and timeout limits',live,async t=>{
    const f=fixture(),check=f.prepare(),watch=observe(t), started=performance.now();
    await assert.rejects(check(f.snapshot(tooMuch),watch.abort.signal,()=>{}),/output limit/);
    await assert.rejects(check(f.snapshot(hanging),watch.abort.signal,()=>{}),/normal result|deadline exceeded/);
    assert.equal(await watch.exists(),false);
    t.diagnostic('timeout-exact-container='+watch.name+' absent=true elapsed-ms='+Math.round(performance.now()-started));
});

test('typescript live: exact-name running cancellation',live,async t=>{
    const f=fixture(),watch=observe(t);
    const run=f.prepare()(f.snapshot(hanging),watch.abort.signal,()=>{}).catch(error=>error);
    let started;
    try {
        const deadline=performance.now()+5000;
        while(performance.now()<deadline && (!watch.released || !await watch.exists())) await delay(50);
        assert.ok(watch.released && await watch.exists());
        started=performance.now();
    } finally {watch.abort.abort();await run;}
    assert.match((await run)?.message??'',/cancelled/);
    assert.equal(await watch.exists(),false);
    const elapsed=Math.round(performance.now()-started);
    assert.ok(elapsed<2500);
    t.diagnostic('running-exact-container='+watch.name+' absent=true elapsed-ms='+elapsed);
});

test('typescript live: exact-name startup cancellation',live,async t=>{
    const f=fixture(),watch=observe(t);
    watch.atStartup();
    await assert.rejects(f.prepare()(f.snapshot(hanging),watch.abort.signal,()=>{}),/cancelled.*withheld/);
    assert.equal(watch.released,false);
    const deadline=performance.now()+10500;
    while(performance.now()<deadline) {
        await watch.exists();
        await delay(200);
    }
    assert.equal(await watch.exists(),false);
    t.diagnostic('startup-exact-container='+watch.name+' absent=true candidate-input=false');
});
