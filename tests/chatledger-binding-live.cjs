const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { devNull, tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');

test('Framer reconnects and seals a canonical task against the ChatLedger release candidate', {
    timeout: process.env.FRAMER_BINDING_NATIVE_TAP ? 280000 : 60000, skip: !process.env.FRAMER_BINDING_FIXTURE_ROOT,
}, async t => {
    const chat = fs.realpathSync(process.env.FRAMER_BINDING_FIXTURE_ROOT);
    const build = fs.realpathSync(process.env.FRAMER_BINDING_FIXTURE_BUILD);
    const temp = fs.realpathSync(tmpdir());
    const data = fs.realpathSync(process.env.CHATLEDGER_TEST_DATA_DIR);
    assert.match(path.relative(temp, data), /^chatledger-postgres-fixture-[a-f0-9]{32}[\\/]data$/);
    const database = new URL(process.env.DATABASE_URL);
    assert.equal(database.hostname, '127.0.0.1');
    assert.equal(database.username, 'fixture');
    process.env.DOTENV_CONFIG_PATH = devNull;
    const moduleUrl = file => pathToFileURL(path.join(chat, 'services/api/src', file)).href;
    const db = await import(moduleUrl('db.ts'));
    const pool = db.pool ?? db.default.pool;
    t.after(() => pool.end());
    const actual = await pool.query('SHOW data_directory');
    assert.equal(fs.realpathSync(actual.rows[0].data_directory), data);
    const token = randomBytes(32).toString('base64url');
    process.env.CHATLEDGER_LOCAL_TOKEN = token;
    process.env.CHATLEDGER_OWNER_EMAIL = `framer-${randomUUID()}@fixture.invalid`;
    process.env.CHATLEDGER_OWNER_NAME = 'Framer fixture';
    await pool.query('INSERT INTO users(email, display_name) VALUES ($1, $2)',
        [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME]);
    const imported = await import(moduleUrl('server.ts'));
    const app = typeof imported.default.listen === 'function' ? imported.default : imported.default.default;
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    process.env.CHATLEDGER_ORIGIN=origin;
    async function call(route, body, operationKey=randomUUID()) {
        const response = await fetch(origin + '/framer/v1' + route, {
            method: body ? 'POST' : 'GET',
            headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': operationKey},
            body: body ? JSON.stringify(body) : undefined,
        });
        const json = await response.json();
        assert.ok(response.ok, `${route}: ${response.status} ${JSON.stringify(json)}`);
        return json;
    }
    const {project} = await call('/projects', {name:'Framer binding fixture'});
    const scope = `/projects/${project.id}`;
    const criterion = 'Return true for an ignored name, false for a regular file.';
    const {task} = await call(scope + '/tasks', {title:'Implement name filtering', acceptanceCriteria:criterion, priority:'high',
        description:"Fix the compile error in app.ts without changing its existing import. Replace `return name;` with `return evaluate(name);`. In logic.ts replace `return false;` with `return name.endsWith('.tmp');`. Preserve the signatures and direct app-to-logic delegation."});
    const taskScope = `${scope}/tasks/${task.id}`;
    const repo = path.join(temp, 'framer-multi-disposable-' + randomUUID());
    fs.mkdirSync(repo);
    t.after(() => fs.rmSync(repo, {recursive:true}));
    const nativeTap=process.env.FRAMER_BINDING_NATIVE_TAP;
    const artifacts=nativeTap?fs.mkdtempSync(path.join(build,'native-pilot-')):path.dirname(data);
    const bundle = path.join(artifacts, 'review.json');
    const cli = path.join(build, 'cli/index.js');
    const env = {...process.env, CHATLEDGER_ORIGIN:origin, CHATLEDGER_LOCAL_TOKEN:token};
    delete env.DATABASE_URL;
    const run = (...args) => promisify(execFile)(process.execPath, [cli,...args],
        {cwd:repo,encoding:'utf8',env,timeout:args[1]==='run'?235000:20000,windowsHide:true});
    await run('init');
    const originalApp="import { evaluate } from './logic';\nexport default function match(name: string): boolean {\n    return name;\n}\n";
    const originalLogic='export function evaluate(name: string): boolean {\n    return false;\n}\n';
    fs.writeFileSync(path.join(repo,'app.ts'), originalApp);
    fs.writeFileSync(path.join(repo,'logic.ts'), originalLogic);
    fs.writeFileSync(path.join(repo,'candidate.json'),JSON.stringify({schemaVersion:1,cases:[{args:['a.tmp'],expected:true}]}));
    fs.writeFileSync(path.join(repo,'independent.json'),JSON.stringify({schemaVersion:1,
        architecture:[{from:'app.ts',to:'logic.ts',exported:'default',imported:'evaluate'}],
        cases:[{args:['readme.md'],expected:false}]}));
    const linked = JSON.parse((await run('develop','link','--project-number','1','--task-number','1')).stdout);
    assert.equal(linked.project.id,project.id);
    assert.equal(linked.task.id,task.id);
    assert.equal(linked.repositoryScope,'workspace-only');
    const {readChatLedgerAssociation}=require(path.join(build,'core/state/chatledger-binding.js'));
    const repositoryScope=`${scope}/repositories/${readChatLedgerAssociation(repo).repositoryId}`;
    const source={path:'app.ts',contentHash:createHash('sha256').update(originalApp).digest('hex')};
    const {selectionId}=await call(repositoryScope+'/observations',{schemaVersion:1,revision:'a'.repeat(64),
        capturedAt:new Date().toISOString(),partial:false,inspectedFiles:1,root:'repository',
        nodes:[{id:'repository',kind:'repository',label:'binding-fixture'},
            {id:'file:app.ts',kind:'file',label:'app.ts',source}],
        edges:[{from:'repository',to:'file:app.ts',relation:'contains',provenance:'observed',source}]});
    await call(repositoryScope+'/task-links',{taskId:task.id,selectionId,nodeId:'file:app.ts',relation:'affects',
        evidence:{kind:'explicit',note:'Disposable fixture source'}});
    const observed=JSON.parse((await run('develop','link','--task-number','1')).stdout);
    assert.equal(observed.repositoryScope,'observed');
    const reconciliation=JSON.parse((await run('develop','link-status','--reconciliation')).stdout).reconciliation;
    assert.equal(reconciliation.selectionId,selectionId);
    assert.deepEqual(reconciliation.items.map(({status,relativePath})=>[status,relativePath]),[['unobserved','app.ts']]);
    const reconnected=JSON.parse((await run('develop','link-status','--activity')).stdout);
    assert.equal(reconnected.task.id,task.id);
    assert.equal(reconnected.revisionAlgorithm,'full-v2');
    assert.ok(reconnected.activity.items.length > 0);
    const rationale='Keep the match semantics consistent. '.repeat(20).trim();
    const decisionArgs=['develop','record-decision','Use the repository matcher','--rationale',rationale];
    await assert.rejects(run(...decisionArgs),/confirm-decision/);
    const decision=JSON.parse((await run(...decisionArgs,'--confirm-decision')).stdout).receipt;
    const duplicate=JSON.parse((await run(...decisionArgs,'--confirm-decision')).stdout).receipt;
    assert.deepEqual(duplicate,decision);
    const untrustedText='Disposable transcript marker outside Framer review';
    await call(scope+'/conversations',{source:'manual',title:'Untrusted fixture transcript',
        summary:untrustedText,summaryOrigin:'human-authored',provenance:'user-supplied',taskId:task.id});
    const model=nativeTap?'qwen2.5-coder:7b-instruct-q4_K_M':'fixture:latest';
    const modelDigest=nativeTap?'dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364':'a'.repeat(64);
    const prepare = ['develop','prepare','--typescript','--entrypoint','app.ts',
        '--source','app.ts','--source','logic.ts','--source','candidate.json','--source','independent.json','--allow-edit','app.ts','--allow-edit','logic.ts',
        '--protected-test','candidate.json','--protected-test','independent.json','--candidate-spec','candidate.json',
        '--independent-spec','independent.json','--model',model,'--model-digest',modelDigest,'--output',bundle];
    await assert.rejects(run(...prepare), /HTTP 404/);
    assert.equal(fs.existsSync(bundle),false);
    const prepared=JSON.parse((await run(...prepare,'--capture-checkpoint')).stdout);
    assert.equal(prepared.projectBinding.taskId,task.id);
    assert.equal(prepared.modelCalls,0);
    const review=JSON.parse((await run('develop','review',bundle)).stdout);
    assert.equal(review.taskContext.task.acceptanceCriteria,criterion);
    assert.equal(review.taskContext.decisions.filter(row=>row.id===decision.id).length,1);
    assert.equal(review.taskContext.decisions.find(row=>row.id===decision.id).rationale,rationale);
    assert.ok(!JSON.stringify(review).includes(untrustedText));
    assert.equal((await call(taskScope+'/context')).recentConversations[0].trustLevel,'untrusted_data');
    const canonicalDecisions=await call(`${scope}/decisions?taskId=${task.id}`);
    assert.equal(canonicalDecisions.items.find(row=>row.id===decision.id).rationale,rationale);
    assert.equal(review.project.graphRevision,prepared.projectBinding.graphRevision);
    await assert.rejects(run('develop','publish',path.join(path.dirname(data),'missing-run'), '--confirm-project-evidence'), /publication is held/);
    const end=await call(taskScope+'/context');
    assert.equal(end.task.version,task.version);
    assert.equal(end.task.status,task.status);
    assert.deepEqual((await call(taskScope+'/run-evidence')).evidence,[]);
    const control=await fetch(linked.control);
    assert.equal(control.status,200);
    assert.match(await control.text(),/ChatLedger/);

    const {assertNativeProjectCurrent,deliverNativeProjectEvidence,verifyNativeProjectPublication}=require(path.join(build,'v2/runtime/native-project.js'));
    let verifiedEvidence;
    if (nativeTap) {
        assert.match(env.FRAMER_OLLAMA_PORT,/^[1-9][0-9]{3,4}$/);
        assert.equal(env.FRAMER_OLLAMA_NO_CLOUD,'1');
        t.diagnostic(`Disposable native artifacts: ${artifacts}`);
        const key=randomBytes(32).toString('hex');
        env.FRAMER_PLAN_APPROVAL_KEY=key;
        const proof=path.join(artifacts,'qualification.json');
        const approval=path.join(artifacts,'approval.json');
        const attempt=path.join(artifacts,'attempt');
        const tapHash=createHash('sha256').update(fs.readFileSync(nativeTap)).digest('hex');
        await run('develop','accept-multifile-qualification',nativeTap,'--evidence-sha256',tapHash,
            '--confirm-qualification','--typescript','--output',proof);
        await run('develop','preflight',bundle,'--qualification',proof);
        await run('develop','approve',bundle,'--qualification',proof,'--confirm-native','--confirm-project','--output',approval);
        try {await run('develop','run',bundle,'--qualification',proof,'--approval',approval,'--output',attempt);}
        catch (error) {
            if (error.stdout) fs.writeFileSync(path.join(artifacts,'run-failure.json'),error.stdout);
            throw error;
        }
        const intent=verifyNativeProjectPublication(JSON.parse(fs.readFileSync(path.join(attempt,'project-intent.json'),'utf8')),key);
        assert.deepEqual(intent.binding,review.project);
        assert.equal(intent.evidence.artifactSha256,createHash('sha256').update(fs.readFileSync(path.join(attempt,'candidate.json'))).digest('hex'));
        assert.equal(fs.readFileSync(path.join(repo,'app.ts'),'utf8'),originalApp);
        assert.equal(fs.readFileSync(path.join(repo,'logic.ts'),'utf8'),originalLogic);
        const evidence=JSON.parse(fs.readFileSync(path.join(attempt,'evidence.json'),'utf8'));
        assert.equal(evidence.status,'verified-candidate');
        assert.ok(evidence.checks.some(check=>!check.passed));
        assert.ok(evidence.checks.some(check=>check.phase==='independent' && check.passed));
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(attempt,'candidate.json'),'utf8')).changes.map(change=>change.path),['app.ts','logic.ts']);
        verifiedEvidence=intent.evidence;
        t.diagnostic(`Native independently accepted run ${verifiedEvidence.runId}`);
    }
    // The default test exercises transport with explicitly synthetic digests in the disposable database.
    assert.match(review.project.reviewContextRevision,/^[a-f0-9]{64}$/);
    assert.equal(review.project.reviewContextAlgorithm,'review-context:v2');
    const publication=verifiedEvidence??{runId:randomUUID(),outcome:'completed',checkpointRevision:review.project.graphRevision,
        artifactSha256:'1'.repeat(64),sourceSha256:'2'.repeat(64),candidateSha256:'3'.repeat(64),testSha256:'4'.repeat(64),
        reviewContextRevision:review.project.reviewContextRevision,reviewContextAlgorithm:review.project.reviewContextAlgorithm};
    const delivered=await Promise.all([deliverNativeProjectEvidence(review.project,publication),
        deliverNativeProjectEvidence(review.project,publication)]);
    assert.deepEqual(delivered[0],delivered[1]);
    if (verifiedEvidence) fs.writeFileSync(path.join(artifacts,'fixture-project-receipt.json'),JSON.stringify(delivered[0],null,2));
    await run('develop','record-decision','Require current architecture consultation','--confirm-decision');
    await assert.rejects(assertNativeProjectCurrent(review.project,true),/stale/);
    const revisedContext=await call(taskScope+'/context');
    assert.equal(revisedContext.graph.revision,publication.checkpointRevision);
    assert.notEqual(revisedContext.graph.reviewContextRevision,publication.reviewContextRevision);
    assert.deepEqual(await deliverNativeProjectEvidence(review.project,publication),delivered[0]);
    await assert.rejects(deliverNativeProjectEvidence(review.project,{...publication,runId:randomUUID()}),{disposition:'stale'});
    assert.equal((await call(taskScope+'/run-evidence')).evidence.length,1);
    const milestone={milestone:'Joint independent verification recorded',kind:'verification'};
    const milestoneKey=randomUUID();
    const recordedMilestone=await call(taskScope+'/milestones',milestone,milestoneKey);
    assert.deepEqual(await call(taskScope+'/milestones',milestone,milestoneKey),recordedMilestone);
    await call(scope+'/tasks',{title:'Change the graph for evidence replay'});
    assert.deepEqual(await deliverNativeProjectEvidence(review.project,publication),delivered[0]);
    await assert.rejects(deliverNativeProjectEvidence(review.project,{...publication,runId:randomUUID()}),{disposition:'stale'});
    await assert.rejects(deliverNativeProjectEvidence(review.project,{...publication,artifactSha256:'5'.repeat(64)}),{disposition:'conflict'});
    const retained=await call(taskScope+'/context');
    assert.equal(retained.task.version,task.version);
    assert.equal(retained.task.status,task.status);
    assert.equal((await call(taskScope+'/run-evidence')).evidence.length,1);

    // Capture both stores after this workflow is quiescent, then open copies of each.
    const {getDb}=require(path.join(build,'core/indexer/db.js'));
    const {chatLedgerReviewDigests}=require(path.join(build,'core/state/chatledger-binding.js'));
    const restoredRepo=path.join(path.dirname(data),'restored-framer');
    fs.mkdirSync(path.join(restoredRepo,'.framer'),{recursive:true});
    const index=getDb(repo,{readonly:true});
    try { await index.backup(path.join(restoredRepo,'.framer/index.db')); }
    finally { index.close(); }
    const association=readChatLedgerAssociation(restoredRepo);
    assert.deepEqual(association,readChatLedgerAssociation(repo));
    const savedReview=chatLedgerReviewDigests(repo,prepared.output);
    assert.ok(savedReview);
    assert.deepEqual(chatLedgerReviewDigests(restoredRepo,prepared.output),savedReview);

    const restoredName='framer_restore_'+randomBytes(8).toString('hex');
    const dump=path.join(path.dirname(data),'framer-paired.dump');
    const pgEnv={...process.env,PGHOST:'127.0.0.1',PGPORT:database.port,
        PGUSER:database.username,PGPASSWORD:decodeURIComponent(database.password)};
    delete pgEnv.DATABASE_URL;
    const pgTool=(command,args)=>promisify(execFile)(command,args,{env:pgEnv,timeout:15000,windowsHide:true});
    const {Client}=createRequire(path.join(chat,'package.json'))('pg');
    const restoreUrl=new URL(database);
    restoreUrl.pathname='/'+restoredName;
    const restored=new Client({connectionString:restoreUrl.href});
    await pool.query('CREATE DATABASE '+restoredName);
    try {
        await pgTool('pg_dump',['-Fc','-f',dump,'-d',database.pathname.slice(1)]);
        await pgTool('pg_restore',['--no-owner','--no-privileges','-d',restoredName,dump]);
        await restored.connect();
        assert.equal(fs.realpathSync((await restored.query('SHOW data_directory')).rows[0].data_directory),data);
        const {checkSchemaReadiness}=await import(moduleUrl('schema-readiness.ts'));
        assert.deepEqual(await checkSchemaReadiness(restored),{schemaVersion:1,ready:true,missingMigrations:[]});
        const {readReviewContextRevision}=await import(moduleUrl('project-graph.ts'));
        const saved=(await restored.query(`
            SELECT t.user_id, t.status, t.version, e.artifact_sha256, e.review_context_revision
              FROM tasks t JOIN task_run_evidence e
                ON e.user_id=t.user_id AND e.project_id=t.project_id AND e.task_id=t.id
             WHERE t.project_id=$1 AND t.id=$2 AND e.run_id=$3
        `,[association.projectId,association.taskId,publication.runId])).rows[0];
        assert.equal(saved.version,task.version);
        assert.equal(saved.status,task.status);
        assert.equal(saved.artifact_sha256,publication.artifactSha256);
        assert.equal(saved.review_context_revision,publication.reviewContextRevision);
        assert.equal(await readReviewContextRevision(saved.user_id,association.projectId,association.taskId,restored),
            retained.graph.reviewContextRevision);
        t.diagnostic('Restored the Framer association and sealed review plus the matching ChatLedger task and exact evidence in disposable stores.');
    } finally {
        await restored.end();
        await pool.query('DROP DATABASE '+restoredName);
    }

    if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
        const {chromium}=require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
        const browser=await chromium.launch({executablePath:process.env.CHATLEDGER_TEST_BROWSER,chromiumSandbox:true});
        try {
            const page=await browser.newPage();
            page.setDefaultTimeout(8000);
            await page.goto(linked.control);
            await page.getByLabel('Local access token').fill(token);
            await page.getByRole('button',{name:'Connect',exact:true}).click();
            await page.getByRole('status').filter({hasText:'Connected to ChatLedger'}).waitFor();
            await page.getByRole('button',{name:'Framer binding fixture',exact:true}).click();
            await page.getByRole('button',{name:/Implement name filtering/}).click();
            await page.locator('#runs-list').getByText('Verified Framer-managed run · completed',{exact:true}).waitFor();
            await page.goto(origin+'/framer/graph');
            await page.locator('#project').fill(project.id);
            await page.locator('#evidence-task').fill(task.id);
            await page.locator('#token').fill(token);
            await page.getByRole('button',{name:'Load project'}).click();
            await page.locator('#run-evidence-list').getByText(`Verified Framer-managed run · completed · ${publication.runId}`).waitFor();
            await page.locator('#activity-list').getByText(milestone.milestone,{exact:false}).waitFor();
            t.diagnostic(`Control and graph displayed the ${verifiedEvidence?'native fixture':'synthetic transport fixture'} receipt.`);
        } finally {await browser.close();}
    }

    const operationKey=randomUUID();
    const intent={title:'Replay contract probe',parentTaskId:task.id,acceptanceCriteria:'First criteria'};
    const [original,replayed]=await Promise.all([
        call(scope+'/tasks',intent,operationKey),call(scope+'/tasks',intent,operationKey),
    ]);
    assert.deepEqual(replayed,original);
    const changed=await fetch(origin+'/framer/v1'+scope+'/tasks',{
        method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','Idempotency-Key':operationKey},
        body:JSON.stringify({...intent,acceptanceCriteria:'Changed criteria'}),
    });
    assert.equal(changed.status,409);

    const denied=await fetch(origin+'/framer/v1'+taskScope+'/run-evidence',{
        method:'POST',headers:{Authorization:`Bearer ${randomBytes(32).toString('base64url')}`,'Content-Type':'application/json'},
        body:JSON.stringify({...publication,mode:'managed-local-verified'}),
    });
    assert.equal(denied.status,401);
    if (!verifiedEvidence) {
        for (let index=0;index<40;index++) await call(scope+'/tasks',{title:`Graph projection scope ${index+1}`});
        const graph=await call(scope+'/graph');
        assert.equal(graph.partial,true);
        assert.equal(graph.nodes.some(node=>node.id===`task:${task.id}`),false);
        const checkpointResponse=await fetch(origin+'/framer/v1'+scope+'/checkpoints',{
            method:'POST',headers:{Authorization:`Bearer ${token}`},
        });
        assert.equal(checkpointResponse.status,200);
        const checkpoint=await checkpointResponse.json();
        assert.equal(checkpoint.revision,graph.revision);
        const context=await call(taskScope+'/context');
        const {prepareBoundNativeProject}=require(path.join(build,'v2/runtime/native-project.js'));
        const {fetchReviewedChatLedgerTaskContext}=require(path.join(build,'core/state/chatledger-live.js'));
        assert.equal(context.graph.reviewContextAlgorithm,'review-context:v2');
        const binding=prepareBoundNativeProject(await fetchReviewedChatLedgerTaskContext(project.id,task.id),review.project.repositoryId);
        const nextSyntheticEvidence={...publication,runId:randomUUID(),checkpointRevision:binding.graphRevision,
            reviewContextRevision:binding.reviewContextRevision,artifactSha256:'6'.repeat(64)};
        assert.equal((await deliverNativeProjectEvidence(binding,nextSyntheticEvidence)).checkpointRevision,graph.revision);
        t.diagnostic('full-v2 evidence accepted with a bounded partial graph projection.');
    }
});
