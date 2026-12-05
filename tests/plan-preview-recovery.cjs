const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const readline=require('node:readline');
const test=require('node:test');

const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const cli=path.join(build,'cli/index.js');
const {captureSources}=require(path.join(build,'v2/runtime/source-manifest.js'));

async function interruptImport() {
    const {PlanSession}=require(path.join(build,'v2/runtime/plan-session.js'));
    const {AssistedArtifactStore}=require(path.join(build,'v2/runtime/assisted-artifacts.js'));
    const Database=require('better-sqlite3');
    const {root,base,projectId,upload}=JSON.parse(fs.readFileSync(0,'utf8'));
    const database=new Database(path.join(root,'assisted.sqlite'));
    const artifacts=new AssistedArtifactStore(root);
    const {digest}=database.prepare('SELECT digest FROM assisted_run_artifact_v1 WHERE run=?').get(upload.runId);
    const {scope}=JSON.parse(artifacts.read(digest).toString());
    const session=new PlanSession(base,['catalog.json','checks.json'],process.env.FRAMER_PLAN_APPROVAL_KEY,projectId,{
        database,artifacts,ownerId:scope.ownerId,authorizationKey:process.env.FRAMER_ASSISTED_PREVIEW_KEY});
    await session.withAssistedImport(upload.runId,upload.packetSha256,()=>{
        fs.writeSync(process.stdout.fd,'import intent committed\n');
        process.kill(process.pid,'SIGKILL');
        throw new Error('Fixture survived termination.');
    },upload);
}

if(process.argv[2]==='--interrupt-import') interruptImport().catch(error=>{console.error(error.message);process.exitCode=1;});
else test('disposable preview recovers a dispatched and an integrated run after abrupt process death',{timeout:90000},async t=>{
    const parent=fs.realpathSync.native(os.tmpdir());
    const root=fs.mkdtempSync(path.join(parent,'framer-assisted-preview-'));
    const base=path.join(root,'base');
    fs.mkdirSync(base);
    const env={...process.env,FRAMER_ASSISTED_PREVIEW_KEY:randomBytes(32).toString('hex'),
        FRAMER_PLAN_APPROVAL_KEY:randomBytes(32).toString('hex'),FRAMER_PLAN_CONTROL_TOKEN:randomBytes(32).toString('base64url')};
    const source=path.join(base,'catalog.json');
    fs.writeFileSync(source,'{"archive":"Old"}');
    fs.writeFileSync(path.join(base,'checks.json'),'{"schemaVersion":1,"checks":[{"path":"catalog.json","key":"archive","equals":"New"}]}');
    const candidate=path.join(root,'candidate');
    fs.mkdirSync(candidate);
    fs.writeFileSync(path.join(candidate,'catalog.json'),'{"archive":"New"}');
    const replacement=captureSources(candidate,['catalog.json']);
    let server;
    let stopLedger;
    const workspaces=new Set();
    t.after(async()=>{
        if(server)await server.stop();
        if(stopLedger)await stopLedger();
        for(const workspace of workspaces) if(path.dirname(fs.realpathSync.native(workspace))===parent &&
            path.basename(workspace).startsWith('framer-restore-')) fs.rmSync(workspace,{recursive:true});
        assert.equal(path.dirname(root),parent);
        fs.rmSync(root,{recursive:true});
    });
    let target;
    if (process.env.FRAMER_TEST_CHATLEDGER) {
        env.CHATLEDGER_LOCAL_TOKEN=randomBytes(32).toString('base64url');
        const launcher=spawn(process.execPath,[path.resolve(__dirname,'../scripts/start-local-assisted.cjs'),'--chatledger',
            process.env.FRAMER_TEST_CHATLEDGER,'--repo',base,'--source','catalog.json','--source','checks.json','--allow-edit','catalog.json'],
            {cwd:base,env,stdio:['ignore','pipe','inherit','ipc'],windowsHide:true});
        const exit=once(launcher,'exit');
        stopLedger=async()=>{
            launcher.stdout.resume();
            if(launcher.connected)launcher.send('stop-assisted-fixture');
            const [code]=await exit;
            assert.equal(code,0);
        };
        const output=readline.createInterface({input:launcher.stdout});
        for await(const line of output) if(line.startsWith('{"mode":')) {target=JSON.parse(line);break;}
        assert.equal(target?.mode,'disposable-assisted');
        env.CHATLEDGER_ORIGIN=new URL(target.projects).origin;
    }
    async function start() {
        const args=[cli,'plan-control','catalog.json','checks.json','--allow-edit','catalog.json',
            '--acceptance-json','checks.json','--preview-state',root];
        if(target)args.push('--chatledger-project',target.projectId,'--evidence-task',target.taskId,
            '--observation-repository',target.repositoryId,'--chatledger-navigation-origin',env.CHATLEDGER_ORIGIN);
        const child=spawn(process.execPath,args,{cwd:base,env,stdio:['ignore','pipe','pipe'],windowsHide:true});
        const done=once(child,'close');
        let errors='';
        child.stderr.on('data',chunk=>{errors+=chunk;});
        const output=readline.createInterface({input:child.stdout});
        const [line]=await Promise.race([once(output,'line'),done.then(()=>{throw new Error(errors||'Planner exited.');})]);
        const ready=JSON.parse(line);
        assert.equal(ready.persistence,'disposable-preview');
        return {
            url:ready.url,
            async stop(){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL'); await done;output.close();},
            async request(route,body,code=200,token=env.FRAMER_PLAN_CONTROL_TOKEN){
                const response=await fetch(ready.url+'api/'+route,{method:'POST',headers:{Authorization:'Bearer '+token,
                    'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
                assert.equal(response.status,code,route);
                return response.json();
            },
        };
    }
    server=await start();
    const {packetSha256}=await server.request('intake',{requirement:'Update the archive label',criteria:['Archive equals New']});
    const proposal={schemaVersion:1,tasks:[{id:'edit',summary:'Update the catalog',dependsOn:[],acceptanceCriteria:[0]}]};
    const {proposalSha256}=await server.request('review',{packetSha256,proposal});
    const approval=await server.request('approve',{packetSha256,proposalSha256,mode:'assisted'});
    const {runId}=await server.request('dispatch',{packetSha256,proposalSha256,approval});
    const scope={runId,packetSha256};
    await server.stop();
    server=await start();
    await server.request('recover',scope,401,randomBytes(32).toString('base64url'));
    assert.equal((await server.request('recover',scope)).status,'dispatched');
    const upload={...scope,replacement,expectedReplacementSha256:replacement.sha256,surface:'codex'};
    const imported=await server.request('import',upload);
    workspaces.add(imported.workspace);
    assert.equal(imported.launchingBaseline.passed,false);
    assert.equal(imported.acceptance.passed,true);
    await server.stop();
    server=await start();
    const recovered=await server.request('recover',scope);
    workspaces.add(recovered.workspace);
    assert.equal(recovered.status,'imported');
    assert.equal(fs.readFileSync(path.join(recovered.workspace,'catalog.json'),'utf8'),'{"archive":"New"}');
    if(process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
        const {chromium}=require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
        const browser=await chromium.launch({executablePath:process.env.CHATLEDGER_TEST_BROWSER,chromiumSandbox:true});
        try {
            const page=await browser.newPage();
            const response=page.waitForResponse(r=>r.url()===server.url+'api/recover');
            await page.goto(server.url);
            await page.getByLabel('Plan control token').fill(env.FRAMER_PLAN_CONTROL_TOKEN);
            await page.getByLabel('Dispatched run ID').fill(runId);
            await page.getByLabel('Dispatched packet SHA-256').fill(packetSha256);
            await page.getByRole('button',{name:'Recover assisted run'}).click();
            await page.getByRole('status').filter({hasText:'Recovered assisted run: imported'}).waitFor();
            workspaces.add((await (await response).json()).workspace);
        } finally {await browser.close();}
    }
    const replay=await server.request('import',upload);
    workspaces.add(replay.workspace);
    assert.equal(replay.sha256,imported.sha256);
    await server.request('import',{...upload,surface:'antigravity'},400);
    if(target) {
        const project='/framer/v1/projects/'+target.projectId;
        async function ledger(route,method='GET') {
            const response=await fetch(env.CHATLEDGER_ORIGIN+route,{method,headers:{Authorization:'Bearer '+env.CHATLEDGER_LOCAL_TOKEN},
                redirect:'error',signal:AbortSignal.timeout(5000)});
            assert.equal(response.status,200,route);
            return response.json();
        }
        const checkpoint=await ledger(project+'/checkpoints','POST');
        const first=await server.request('publish',scope);
        await server.stop();
        server=await start();
        assert.deepEqual(await server.request('publish',scope),first);
        const retained=await ledger(project+'/tasks/'+target.taskId+'/run-evidence');
        assert.equal(retained.evidence.length,1);
        assert.equal(retained.evidence[0].checkpointRevision,checkpoint.revision);
        assert.equal(retained.evidence[0].mode,'assisted-user-reported');
        assert.equal((await ledger(project+'/repositories/'+target.repositoryId+'/observations')).observations.length,1);
        t.diagnostic('Planner restarted independently of disposable ChatLedger and replayed one scoped publication.');
    }
    const second=await server.request('intake',{requirement:'Start a second catalog run',criteria:['Archive equals New']});
    const secondReview=await server.request('review',{packetSha256:second.packetSha256,proposal});
    const secondScope={packetSha256:second.packetSha256,proposalSha256:secondReview.proposalSha256};
    const secondApproval=await server.request('approve',{...secondScope,mode:'assisted'});
    const interrupted=await server.request('dispatch',{...secondScope,approval:secondApproval});
    const interruptedUpload={...upload,runId:interrupted.runId,packetSha256:second.packetSha256};
    const interruptedScope={runId:interrupted.runId,packetSha256:second.packetSha256};
    await server.stop();
    const crashEnv={...env};
    delete crashEnv.NODE_TEST_CONTEXT;
    const worker=spawn(process.execPath,[__filename,'--interrupt-import'],{env:crashEnv,stdio:['pipe','pipe','pipe'],windowsHide:true});
    const workerClosed=once(worker,'close');
    let output='',errors='';
    worker.stdout.on('data',chunk=>{output+=chunk;});
    worker.stderr.on('data',chunk=>{errors+=chunk;});
    worker.stdin.end(JSON.stringify({root,base,projectId:target?.projectId,upload:interruptedUpload}));
    const [code,signal]=await workerClosed;
    assert.equal(output.trim(),'import intent committed');
    assert.equal(errors,'');
    assert.ok(code===1||signal==='SIGKILL');
    await new Promise(resolve=>setTimeout(resolve,15100));
    server=await start();
    assert.equal((await server.request('recover',interruptedScope)).status,'import-ambiguous');
    await server.request('import',interruptedUpload,400);
    fs.writeFileSync(source,'{"archive":"Changed after dispatch"}');
    await server.request('recover',scope,409);
});
