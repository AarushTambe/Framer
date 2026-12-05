const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

const enabled = process.env.FRAMER_TEST_CHATLEDGER && process.env.FRAMER_TEST_PRIOR_WORKSPACE;
const root = path.resolve(__dirname,'..');
const selected = 'scripts/check-local-release.cjs';
const evidence = path.join(root,'docs/ai/evidence/product-loop-002');
const build = process.env.FRAMER_TEST_BUILD ?? path.join(root,'dist');
const {captureSources} = require(path.join(build,'v2/runtime/source-manifest.js'));
const priorFinding = 'Preflight reports declaration drift and missing packages independently.';

test('operator-assisted workspace resumes the latest reviewed source and project knowledge after both services stop', {
    skip: !enabled && 'Requires explicitly selected prior real workspace and disposable ChatLedger', timeout: 150000,
}, async t => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const fixture = fs.mkdtempSync(path.join(parent,'framer-assisted-restart-test-'));
    const preview = fs.mkdtempSync(path.join(parent,'framer-assisted-preview-'));
    const source = path.join(fixture,'source');
    const candidate = path.join(fixture,'candidate');
    for(const dir of [source,candidate]) fs.mkdirSync(path.join(dir,'scripts'),{recursive:true});
    fs.copyFileSync(path.join(process.env.FRAMER_TEST_PRIOR_WORKSPACE,selected),path.join(source,selected));
    fs.copyFileSync(path.join(root,'package.json'),path.join(source,'package.json'));
    const manifest = JSON.parse(fs.readFileSync(path.join(evidence,'integrated-manifest.json'),'utf8'));
    const changed = manifest.files.find(file=>file.path===selected);
    const bytes = Buffer.from(changed.contentBase64,'base64');
    assert.equal(createHash('sha256').update(bytes).digest('hex'),changed.sha256);
    fs.writeFileSync(path.join(candidate,selected),bytes);
    const replacement=captureSources(candidate,[selected]);
    const env={...process.env,FRAMER_PLAN_CONTROL_TOKEN:randomBytes(32).toString('base64url'),
        CHATLEDGER_LOCAL_TOKEN:randomBytes(32).toString('base64url'),
        FRAMER_PLAN_APPROVAL_KEY:randomBytes(32).toString('hex'),FRAMER_ASSISTED_PREVIEW_KEY:randomBytes(32).toString('hex')};
    let app;
    const restored=new Set();
    t.after(async()=>{
        if(app)await app.stop();
        for(const workspace of restored) if(fs.existsSync(workspace)&&path.dirname(fs.realpathSync.native(workspace))===parent&&
            path.basename(workspace).startsWith('framer-restore-')) fs.rmSync(workspace,{recursive:true});
        for(const folder of [fixture,preview]) {
            assert.equal(path.dirname(fs.realpathSync.native(folder)),parent);
            fs.rmSync(folder,{recursive:true});
        }
    });
    async function start() {
        const child=spawn(process.execPath,[path.join(root,'scripts/start-local-assisted.cjs'),'--chatledger',process.env.FRAMER_TEST_CHATLEDGER,
            '--repo',source,'--source',selected,'--source','package.json','--allow-edit',selected,'--operator-verification','--preview-state',preview],
            {cwd:root,env,stdio:['ignore','pipe','inherit','ipc'],windowsHide:true});
        const exited=once(child,'exit');
        const lines=readline.createInterface({input:child.stdout});
        let scope;
        for await(const line of lines) if(line.startsWith('{')) {scope=JSON.parse(line);break;}
        assert.ok(scope?.planner,'Restartable disposable launcher did not emit a planner URL.');
        async function request(url,token,body,status=200) {
            const response=await fetch(url,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,
                'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(8000)});
            assert.equal(response.status,status,await response.clone().text());
            return response.json();
        }
        return {scope,api:(route,body,status)=>request(scope.planner+'api/'+route,env.FRAMER_PLAN_CONTROL_TOKEN,body,status),
            ledger:(route,body,status)=>request(new URL(scope.projects).origin+route,env.CHATLEDGER_LOCAL_TOKEN,body,status),
            async stop(){child.stdout.resume();if(child.connected)child.send('stop-assisted-fixture');const [code]=await exited;assert.equal(code,0);}};
    }
    app=await start();
    const original=app.scope;
    const {task}=await app.ledger('/api/tasks',{projectId:original.projectId,title:priorFinding},201);
    const draft=await app.api('intake',{requirement:'Retain both dependency preflight diagnostics',criteria:['Preserve both diagnostics.']});
    const proposal={schemaVersion:1,tasks:[{id:'review',summary:'Review the isolated preflight contribution',dependsOn:[],acceptanceCriteria:[0]}]};
    const reviewed=await app.api('review',{packetSha256:draft.packetSha256,proposal});
    const review={packetSha256:draft.packetSha256,proposalSha256:reviewed.proposalSha256};
    const approval=await app.api('approve',{...review,mode:'assisted'});
    const dispatched=await app.api('dispatch',{...review,approval});
    const scope={runId:dispatched.runId,packetSha256:draft.packetSha256};
    await app.stop();
    app=await start();
    assert.equal((await app.api('recover',scope)).handoffAvailable,true);
    assert.deepEqual(await app.api('handoff',scope),dispatched.bundle);
    const imported=await app.api('import',{...scope,replacement,expectedReplacementSha256:replacement.sha256,surface:'codex'});
    restored.add(imported.workspace);
    fs.copyFileSync(path.join(evidence,'acceptance.cjs'),path.join(fixture,'acceptance.cjs'));
    const check=spawnSync(process.execPath,[path.join(fixture,'acceptance.cjs'),imported.workspace],{encoding:'utf8',timeout:15000});
    assert.equal(check.status,0,check.stdout+check.stderr);
    await app.api('checkpoint',scope);
    const published=await app.api('publish',{...scope,operatorOutcome:'completed'});
    await app.stop();
    app=await start();
    for(const key of ['projectId','taskId','repositoryId']) assert.equal(app.scope[key],original[key]);
    assert.equal(await app.api('latest',{}).then(result=>result.runId),scope.runId);
    const recovered=await app.api('recover',scope);
    restored.add(recovered.workspace);
    assert.deepEqual(recovered.replacedPaths,[selected]);
    assert.equal(recovered.integratedRevision,imported.sha256);
    assert.equal(recovered.artifactSha256,imported.handoff.artifactSha256);
    assert.equal(recovered.publicationState,'published');
    assert.equal(recovered.operatorOutcome,'completed');
    assert.equal(recovered.continuationEnabled,true);
    assert.equal((await app.api('publish',scope)).selectionId,published.selectionId);
    const retained=await app.ledger('/framer/v1/projects/'+original.projectId+'/tasks/'+original.taskId+'/run-evidence');
    assert.equal(retained.evidence.length,1);
    const requirement='Explain the next preflight remediation';
    const criteria=['Reuse the recorded diagnostic behavior.'];
    let follow;
    if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
        const {chromium}=require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
        const browser=await chromium.launch({executablePath:process.env.CHATLEDGER_TEST_BROWSER,chromiumSandbox:true});
        try {
            const page=await browser.newPage();
            await page.goto(app.scope.planner);
            await page.getByLabel('Plan control token').fill(env.FRAMER_PLAN_CONTROL_TOKEN);
            const recoveredResponse=page.waitForResponse(r=>r.url()===app.scope.planner+'api/recover');
            await page.getByRole('button',{name:'Resume latest assisted run'}).click();
            const resumed=await (await recoveredResponse).json();
            if(resumed.workspace)restored.add(resumed.workspace);
            assert.equal(await page.locator('#export-source').textContent(),draft.sourceRevision);
            assert.equal(await page.locator('#export-packet').textContent(),scope.packetSha256);
            assert.equal(await page.locator('#export-proposal').textContent(),review.proposalSha256);
            const integratedSummary=await page.locator('#import-result').textContent();
            for(const value of [selected,imported.sha256,imported.handoff.artifactSha256]) assert.ok(integratedSummary.includes(value));
            assert.match(await page.locator('#publication-state').textContent(),/were published to ChatLedger/);
            await page.getByRole('button',{name:'Use integrated source for next task'}).click();
            await page.getByLabel('Requirement',{exact:true}).fill(requirement);
            await page.getByLabel('Explicit acceptance criteria').fill(criteria[0]);
            const following=page.waitForResponse(r=>r.url()===app.scope.planner+'api/intake');
            await page.getByRole('button',{name:'Retrieve context and seal packet'}).click();
            follow=await (await following).json();
        } finally {await browser.close();}
    } else follow=await app.api('intake',{requirement,criteria,continueFrom:scope});
    assert.equal(follow.sourceRevision,imported.sha256);
    const packet=await app.api('packet',{packetSha256:follow.packetSha256});
    assert.ok(packet.implementationPacket.persistentProjectState.chatLedger.tasks.items.some(item=>item.id===task.id&&item.title===priorFinding));
});
