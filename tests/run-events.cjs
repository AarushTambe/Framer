const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { RunLeaseStore } = require(path.join(build, 'v2/runtime/run-lease.js'));
const { FixtureRunEvents } = require(path.join(build, 'v2/runtime/run-events.js'));

test('fixture events retain cancellation and preserve event IDs across lease turnover', (t) => {
    const root = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(root, 'framer-events-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(dir)) === root) fs.rmSync(dir, { recursive: true });
    });
    const file = path.join(dir, 'fixture.sqlite');
    let now = 100;
    const clock = () => now;
    const evidence = 'a'.repeat(64);
    const first = new Database(file);
    try {
        const lease = new RunLeaseStore(first, clock).acquire('run', 'workerA', 'claimA', 20).lease;
        const events = new FixtureRunEvents(first, clock);
        assert.throws(() => events.append('run', lease.owner, lease.fence, 'bad', 'completed'), /transition/);
        events.append('run', lease.owner, lease.fence, 'begin', 'started');
        events.append('run', lease.owner, lease.fence, 'write', 'checkpoint', evidence);
        assert.deepEqual(events.list('other').events, []);
        events.append('run', lease.owner, lease.fence, 'stop', 'cancel-requested');
    } finally { first.close(); }

    now = 120;
    const reopened = new Database(file);
    try {
        const lease = new RunLeaseStore(reopened, clock).acquire('run', 'workerB', 'claimB', 20).lease;
        const events = new FixtureRunEvents(reopened, clock);
        assert.equal(events.list('run', 0, 1).partial, true);
        assert.equal(events.list('run').mode, 'fixture');
        assert.throws(() => events.append('run', 'workerA', 1, 'old', 'cancelled'), /stale/);
        const replay = events.append('run', lease.owner, lease.fence, 'write', 'checkpoint', evidence);
        assert.equal(replay.event.fence, 1);
        assert.equal(replay.replayed, true);
        assert.throws(() => events.append('run', lease.owner, lease.fence, 'write', 'checkpoint', 'b'.repeat(64)), /identity conflict/);
        assert.throws(() => events.append('run', lease.owner, lease.fence, 'late', 'completed'), /transition/);
        assert.equal(events.append('run', lease.owner, lease.fence, 'done', 'cancelled').event.fence, 2);
        assert.throws(() => events.append('run', lease.owner, lease.fence, 'extra', 'checkpoint', evidence), /transition/);
        assert.deepEqual(events.list('run', 2).events.map(({ kind }) => kind), ['cancel-requested', 'cancelled']);
    } finally { reopened.close(); }
});
