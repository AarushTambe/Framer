const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { captureSources } = require(path.join(build, 'v2/runtime/source-manifest'));

test('browser assisted catalog import runs the fixed product acceptance tool on the changed bytes', {
    skip: !process.env.CHATLEDGER_TEST_PLAYWRIGHT && 'Requires sandboxed Chrome and Playwright Core',
    timeout: 100_000,
}, async t => {
    const temp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, 'framer-catalog-browser-'));
    const label = 'Archive ' + randomUUID();
    const catalog = 'catalog.json';
    const specification = 'acceptance.json';
    const spec = JSON.stringify({ schemaVersion: 1, checks: [{ path: catalog, key: 'archive', equals: label }] });
    fs.writeFileSync(path.join(root, specification), JSON.stringify({ schemaVersion: 1,
        checks: [{ path: catalog, key: 'archive', equals: 'Old label' }] }));
    fs.writeFileSync(path.join(root, catalog), '{"archive":"Old label"}');
    const token = randomBytes(32).toString('base64url');
    const ledger = process.env.FRAMER_TEST_CHATLEDGER;
    const ledgerToken = randomBytes(32).toString('base64url');
    const args = ledger ? [path.resolve(__dirname,'../scripts/start-local-assisted.cjs'),'--chatledger',ledger,
        '--repo',root,'--source',catalog,'--source',specification,'--allow-edit',catalog,'--acceptance-json',specification] :
        [path.join(build, 'cli/index.js'), 'plan-control', catalog, specification,
        '--allow-edit', catalog, '--acceptance-json', specification];
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, CHATLEDGER_LOCAL_TOKEN: ledgerToken,
        FRAMER_PLAN_APPROVAL_KEY: randomBytes(32).toString('hex'), FRAMER_PLAN_CONTROL_TOKEN: token },
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', ...(ledger ? ['ipc'] : [])] });
    let diagnostics = '';
    child.stderr.on('data', chunk => { diagnostics += chunk; });
    const closed = once(child, 'close');
    const exited = once(child, 'exit');
    t.after(async () => {
        child.stdout.resume();
        if (child.connected) child.send('stop-assisted-fixture');
        else if (!ledger && child.exitCode === null && child.signalCode === null) child.kill();
        if (ledger) {
            let timer;
            try {
                const [code] = await Promise.race([exited,new Promise((_,reject) => {
                    timer = setTimeout(() => reject(new Error('Disposable launcher did not shut down. ' + diagnostics)),15000);
                })]);
                assert.equal(code,0,diagnostics);
            } finally {clearTimeout(timer);}
        } else await closed;
        fs.rmSync(root, { recursive: true });
    });
    const lines = readline.createInterface({ input: child.stdout });
    const ready = await Promise.race([(async()=>{for await(const line of lines) {
        if (line.startsWith('{"mode":')) return JSON.parse(line);
    } throw new Error('Startup output closed. ' + diagnostics);})(),
        closed.then(() => { throw new Error('Planning server failed startup. ' + diagnostics); })]);
    const url = ready.planner ?? ready.url;
    assert.equal(new URL(url).hostname, '127.0.0.1');
    fs.writeFileSync(path.join(root, specification),spec);
    const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
    const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
    try {
        const page = await browser.newPage();
        await page.goto(url);
        await page.getByLabel('Plan control token').fill(token);
        await page.getByLabel('Requirement', { exact: true }).fill('Change the archive label to ' + label);
        await page.getByLabel('Explicit acceptance criteria').fill('archive equals ' + label);
        await page.getByRole('button', { name: 'Retrieve context and seal packet' }).click();
        await page.getByRole('status').filter({ hasText: 'Packet sealed' }).waitFor();
        const proposal = JSON.parse(await page.getByLabel('Version 1 proposal JSON').inputValue());
        assert.deepEqual(proposal.tasks.map(t => t.id), ['implement', 'verify']);
        await page.getByRole('button', { name: 'Validate proposal' }).click();
        await page.getByRole('button', { name: 'Confirm approval for the reviewed plan' }).click();
        const exported = page.waitForEvent('download');
        await page.getByRole('button', { name: 'Dispatch assisted handoff' }).click();
        assert.equal((await exported).suggestedFilename(), 'framer-dispatched-review.json');

        const candidate = path.join(root, 'candidate');
        fs.mkdirSync(candidate);
        fs.writeFileSync(path.join(candidate, catalog), JSON.stringify({ archive: label }));
        const replacement = captureSources(candidate, [catalog]);
        await page.getByLabel('Replacement manifest').setInputFiles({ name: 'upload.json',
            mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(replacement)) });
        await page.getByLabel('Independently recorded replacement SHA-256').fill(replacement.sha256);
        const posted = page.waitForResponse(response => response.url() === url + 'api/import');
        await page.getByRole('button', { name: 'Verify and integrate contribution' }).click();
        const response = await posted;
        assert.equal(response.status(), 200, await response.text());
        const receipt = await response.json();
        const workspace = fs.realpathSync(receipt.workspace);
        assert.equal(path.dirname(workspace), temp);
        assert.match(path.basename(workspace), /^framer-restore-/);
        t.after(() => fs.rmSync(workspace, { recursive: true }));
        assert.equal(receipt.launchingBaseline.passed, false);
        assert.equal(receipt.acceptance.passed, true);
        assert.deepEqual(receipt.acceptance.checks, [{ path: catalog, key: 'archive', passed: true }]);
        assert.equal(fs.readFileSync(path.join(workspace, specification), 'utf8'), spec);
        assert.equal(fs.readFileSync(path.join(root, catalog), 'utf8'), '{"archive":"Old label"}');
        await page.getByRole('note').filter({ hasText: 'PASS catalog.json' }).waitFor();
        if (ledger) {
            await page.getByRole('button',{name:'Publish assisted evidence and graph'}).click();
            await page.getByRole('status').filter({hasText:'Published assisted evidence'}).waitFor();
            const origin = new URL(ready.graph).origin;
            const base = origin + '/framer/v1/projects/' + ready.projectId;
            const read = async route => {
                const result = await fetch(base+route,{headers:{Authorization:'Bearer '+ledgerToken}});
                assert.equal(result.status,200);
                return result.json();
            };
            const {evidence} = await read('/tasks/'+ready.taskId+'/run-evidence');
            assert.equal(evidence[0].mode,'assisted-user-reported');
            assert.equal(evidence[0].outcome,'completed');
            const repo = '/repositories/'+ready.repositoryId+'/observations';
            const {observations} = await read(repo);
            const graph = await read(repo+'/'+observations[0].selectionId);
            assert.match(JSON.stringify(graph),/file:catalog\.json/);
            assert.equal((await read('/checkpoints')).checkpoints.length,1);
            await page.getByRole('link',{name:'ChatLedger graph and history'}).click();
            await page.getByLabel('Project ID').fill(ready.projectId);
            await page.getByLabel('Repository ID (optional)').fill(ready.repositoryId);
            await page.getByLabel('Task ID for run evidence (optional)').fill(ready.taskId);
            await page.getByLabel('Local access token').fill(ledgerToken);
            await page.getByRole('button',{name:'Load project'}).click();
            await page.getByRole('status').filter({hasText:'relationships'}).waitFor();
            assert.equal(await page.getByLabel('3D project graph').count(),1);
            await page.getByText('Node table',{exact:true}).click();
            await page.locator('#rows').getByText('catalog.json',{exact:true}).first().waitFor();
            await page.locator('#run-evidence-list').getByText(/Assisted user report/).waitFor();
        }
        t.diagnostic('Sandboxed Chrome dispatched a generated fixture task and uploaded a synthetic contribution. Framer evaluated the protected equality check on the captured base and restored candidate.');
    } finally { await browser.close(); }
});
