const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { RunLeaseStore } = require(path.join(build, 'v2/runtime/run-lease.js'));

test('durable run lease recovers after process loss and fences stale owners', (t) => {
    const root = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(root, 'framer-lease-'));
    const file = path.join(dir, 'fixture.sqlite');
    t.after(() => {
        if (path.dirname(fs.realpathSync(dir)) === root) fs.rmSync(dir, { recursive: true });
    });
    let now = 1000;
    const clock = () => now;
    const before = new Database(file);
    const first = new RunLeaseStore(before, clock);
    try {
        const won = first.acquire('run', 'workerA', 'claimA', 20);
        assert.deepEqual(won.lease, { owner: 'workerA', fence: 1, expiresAt: 1020 });
        first.renew('run', 'workerA', 1, 'renewA', 30);
        assert.deepEqual(first.acquire('run', 'workerB', 'claimB', 20), { status: 'busy', retryAt: 1030 });
    } finally { before.close(); }

    const reopened = new Database(file);
    const other = new Database(file);
    try {
        const store = new RunLeaseStore(reopened, clock);
        const competitor = new RunLeaseStore(other, clock);
        now = 1030;
        assert.equal(competitor.acquire('run', 'workerB', 'claimB', 20).lease.fence, 2);
        assert.equal(store.acquire('run', 'workerA', 'claimA', 20).replayed, true);
        assert.throws(() => store.acquire('run', 'workerA', 'claimA', 21), /identity conflict/);
        assert.equal(store.release('run', 'workerA', 1, 'releaseA').status, 'stale');
        assert.throws(() => store.withOwnership('run', 'workerA', 1, () => assert.fail()), /stale/);
        reopened.exec('CREATE TABLE fixture_events (message TEXT)');
        assert.equal(store.withOwnership('run', 'workerB', 2,
            () => reopened.prepare('INSERT INTO fixture_events VALUES (?)').run('accepted').changes), 1);
        assert.throws(() => store.withOwnership('run', 'workerB', 2, async () => {
            reopened.prepare('INSERT INTO fixture_events VALUES (?)').run('async');
        }), /synchronous/);
        assert.throws(() => store.withOwnership('run', 'workerB', 2, () => {
            reopened.prepare('INSERT INTO fixture_events VALUES (?)').run('late');
            now = 1050;
        }), /stale/);
        assert.deepEqual(reopened.prepare('SELECT message FROM fixture_events').all(), [{ message: 'accepted' }]);
        const third = store.acquire('run', 'workerC', 'claimC', 20);
        assert.equal(third.lease.fence, 3);
        assert.equal(store.revoke('run', 2, 'wrong-revoke').status, 'stale');
        assert.equal(store.revoke('run', 3, 'revokeC').lease.owner, null);
        assert.equal(competitor.acquire('run', 'workerD', 'claimD', 20).lease.fence, 4);
        assert.equal(store.revoke('run', 3, 'revokeC').replayed, true);
        assert.equal(competitor.release('run', 'workerD', 4, 'releaseD').lease.owner, null);
        assert.equal(competitor.release('run', 'workerD', 4, 'releaseD').replayed, true);
        assert.throws(() => store.acquire('run', 'workerA', 'too-long', 300001), /Invalid run lease/);
        assert.throws(() => store.acquire(123, 'workerA', 'invalid-run', 10), /Invalid run lease/);
    } finally {
        other.close();
        reopened.close();
    }
});

test('two processes cannot acquire the same open run', async (t) => {
    const root = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(root, 'framer-lease-race-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(dir)) === root) fs.rmSync(dir, { recursive: true });
    });
    const file = path.join(dir, 'race.sqlite');
    const setup = new Database(file);
    new RunLeaseStore(setup);
    setup.close();
    const fixture = `const [file, lease, sqlite, id] = process.argv.slice(1);
        const db = new (require(sqlite))(file, {timeout: 5000});
        try { console.log(new (require(lease).RunLeaseStore)(db).acquire('race', id, id, 60000).status); }
        finally { db.close(); }`;
    const attempts = await Promise.all(['alpha', 'beta'].map((id) =>
        promisify(execFile)(process.execPath, ['-e', fixture, file, path.join(build, 'v2/runtime/run-lease.js'),
            require.resolve('better-sqlite3'), id], { timeout: 10000 })));
    assert.deepEqual(attempts.map(({ stdout }) => stdout.trim()).sort(), ['applied', 'busy']);
});
