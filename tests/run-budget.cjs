const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { RunLeaseStore } = require(path.join(runtime, 'run-lease.js'));
const { RunBudgetStore } = require(path.join(runtime, 'run-budget.js'));
const caps = { wallMs: 100, toolCalls: 2, modelCalls: 1, modelTokens: 10, retries: 1, outputBytes: 100 };
const maximum = {
    wallMs: 10, toolCalls: 0, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 0,
};

test('run budget reserves all counters together and never widens existing limits', (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const clock = () => 1000;
    const lease = new RunLeaseStore(db, clock).acquire('run', 'worker', 'lease', 300).lease;
    const budget = new RunBudgetStore(db, clock);
    const scope = ['run', lease.owner, lease.fence];
    const reserve = (key, change) => budget.reserve(...scope, key, { ...maximum, ...change });
    assert.deepEqual(reserve('unavailable', { modelCalls: 1 }), { status: 'denied', reason: 'uninitialized' });
    assert.deepEqual(budget.initialize(...scope, caps), { status: 'created', deadline: 1100 });
    assert.deepEqual(budget.initialize(...scope, caps), { status: 'existing', deadline: 1100 });
    assert.throws(() => budget.initialize(...scope, { ...caps, modelCalls: 5 }), /caps are immutable/);
    assert.throws(() => reserve('invalid', { toolCalls: -1 }), /Invalid run budget/);
    assert.throws(() => reserve('zero', {}), /all zero/);
    assert.deepEqual(reserve('too-wide', { toolCalls: 2, outputBytes: 101 }), { status: 'denied', reason: 'outputBytes' });
    const accepted = reserve('initial', { toolCalls: 2, modelTokens: 10, modelCalls: 1, retries: 1, outputBytes: 100 });
    assert.equal(accepted.status, 'reserved');
    assert.equal(accepted.deadline, 1010);
    assert.deepEqual(budget.reserve(...scope, 'initial', accepted.maximum), { status: 'replay' });
    assert.throws(() => reserve('initial', { toolCalls: 1 }), /identity conflict/);
    for (const counter of ['toolCalls', 'modelCalls', 'modelTokens', 'retries', 'outputBytes']) {
        assert.deepEqual(reserve('exhausted-' + counter, { [counter]: 1 }), { status: 'denied', reason: counter });
    }
});

test('a deadline caps per-dispatch wall time and stays expired after the clock regresses', (t) => {
    let now = 1000;
    const clock = () => now;
    const db = new Database(':memory:');
    t.after(() => db.close());
    const lease = new RunLeaseStore(db, clock).acquire('run', 'worker', 'lease', 300).lease;
    const budget = new RunBudgetStore(db, clock);
    const scope = ['run', lease.owner, lease.fence];
    budget.initialize(...scope, caps);
    now = 1091;
    assert.deepEqual(budget.reserve(...scope, 'not-fitted', { ...maximum, toolCalls: 1 }), { status: 'denied', reason: 'wallMs' });
    const fitted = budget.reserve(...scope, 'fitted', { ...maximum, wallMs: 9, toolCalls: 1 });
    assert.equal(fitted.deadline, 1100);
    now = 1100;
    assert.deepEqual(budget.reserve(...scope, 'fitted', fitted.maximum), { status: 'denied', reason: 'expired' });
    now = 1092;
    assert.deepEqual(budget.reserve(...scope, 'regressed', { ...maximum, toolCalls: 1 }), { status: 'denied', reason: 'clock-regressed' });
});

test('an abrupt child exit retains its reservations across a fresh lease fence', (t) => {
    const root = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(root, 'framer-budget-'));
    let reopened;
    t.after(() => {
        reopened?.close();
        if (path.dirname(fs.realpathSync(dir)) === root && path.basename(dir).startsWith('framer-budget-')) {
            fs.rmSync(dir, { recursive: true });
        }
    });
    const file = path.join(dir, 'fixture.sqlite');
    const spend = { ...maximum, modelCalls: 1, modelTokens: 10 };
    const code = `const [sqlite, dbFile, modules, cap, spend] = process.argv.slice(1);
const db = new (require(sqlite))(dbFile);
const { RunLeaseStore } = require(modules + '/run-lease.js');
const { RunBudgetStore } = require(modules + '/run-budget.js');
const clock = () => 1000;
const lease = new RunLeaseStore(db, clock).acquire('run', 'first', 'lease-1', 25).lease;
const budget = new RunBudgetStore(db, clock);
budget.initialize('run', lease.owner, lease.fence, JSON.parse(cap));
if (budget.reserve('run', lease.owner, lease.fence, 'model', JSON.parse(spend)).status !== 'reserved') process.exit(2);
process.exit(19);`;
    const child = spawnSync(process.execPath, ['-e', code, require.resolve('better-sqlite3'), file, runtime,
        JSON.stringify(caps), JSON.stringify(spend)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 19, child.stderr);

    const db = new Database(file);
    reopened = db;
    const clock = () => 1026;
    const budget = new RunBudgetStore(db, clock);
    const lease = new RunLeaseStore(db, clock).acquire('run', 'second', 'lease-2', 25).lease;
    assert.equal(lease.fence, 2);
    assert.throws(() => budget.reserve('run', 'first', 1, 'model', spend), /lease is stale/);
    const scope = ['run', lease.owner, lease.fence];
    assert.deepEqual(budget.initialize(...scope, caps), { status: 'existing', deadline: 1100 });
    assert.deepEqual(budget.reserve(...scope, 'model', spend), { status: 'replay' });
    assert.deepEqual(budget.reserve(...scope, 'new-model', spend), { status: 'denied', reason: 'modelCalls' });
});
