const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const plan = JSON.stringify({ schemaVersion: 1, tasks: [{
    id: 'verify', dependsOn: [], outcome: 'pass', handoff: { task: { rawTask: 'Synthetic fixture' } },
}] });

test('built fixture control persists cancellation and exposes acknowledgement after a worker runs', async (t) => {
    const run = (...args) => spawnSync(process.execPath, [cli, 'worker-fixture', ...args],
        { input: plan, encoding: 'utf8', timeout: 10000 });
    const created = run('create');
    assert.equal(created.status, 0, created.stderr);
    const { workspace } = JSON.parse(created.stdout);
    const token = randomBytes(32).toString('base64url');
    const child = spawn(process.execPath, [cli, 'worker-fixture', 'serve-control', workspace], {
        env: { ...process.env, FRAMER_FIXTURE_CONTROL_TOKEN: token },
    });
    const end = once(child, 'close');
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await end;
        const root = fs.realpathSync(os.tmpdir());
        if (path.dirname(fs.realpathSync(workspace)) === root && path.basename(workspace).startsWith('framer-fixture-worker-')) {
            fs.rmSync(workspace, { recursive: true });
        }
    });
    child.stdin.end(plan);
    const lines = readline.createInterface({ input: child.stdout });
    const first = await Promise.race([
        once(lines, 'line').then(([value]) => value),
        end.then(() => { throw new Error(stderr || 'Fixture control exited before listening.'); }),
    ]);
    const { url } = JSON.parse(first);
    const headers = { Authorization: 'Bearer ' + token };
    const get = (endpoint, overrides) => fetch(url + endpoint, { headers: { ...headers, ...overrides } });
    const htmlResponse = await get('');
    assert.equal(htmlResponse.status, 200);
    assert.match(htmlResponse.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.ok(!(await htmlResponse.text()).includes(token));
    assert.ok(!(await (await get('ui.js')).text()).includes(token));
    assert.equal((await fetch(url + 'api/state')).status, 401);
    assert.equal((await get('api/state', { Origin: 'http://unapproved.invalid' })).status, 403);
    assert.equal((await get('other')).status, 404);
    assert.equal((await (await get('api/state')).json()).status, 'ready');
    const cancel = body => fetch(url + 'api/cancel', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await cancel({ requestId: 'test-cancel', command: 'shell' })).status, 400);
    assert.equal((await cancel({ requestId: 'z'.repeat(300) })).status, 400);
    let requestId = 'test-cancel';
    let page;
    if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
        const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
        const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
        t.after(() => browser.close());
        page = await browser.newPage();
        await page.goto(url);
        await page.getByLabel('Fixture access token').fill('a'.repeat(43));
        await page.getByRole('button', { name: 'Connect', exact: true }).click();
        await page.getByRole('status').filter({ hasText: 'Access denied' }).waitFor();
        await page.getByLabel('Fixture access token').fill(token);
        await page.getByRole('button', { name: 'Connect', exact: true }).click();
        await page.getByRole('status').filter({ hasText: 'Cancellation none' }).waitFor();
        const requested = page.waitForRequest(req => req.url().endsWith('/api/cancel') && req.method() === 'POST');
        await page.getByRole('button', { name: 'Request cancellation' }).click();
        requestId = (await requested).postDataJSON().requestId;
        await page.getByRole('status').filter({ hasText: 'Cancellation requested' }).waitFor();
        assert.equal(await page.getByLabel('Fixture access token').inputValue(), '');
    } else {
        assert.equal((await cancel({ requestId })).status, 200);
    }
    const pending = await (await get('api/state')).json();
    assert.equal(pending.cancellation, 'requested');
    assert.equal(pending.terminal, false);
    assert.equal((await (await cancel({ requestId })).json()).replayed, true);
    const acknowledged = run('run', workspace);
    assert.equal(acknowledged.status, 0, acknowledged.stderr);
    const state = await (await get('api/state')).json();
    assert.deepEqual(state, { mode: 'fixture', status: 'cancelled', cursor: 0, terminal: true, cancellation: 'acknowledged' });
    assert.deepEqual(await (await get('api/state')).json(), state);
    if (page) {
        await page.getByRole('button', { name: 'Refresh status' }).click();
        await page.getByRole('status').filter({ hasText: 'Cancellation acknowledged' }).waitFor();
        assert.equal(await page.getByRole('button', { name: 'Request cancellation' }).isDisabled(), true);
    }
});
