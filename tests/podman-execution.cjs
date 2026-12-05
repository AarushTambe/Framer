const assert = require('node:assert/strict');
const test = require('node:test');
const {createHash}=require('node:crypto');
const path=require('node:path');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const {preparePodmanCheck,podmanArguments,podmanImage,podmanProfileSha256}=require(path.join(build,'v2/runtime/podman-execution.js'));
const {createSourceManifest}=require(path.join(build,'v2/runtime/source-manifest.js'));
const entry=(path,text)=>{const bytes=Buffer.from(text);return {path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),contentBase64:bytes.toString('base64')};};
const spec=entry('tests/acceptance.json',JSON.stringify({schemaVersion:1,cases:[{args:[2],expected:6}]}));
const snapshot=(code,oracle=spec)=>createSourceManifest([entry('src/metric.cjs',code),oracle]);
const base=snapshot('module.exports = x => x * 2;');
const fixed=snapshot('module.exports = x => x * 3;');
const prepare=()=>preparePodmanCheck(base,'src/metric.cjs',spec.path,spec.sha256);
test('pins the restricted invocation and rejects unpinned acceptance or protected input changes',async()=>{
    const args=podmanArguments('framer-00000000-0000-0000-0000-000000000000');
    assert.ok(args.includes(podmanImage)); assert.match(podmanProfileSha256,/^[a-f0-9]{64}$/);
    for(const flag of ['--network=none','--read-only','--cap-drop=ALL','--pull=never','--http-proxy=false','--user=1000:1000','--timeout=10'])assert.ok(args.includes(flag));
    assert.ok(!args.some(arg=>/^(?:--volume|--mount|-v)$/.test(arg)));
    assert.throws(()=>preparePodmanCheck(base,'src/metric.cjs',spec.path,'0'.repeat(64)),/pinned/);
    await assert.rejects(prepare()(snapshot('module.exports=x=>x',entry(spec.path,'{}')),new AbortController().signal,()=>{}),/protected/);
    await assert.rejects(prepare()(fixed,AbortSignal.abort(),()=>{}),/abort/i);
    await assert.rejects(prepare()(fixed,new AbortController().signal,()=>{throw Error('denied');}),/denied/);
});
test('live Windows transport: synthetic baseline fails and fixed function passes host oracle', {skip:process.env.FRAMER_TEST_PODMAN!=='1'},async()=>{
    const check=prepare();const signal=AbortSignal.timeout(45000);
    let admitted=0; const authorize=()=>{admitted++;}; // synthetic qualification only, not product authorization
    assert.equal((await check(base,signal,authorize)).passed,false);
    const result=await check(fixed,signal,authorize);
    assert.equal(result.passed,true);assert.equal(result.revision,fixed.sha256);assert.equal(admitted,6);
});

test('live cancellation: reject the result and observe the exact running container disappear', {
    skip:process.env.FRAMER_TEST_PODMAN!=='1' || process.platform!=='win32',timeout:30000,
},async()=>{
    const {execFile}=require('node:child_process');
    const {promisify}=require('node:util');
    const {setTimeout:delay}=require('node:timers/promises');
    const invoke=promisify(execFile);
    const wsl=path.join(process.env.SystemRoot,'System32','wsl.exe');
    const podman=async(...args)=>(await invoke(wsl,['-d','Ubuntu','--exec','/usr/bin/podman',...args],
        {timeout:3000,maxBuffer:16384,windowsHide:true})).stdout;
    const names=async(all=false)=>(await podman('ps',...(all?['-a']:[]),'--format','{{.Names}}')).trim().split(/\r?\n/)
        .filter(name=>/^framer-[a-f0-9-]{36}$/.test(name));
    const before=new Set(await names(true));
    const controller=new AbortController();
    const hanging=snapshot('module.exports = async () => { await new Promise(resolve => setInterval(resolve, 60000)); };');
    // Attach the rejection handler immediately, even while observing the remote process.
    const pending=prepare()(hanging,controller.signal,()=>{}).then(value=>({value}),error=>({error}));
    let target;
    try {
        const startup=performance.now()+5000;
        while(performance.now()<startup){
            const fresh=(await names()).filter(name=>!before.has(name));
            assert.ok(fresh.length<=1,'Run this qualification without concurrent Framer containers.');
            if(fresh.length===1){target=fresh[0];break;}
            await delay(100);
        }
        assert.ok(target,'Did not observe a newly running container before cancellation.');
        const cancelledAt=performance.now();
        controller.abort();
        const outcome=await pending;
        assert.match(outcome.error?.message??'',/cancelled|abort/i,'Cancellation must reject the result.');
        let absent=false;
        while(performance.now()-cancelledAt<2500){
            if(!(await names(true)).includes(target)){absent=true;break;}
            await delay(100);
        }
        assert.ok(absent && performance.now()-cancelledAt<2500,
            'Remote container was not observed removed within 2500 ms of cancellation.');
        console.log(JSON.stringify({qualification:'remote-cancellation',container:target,elapsedMs:Math.round(performance.now()-cancelledAt)}));
    } finally {
        controller.abort();
        await pending;
        // Test-owned cleanup only; never delete an unrelated container or prune globally.
        if(target) await podman('rm','--force','--ignore','--time','0',target);
    }
});

test('cancelled transport waits for bounded exact-name removal and reports cleanup failure', async t=>{
    const children=require('node:child_process');
    const {EventEmitter}=require('node:events');
    const {PassThrough}=require('node:stream');
    const originalRoot=process.env.SystemRoot;
    const platform=Object.getOwnPropertyDescriptor(process,'platform');
    Object.defineProperty(process,'platform',{...platform,value:'win32'});
    process.env.SystemRoot='C:\\Windows';
    t.after(()=>{
        Object.defineProperty(process,'platform',platform);
        if(originalRoot===undefined) delete process.env.SystemRoot; else process.env.SystemRoot=originalRoot;
    });
    let name, killed, completeRemoval;
    t.mock.method(children,'spawn',(_file,args)=>{
        name=args[args.indexOf('--name')+1];killed=false;
        const child=new EventEmitter();
        child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
        child.kill=()=>{killed=true;child.emit('close',null);return true;};
        return child;
    });
    t.mock.method(children,'execFile',(_file,args,options,callback)=>{
        assert.equal(killed,true);
        assert.deepEqual(args,['-d','Ubuntu','--exec','/usr/bin/podman','rm','--force','--ignore','--time','0',name]);
        assert.equal(options.timeout,2000);assert.equal(options.maxBuffer,8192);
        completeRemoval=callback;
    });
    for(const failure of [null,new Error('cleanup timeout')]) {
        const controller=new AbortController();
        let settled=false;
        const pending=prepare()(fixed,controller.signal,()=>{}).then(()=>assert.fail('Cancelled result accepted'),error=>{
            settled=true;return error;
        });
        controller.abort();
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(settled,false);
        completeRemoval(failure);
        const error=await pending;
        assert.match(error.message,/cancelled/);
        assert.equal(error.message.includes('cleanup could not be confirmed'),Boolean(failure));
    }
});
