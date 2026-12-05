const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const { Script } = require('node:vm');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { verifyPlanApproval } = require(path.join(build, 'v2/runtime/plan-approval.js'));
const { planControlServer } = require(path.join(build, 'v2/runtime/plan-control.js'));
const { captureSources } = require(path.join(build, 'v2/runtime/source-manifest.js'));
const cli = path.join(build, 'cli/index.js');
const proposal = { schemaVersion: 1, tasks: [
    { id: 'validate', summary: 'Check the requirement', dependsOn: ['implement'], acceptanceCriteria: [0] },
    { id: 'implement', summary: 'Adjust parseCount', dependsOn: [], acceptanceCriteria: [] },
] };
const requirement = 'Adjust parseCount input handling';
const criteria = ['Blank input returns zero'];

test('planning navigation accepts only explicit canonical loopback origins and exposes links after authentication', async t => {
    const token = randomBytes(32).toString('base64url');
    const session = { intake: async () => ({ consideredFiles: [] }) };
    for (const origin of [
        'http://user:pass@127.0.0.1:1234', 'http://127.0.0.1:1234/?token=yes', 'http://127.0.0.1:1234/path',
        'http://[::1]:1234', 'http://127.0.0.1:1234/#secret', 'https://127.0.0.1:1234', 'http://127.0.0.1',
        'http://127.0.0.1:1234\n', 'http://127.0.0.1:65536', 'http://2130706433:1234', 'http://localhost:1234',
        'http://127.0.0.1:1234@malformed.invalid',
    ]) {
        assert.throws(() => planControlServer(session, token, { chatLedgerOrigin: origin }), /explicit HTTP IPv4 loopback/);
    }
    const servers = [
        planControlServer(session, token, { chatLedgerOrigin: 'http://127.0.0.1:1234/',
            fixtureControlOrigin: 'http://127.0.0.1:4321' }),
        planControlServer(session, token),
    ];
    t.after(() => { for (const server of servers) { server.close(); server.closeAllConnections(); } });
    for (const [index, server] of servers.entries()) {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = 'http://127.0.0.1:' + server.address().port;
        const post = auth => fetch(url + '/api/intake', {method: 'POST', headers: {
            'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + token } : {}),
        }, body: JSON.stringify({ requirement, criteria }) });
        const denied = await post(false);
        assert.equal(denied.status, 401);
        assert.ok(!(await denied.text()).includes(':1234'));
        const html = await (await fetch(url)).text();
        assert.ok(!html.includes(':1234') && !html.includes(token));
        const response = await post(true);
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).navigation, index === 0 ? {
            projects: 'http://127.0.0.1:1234/framer/control', graph: 'http://127.0.0.1:1234/framer/graph',
            fixture: 'http://127.0.0.1:4321/',
        } : {});
    }
});

test('workspace requirement is loaded only by an authenticated request without sealing intake', async t => {
    const token = randomBytes(32).toString('base64url');
    const initialRequirement = 'Review the workspace handoff.\nPreserve the literal <example>.';
    let intakes = 0;
    const session = { intake: async () => { intakes++; return { consideredFiles: [] }; } };
    const servers = [planControlServer(session, token, { initialRequirement }), planControlServer(session, token)];
    t.after(() => { for (const server of servers) { server.close(); server.closeAllConnections(); } });
    for (const server of servers) {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
    }
    const [url, unseeded] = servers.map(server => 'http://127.0.0.1:' + server.address().port);
    const endpoint = '/api/initial-requirement';
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
    const post = (origin, body, requestHeaders = headers) => fetch(origin + endpoint,
        { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
    const html = await (await fetch(url)).text();
    const script = await (await fetch(url + '/ui.js')).text();
    for (const asset of [html, script]) assert.ok(!asset.includes('Review the workspace handoff.'));
    assert.match(html, /id="load-workspace-requirement" type="button"/);
    assert.match(await (await fetch(unseeded)).text(), /id="load-workspace-requirement" hidden/);
    assert.equal((await post(url, {}, { 'Content-Type': 'application/json' })).status, 401);
    assert.equal((await post(url, {}, { ...headers, Origin: 'http://unapproved.invalid' })).status, 403);
    assert.equal((await post(url, { extra: true })).status, 400);
    assert.equal((await post(unseeded, {})).status, 400);
    assert.equal((await fetch(url + endpoint, { headers })).status, 404);
    const loaded = await post(url, {});
    assert.equal(loaded.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await loaded.json(), { requirement: initialRequirement });

    if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
        const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
        const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
        try {
            const page = await browser.newPage();
            await page.goto(url);
            const field = page.getByLabel('Requirement', { exact: true });
            const button = page.getByRole('button', { name: 'Load workspace requirement' });
            const credential = page.getByLabel('Plan control token');
            await button.click();
            await page.getByRole('status').filter({ hasText: 'Enter the plan control token' }).waitFor();
            await credential.fill(token);
            await button.click();
            await page.getByRole('status').filter({ hasText: 'Workspace requirement loaded' }).waitFor();
            assert.equal(await field.inputValue(), initialRequirement);
            assert.equal(await credential.inputValue(), '');
            assert.equal(await field.evaluate(element => document.activeElement === element), true);
            await field.fill('Local operator edits');
            await button.click();
            await page.getByRole('status').filter({ hasText: 'already contains text' }).waitFor();
            assert.equal(await field.inputValue(), 'Local operator edits');
            assert.equal(await page.getByRole('heading', { name: 'Plan proposal' }).count(), 0);
        } finally { await browser.close(); }
    }
    assert.equal(intakes, 0);
});

test('plan control retrieves scoped context and verifies exact approvals against source and project changes', async t => {
    const temp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, 'framer-planning-test-'));
    let child;
    let closed;
    t.after(async () => {
        if (child?.exitCode === null && child.signalCode === null) child.kill();
        await closed;
        if (path.dirname(fs.realpathSync(root)) === temp) fs.rmSync(root, { recursive: true });
    });
    const filename = path.join(root, 'example.ts');
    fs.writeFileSync(filename, 'function parseCount(input) { return parseInt(input, 10); }\nmodule.exports = { parseCount };\n');
    const acceptance = 'acceptance.test.cjs';
    const acceptanceBytes = Buffer.from("const assert = require('node:assert/strict');\nconst {parseCount} = require('./example.ts');\nrequire('node:test')('blank quantity is zero', () => assert.equal(parseCount(' '), 0));\n");
    fs.writeFileSync(path.join(root, acceptance), acceptanceBytes);
    function runAcceptance(cwd) {
        assert.deepEqual(fs.readFileSync(path.join(cwd, acceptance)), acceptanceBytes);
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        return spawnSync(process.execPath, ['--test', acceptance], { cwd, env, encoding: 'utf8', timeout: 15_000 });
    }
    const baseline = runAcceptance(root);
    assert.equal(baseline.status, 1, baseline.stderr);
    assert.match(baseline.stdout, /NaN !== 0/);
    const projectId = randomUUID();
    const taskId = randomUUID();
    const repositoryId = randomUUID();
    const projectPath = '/framer/v1/projects/' + projectId;
    const ledgerToken = randomBytes(32).toString('base64url');
    let projectName = 'Planning fixture';
    const reports = [];
    const ledger = http.createServer(async (req, res) => {
        if (req.headers.authorization !== 'Bearer ' + ledgerToken) {
            res.writeHead(403).end(); return;
        }
        if (req.method==='POST' && req.url===projectPath+'/checkpoints') {
            req.resume();
            res.end(JSON.stringify({revision:'c'.repeat(64)})); return;
        }
        if (req.method==='POST') {
            const parts=[];
            for await (const chunk of req) parts.push(chunk);
            const payload=JSON.parse(Buffer.concat(parts).toString());
            if (req.url===projectPath+'/repositories/'+repositoryId+'/observations') {
                res.end(JSON.stringify({projectId,repositoryId,sourceRevision:payload.revision,selectionId:'d'.repeat(64)}));return;
            }
            if(req.url===projectPath+'/tasks/'+taskId+'/run-evidence') {
                reports.push(payload);
                res.end(JSON.stringify({...payload,createdAt:new Date().toISOString()}));return;
            }
        }
        if(req.url!==projectPath+'/context') {res.writeHead(404).end();return;}
        res.end(JSON.stringify({ schemaVersion: 1, source: 'chatledger', capturedAt: new Date().toISOString(),
            project: { id: projectId, name: projectName, updatedAt: '2026-11-30T00:00:00.000Z' },
            tasks: { status: 'available', items: [] } }));
    });
    ledger.listen(0, '127.0.0.1');
    await once(ledger, 'listening');
    t.after(() => { ledger.close(); ledger.closeAllConnections(); });
    const token = randomBytes(32).toString('base64url');
    const key = randomBytes(32).toString('hex');
    const ledgerOrigin = 'http://127.0.0.1:' + ledger.address().port;
    const fixtureControlOrigin = 'http://127.0.0.1:4321';
    child = spawn(process.execPath, [cli, 'plan-control', 'example.ts', acceptance, '--allow-edit', 'example.ts', '--chatledger-project', projectId,
        '--operator-verification','--evidence-task',taskId,'--observation-repository',repositoryId,
        '--chatledger-navigation-origin', ledgerOrigin, '--fixture-navigation-origin', fixtureControlOrigin], {
        cwd: root, env: { ...process.env, FRAMER_PLAN_CONTROL_TOKEN: token, FRAMER_PLAN_APPROVAL_KEY: key,
            CHATLEDGER_LOCAL_TOKEN: ledgerToken, CHATLEDGER_ORIGIN: ledgerOrigin },
    });
    closed = once(child, 'close');
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const output = readline.createInterface({ input: child.stdout });
    const line = await Promise.race([once(output, 'line').then(([first]) => first),
        closed.then(() => { throw new Error(errors || 'Plan control exited before listening.'); })]);
    const { url } = JSON.parse(line);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const post = (endpoint, body, override) => fetch(url + 'api/' + endpoint, {
        method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify(body),
    });
    assert.equal((await post('intake', { requirement, criteria }, { Authorization: 'Bearer ' + 'x'.repeat(43) })).status, 401);
    assert.equal((await post('intake', { requirement, criteria }, { Origin: 'http://unapproved.invalid' })).status, 403);
    const asset = await (await fetch(url + 'ui.js')).text();
    assert.doesNotThrow(() => new Script(asset));
    assert.ok(!asset.includes(token) && !asset.includes(key) && !asset.includes(ledgerToken));
    const started = await post('intake', { requirement, criteria });
    assert.equal(started.status, 200, await started.clone().text());
    const { packetSha256, sourceRevision, consideredFiles } = await started.json();
    assert.deepEqual(consideredFiles.slice().sort(), [acceptance, 'example.ts']);
    const packet = await (await post('packet', { packetSha256 })).json();
    assert.deepEqual(Object.keys(packet.implementationPacket).sort(),
        ['authoritativeTask', 'diagnosticTelemetry', 'framerAnalysis', 'persistentProjectState', 'repositoryFacts']);
    assert.equal(packet.implementationPacket.persistentProjectState.chatLedger.project.id, projectId);
    assert.deepEqual(packet.implementationPacket.authoritativeTask.authoritativeAcceptanceCriteria.items, criteria);
    const review = await (await post('review', { packetSha256, proposal })).json();
    assert.deepEqual(review.framerAnalysis.planProposal.tasks.map(task => task.id), ['implement', 'validate']);
    const expected = { packetSha256, proposalSha256: review.proposalSha256, mode: 'assisted' };
    assert.equal((await post('approve', { ...expected, mode: 'managed' })).status, 400);
    assert.equal((await post('approve', { ...expected, proposalSha256: 'a'.repeat(64) })).status, 409);
    const approved = await post('approve', expected);
    assert.equal(approved.status,200,await approved.clone().text());
    const approval = await approved.json();
    assert.equal(verifyPlanApproval({ schemaVersion: 1, packet, proposal }, approval, {
        expectedRevision: sourceRevision, expectedSha256: packetSha256, expectedProposalSha256: expected.proposalSha256,
        mode: 'assisted', approvalKey: key,now:approval.issuedAt,
    }).integrity, 'verified');
    projectName = 'Updated context';
    assert.equal((await post('approve', expected)).status, 409);
    projectName = 'Planning fixture';
    const initialSource = fs.readFileSync(filename);
    fs.appendFileSync(filename, '// changed after approval\n');
    assert.equal((await post('approve', expected)).status, 409);
    fs.writeFileSync(filename, initialSource);

    if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
        const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
        const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
        try {
            const page = await browser.newPage();
            await page.goto(url);
            assert.equal(await page.getByRole('navigation', { name: 'Local engineering views' }).count(), 0);
            await page.getByLabel('Plan control token').fill(token);
            await page.getByLabel('Requirement', { exact: true }).fill(requirement);
            await page.getByLabel('Explicit acceptance criteria').fill(criteria[0]);
            await page.getByRole('button', { name: 'Retrieve context and seal packet' }).click();
            await page.getByRole('status').filter({hasText:'Suggested roles for assisted work: Developer, Operator verification'}).waitFor();
            await page.getByRole('status').filter({ hasText: 'Packet sealed' }).waitFor();
            for (const [name, href] of [
                ['ChatLedger projects, tasks and run evidence', ledgerOrigin + '/framer/control'],
                ['ChatLedger graph and history', ledgerOrigin + '/framer/graph'],
                ['Fixture run status and cancellation', fixtureControlOrigin + '/'],
            ]) assert.equal(await page.getByRole('link', { name }).getAttribute('href'), href);
            await page.getByLabel('Version 1 proposal JSON').fill(JSON.stringify(proposal));
            await page.getByRole('button', { name: 'Validate proposal' }).click();
            await page.locator('#dag').filter({ hasText: 'after implement' }).waitFor();
            await page.getByRole('button', { name: 'Confirm approval for the reviewed plan' }).click();
            await page.getByRole('status').filter({ hasText: 'Review approval ready to download' }).waitFor();
            const downloadable = page.waitForEvent('download');
            await page.getByRole('button', { name: 'Download approval', exact: true }).click();
            assert.equal((await downloadable).suggestedFilename(), 'framer-plan-approval.json');
            const exportFile = page.waitForEvent('download');
            await page.getByRole('button', { name: 'Download assisted review bundle' }).click();
            const bundle = await exportFile;
            assert.equal(bundle.suggestedFilename(), 'framer-assisted-review.json');
            const bundleText = fs.readFileSync(await bundle.path(), 'utf8');
            for (const secret of [token, key, ledgerToken]) assert.ok(!bundleText.includes(secret));
            const verified = spawnSync(process.execPath, [cli, 'packet', 'verify-plan-approval', '--mode', 'assisted',
                '--expected-revision', await page.locator('#export-source').textContent(),
                '--expected-sha256', await page.locator('#export-packet').textContent(),
                '--expected-proposal-sha256', await page.locator('#export-proposal').textContent()], {
                cwd: root, encoding: 'utf8', input: bundleText, env: { ...process.env, FRAMER_PLAN_APPROVAL_KEY: key },
            });
            assert.equal(verified.status, 0, verified.stderr);
            assert.equal(JSON.parse(verified.stdout).integrity, 'verified');
            const dispatched = page.waitForEvent('download');
            const dispatchedResponse=page.waitForResponse(r=>r.url()===url+'api/dispatch');
            await page.getByRole('button', { name: 'Dispatch assisted handoff' }).click();
            assert.equal((await dispatched).suggestedFilename(), 'framer-dispatched-review.json');
            const dispatchedRun=await (await dispatchedResponse).json();
            const candidate = path.join(root, 'candidate');
            fs.mkdirSync(candidate);
            fs.writeFileSync(path.join(candidate, 'example.ts'),
                'function parseCount(input) { return Number(input); }\nmodule.exports = { parseCount };\n');
            const replacement = captureSources(candidate, ['example.ts']);
            await page.getByLabel('Replacement manifest').setInputFiles({ name: 'replacement.json',
                mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(replacement)) });
            const digest = page.getByLabel('Independently recorded replacement SHA-256');
            const integrate = page.getByRole('button', { name: 'Verify and integrate contribution' });
            const response = () => page.waitForResponse(r => r.url() === url + 'api/import');
            await digest.fill('0'.repeat(64));
            const rejected = response();
            await integrate.click();
            assert.ok([400, 409].includes((await rejected).status()));
            await digest.fill(replacement.sha256);
            const accepted = response();
            await integrate.click();
            const imported = await accepted;
            assert.equal(imported.status(), 200, await imported.text());
            const receipt = await imported.json();
            assert.deepEqual(receipt.replacedPaths, ['example.ts']);
            const workspace = fs.realpathSync(receipt.workspace);
            assert.equal(path.dirname(workspace), temp);
            assert.match(path.basename(workspace), /^framer-restore-/);
            t.after(() => fs.rmSync(workspace, { recursive: true }));
            await page.getByRole('note').filter({ hasText: 'Changed files: example.ts' }).waitFor();
            const corrected = runAcceptance(workspace);
            assert.equal(corrected.status, 0, corrected.stdout + corrected.stderr);
            assert.match(corrected.stdout, /# pass 1/);
            assert.deepEqual(fs.readFileSync(filename), initialSource);
            assert.equal(await page.getByRole('button',{name:'Use integrated source for next task'}).count(),0);
            const integratedFile=path.join(workspace,'example.ts');
            const integratedBytes=fs.readFileSync(integratedFile);
            const reportScope={runId:dispatchedRun.runId,packetSha256:receipt.handoff.packetSha256,operatorOutcome:'completed'};
            fs.appendFileSync(integratedFile,'\n// after verification\n');
            assert.equal((await post('publish',reportScope)).status,409);
            assert.equal(reports.length,0);
            fs.writeFileSync(integratedFile,integratedBytes);
            await page.getByLabel('Operator-run verification').selectOption('completed');
            await page.getByRole('button',{name:'Publish assisted evidence and graph'}).click();
            await page.getByRole('status').filter({hasText:'Published assisted evidence'}).waitFor();
            assert.equal(reports.length,1);
            assert.equal(reports[0].mode,'assisted-user-reported');
            assert.equal(reports[0].outcome,'completed');
            assert.equal((await post('publish',{...reportScope,operatorOutcome:'failed'})).status,409);
            assert.equal(reports.length,1);
            projectName = 'Project knowledge after integration';
            await page.getByRole('button',{name:'Use integrated source for next task'}).click();
            await page.getByLabel('Requirement',{exact:true}).fill('Document the corrected parseCount behavior');
            const nextResponse=page.waitForResponse(r=>r.url()===url+'api/intake');
            await page.getByRole('button',{name:'Retrieve context and seal packet'}).click();
            const next=await (await nextResponse).json();
            assert.equal(next.sourceRevision,receipt.sha256);
            const carried=await (await post('packet',{packetSha256:next.packetSha256})).json();
            assert.equal(carried.implementationPacket.persistentProjectState.chatLedger.project.name,projectName);
            await page.getByText('Selected files and project context',{exact:true}).click();
            assert.equal(await page.locator('#context-project').textContent(),projectName);
            assert.equal(await page.locator('#context-files').getByText('example.ts',{exact:true}).count(),1);
            assert.equal(await page.getByLabel('Plan control token').inputValue(), '');
            assert.equal(next.workflow.canDispatch,false);
            await page.getByRole('button',{name:'Validate proposal'}).click();
            await page.getByRole('status').filter({hasText:'Advisory workflow reviewed'}).waitFor();
            assert.equal(await page.getByRole('button',{name:'Confirm approval for the reviewed plan'}).isVisible(),false);
            await page.getByLabel('Workflow',{exact:true}).selectOption('implement');
            assert.equal(await page.locator('#review-area').isVisible(),false);
            await page.getByRole('status').filter({hasText:'Retrieve context again'}).waitFor();
            t.diagnostic('Sandboxed Chrome continued from reviewed integrated source and refreshed scoped project context.');
        } finally { await browser.close(); }
    }
});
