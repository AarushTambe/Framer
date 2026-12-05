const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const Database = require('better-sqlite3');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const { FixtureWorker } = require(path.join(build, 'v2/runtime/fixture-worker.js'));
const root = fs.realpathSync(os.tmpdir());
const plan = { schemaVersion: 1, tasks: Array.from({ length: 12 }, (_, i) => ({
    id: `step${i}`, dependsOn: i ? [`step${i - 1}`] : [],
    handoff: { task: { rawTask: 'Synthetic worker fixture' } }, outcome: 'pass',
})) };

function commandFor(input, ...args) {
    return spawnSync(process.execPath, [cli, 'worker-fixture', ...args],
        { input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000 });
}
const command = (...args) => commandFor(plan, ...args);

function workspace(t, input = plan) {
    const created = commandFor(input, 'create');
    assert.equal(created.status, 0, created.stderr);
    const dir = JSON.parse(created.stdout).workspace;
    t.after(() => {
        if (path.dirname(fs.realpathSync(dir)) === root && path.basename(dir).startsWith('framer-fixture-worker-')) {
            fs.rmSync(dir, { recursive: true });
        }
    });
    return dir;
}

function processFor(t, dir) {
    const child = spawn(process.execPath, [cli, 'worker-fixture', 'run', dir], { timeout: 15_000 });
    const lines = createInterface({ input: child.stdout });
    let errorText = '';
    const reports = [];
    child.stderr.on('data', (part) => { errorText += part; });
    const first = new Promise((resolve, reject) => {
        lines.on('line', (line) => { const report = JSON.parse(line); reports.push(report); resolve(report); });
        child.once('error', reject);
        child.once('close', () => { if (!reports.length) reject(new Error(errorText)); });
    });
    const end = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal, reports, errorText })));
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await end; });
    child.stdin.end(JSON.stringify(plan));
    return { child, first, end };
}

async function killAfterCheckpoint(t, dir) {
    const abandoned = processFor(t, dir);
    const first = await abandoned.first;
    assert.equal(first.cursor, 1);
    assert.equal(abandoned.child.kill('SIGKILL'), true);
    assert.equal((await abandoned.end).signal, 'SIGKILL');
    const db = new Database(path.join(dir, 'worker-v1.sqlite'));
    let old;
    try { old = db.prepare('SELECT owner, fence, expires_at FROM runtime_lease_v1').get(); } finally { db.close(); }
    return old;
}

const waitForExpiry = (lease) => delay(Math.max(0, lease.expires_at - Date.now()) + 50);

test('kill a worker after checkpoint, resume with a new fence, reject its stale result and replay terminal', async (t) => {
    const dir = workspace(t);
    const old = await killAfterCheckpoint(t, dir);
    await waitForExpiry(old);
    const replacement = processFor(t, dir);
    const resumed = await replacement.first;
    assert.equal(resumed.cursor, 2);
    assert.ok(resumed.events.at(-1).fence > old.fence);
    const probe = new Database(path.join(dir, 'worker-v1.sqlite'));
    try {
        assert.throws(() => new FixtureWorker(probe, plan).step(old.owner, old.fence), /lease is stale/);
    } finally { probe.close(); }
    const end = await replacement.end;
    assert.equal(end.code, 0, end.errorText);
    const terminal = end.reports.at(-1);
    assert.equal(terminal.status, 'completed');
    assert.equal(terminal.events.length, plan.tasks.length + 2);
    const replay = command('run', dir);
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), terminal);
    assert.equal(JSON.parse(command('cancel', dir, 'too-late').stdout).status, 'terminal');
});

test('replacement acknowledges cancellation persisted while no worker is running', async (t) => {
    const dir = workspace(t);
    const old = await killAfterCheckpoint(t, dir);
    const request = command('cancel', dir, 'stop-during-outage');
    assert.equal(request.status, 0, request.stderr);
    assert.equal(JSON.parse(request.stdout).status, 'accepted');
    await waitForExpiry(old);
    const replacement = processFor(t, dir);
    const terminal = await replacement.first;
    assert.equal((await replacement.end).code, 0);
    assert.equal(terminal.status, 'cancelled');
    assert.equal(terminal.cursor, 1);
    assert.ok(terminal.events.at(-1).fence > old.fence);
    assert.deepEqual(terminal.events.slice(-2).map(({ kind }) => kind), ['cancel-requested', 'cancelled']);
});

test('active worker acknowledges durable cancellation and rejects corrupt history', async (t) => {
    const dir = workspace(t);
    const active = processFor(t, dir);
    assert.equal((await active.first).status, 'running');
    assert.deepEqual(JSON.parse(command('cancel', dir, 'request-stop').stdout), { status: 'accepted', replayed: false });
    const end = await active.end;
    assert.equal(end.code, 0, end.errorText);
    const terminal = end.reports.at(-1);
    assert.equal(terminal.status, 'cancelled');
    assert.deepEqual(terminal.events.slice(-2).map(({ kind }) => kind), ['cancel-requested', 'cancelled']);
    assert.deepEqual(JSON.parse(command('cancel', dir, 'request-stop').stdout), { status: 'accepted', replayed: true });
    const db = new Database(path.join(dir, 'worker-v1.sqlite'));
    try { db.prepare("UPDATE runtime_fixture_event_v1 SET evidence_sha256=? WHERE event_id='step-1'").run('0'.repeat(64)); }
    finally { db.close(); }
    assert.match(command('run', dir).stderr, /history is corrupt/);
});

test('fixture failures have a stable nonzero terminal result', (t) => {
    const failing = { schemaVersion: 1, tasks: [{ ...plan.tasks[0], outcome: 'fail' }] };
    const dir = workspace(t, failing);
    const first = commandFor(failing, 'run', dir);
    assert.equal(first.status, 1, first.stderr);
    const terminal = first.stdout.trim().split('\n').at(-1);
    assert.equal(JSON.parse(terminal).status, 'failed');
    const replay = commandFor(failing, 'run', dir);
    assert.equal(replay.status, 1, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), JSON.parse(terminal));
});
