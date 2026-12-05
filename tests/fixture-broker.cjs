const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { FixtureBroker } = require(path.join(runtime, 'fixture-broker.js'));
const { ExecutionAuthorizationStore } = require(path.join(runtime, 'execution-authorization.js'));
const { RunLeaseStore } = require(path.join(runtime, 'run-lease.js'));
const { FixtureRunEvents } = require(path.join(runtime, 'run-events.js'));
const { freezePacket } = require(path.join(runtime, 'packet-seal.js'));
const { approvePlan, reviewPlan } = require(path.join(runtime, 'plan-approval.js'));

function fixture(db, limits = {}, clock = Date.now, leaseMs = 30_000) {
    const leases = new RunLeaseStore(db, clock);
    const key = randomBytes(32).toString('hex');
    const approvalKey = randomBytes(32).toString('hex');
    const sourceRevision = 'a'.repeat(64);
    const packet = freezePacket({ implementationPacket: {
        authoritativeTask: {
            rawTask: 'Verify fixtures',
            specificationCompleteness: 'ARCHITECT_SPECIFIED',
            unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
            authoritativeAcceptanceCriteria: { status: 'POPULATED', items: ['Preserve existing behavior'] },
        },
        persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    } }, sourceRevision);
    const bundle = { schemaVersion: 1, packet, proposal: { schemaVersion: 1, tasks: [
        { id: 'verify', summary: 'Verify fixture', dependsOn: [], acceptanceCriteria: [0] },
    ] } };
    const trust = { expectedRevision: sourceRevision, expectedSha256: packet.sha256 };
    const review = reviewPlan(bundle, trust);
    const scope = { ownerId: 'project-owner', projectId: null, runId: 'run', sourceRevision,
        packetSha256: packet.sha256, proposalSha256: review.proposalSha256, mode: 'fixture', operations: ['fixture.test'] };
    const approval = approvePlan(bundle, { ...trust, expectedProposalSha256: review.proposalSha256,
        mode: 'fixture', approvalKey, now: clock() });
    const authorization = new ExecutionAuthorizationStore(db, key, clock);
    const permit = authorization.issue(scope, { bundle, approval, approvalKey, expiresAt: clock() + 15_000 });
    const lease = leases.acquire(scope.runId, 'worker', 'initial', leaseMs).lease;
    const broker = new FixtureBroker(db, key, clock);
    const caps = { wallMs: 10_000, toolCalls: 3, retries: 1, modelCalls: 0, modelTokens: 0,
        outputBytes: 3 * 64 * 1024, ...limits };
    return { broker, scope, lease, leases, key, permit, caps, approval };
}

test('dispatch cannot reserve or spawn work whose deadline exceeds the active lease', async t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const {broker, scope, lease, permit, caps} = fixture(db, {}, () => 10_000, 500);
    broker.admit(scope, lease, permit, caps);
    assert.deepEqual(await broker.dispatch(scope, lease, 500), {status:'denied',reason:'lease-window'});
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runtime_fixture_dispatch_v1').get().count,0);
});

test('review cannot dispatch, and deadlines and retries are enforced before starting a fixture child', async (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const { broker, scope, lease, permit, caps, approval } = fixture(db);
    assert.throws(() => broker.admit({ ...scope, runId: 'fixture' }, lease, permit, caps), /reserved/);
    assert.throws(() => broker.admit(scope, lease, approval, caps), /authorization/);
    assert.throws(() => broker.admit(scope, lease, permit, { ...caps, wallMs: 0 }), /budget/);
    await assert.rejects(broker.dispatch(scope, lease, 50), /has not been consumed/);
    broker.admit(scope, lease, permit, caps);
    assert.throws(() => broker.admit(scope, lease, permit, caps), /already consumed/);
    await assert.rejects(broker.dispatch({ ...scope, ownerId: 'other' }, lease, 50), /scope/);
    const first = await broker.dispatch(scope, lease, 100, 5000);
    assert.equal(first.status, 'timed-out');
    assert.equal(first.evidence.started, true);
    assert.ok(first.evidence.signal || first.evidence.exitCode !== 0);
    assert.equal((await broker.dispatch(scope, lease, 100, 5000)).status, 'timed-out');
    assert.deepEqual(await broker.dispatch(scope, lease, 100, 5000), { status: 'denied', reason: 'retries' });
    assert.equal(new FixtureRunEvents(db).latest(scope.runId).kind, 'failed');
    assert.equal(broker.requestCancellation(scope, lease), false);
    assert.deepEqual(await broker.dispatch(scope, lease, 100, 5000), { status: 'closed' });
});

test('persisted cancellation terminates a child and a revoked fence cannot record a late result', async (t) => {
    const db = new Database(':memory:');
    const second = new Database(':memory:');
    t.after(() => { second.close(); db.close(); });
    const { broker, scope, lease, permit, caps } = fixture(db);
    broker.admit(scope, lease, permit, caps);
    const pending = broker.dispatch(scope, lease, 5000, 3000);
    assert.equal(broker.requestCancellation(scope, lease), true);
    const events = new FixtureRunEvents(db);
    assert.equal(events.latest(scope.runId).kind, 'cancel-requested');
    const cancelled = await pending;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.evidence.started, true);
    assert.ok(cancelled.evidence.signal || cancelled.evidence.exitCode !== 0);
    assert.deepEqual(events.list(scope.runId).events.map(event => event.kind), ['started', 'cancel-requested', 'cancelled']);
    assert.deepEqual(await broker.dispatch(scope, lease, 5000), { status: 'cancelled' });

    const restart = fixture(second);
    restart.broker.admit(restart.scope, restart.lease, restart.permit, restart.caps);
    const stale = restart.broker.dispatch(restart.scope, restart.lease, 5000, 3000);
    restart.leases.revoke(restart.scope.runId, restart.lease.fence, 'revoked');
    await assert.rejects(stale, /lease is stale/);
    const takeover = restart.leases.acquire(restart.scope.runId, 'new-worker', 'takeover', 2500).lease;
    assert.deepEqual(await restart.broker.dispatch(restart.scope, takeover, 250), { status: 'ambiguous' });
    assert.deepEqual(await restart.broker.dispatch(restart.scope, takeover, 250), { status: 'closed' });
});

test('broker commits its expiry watermark and does not readmit after clock regression', async (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    let now = 10_000;
    const { broker, scope, lease, permit, caps } = fixture(db, {}, () => now);
    broker.admit(scope, lease, permit, caps);
    now = permit.expiresAt - 40;
    assert.deepEqual(await broker.dispatch(scope, lease, 40), { status: 'denied', reason: 'authorization-window' });
    now = permit.expiresAt;
    await assert.rejects(broker.dispatch(scope, lease, 5), /has expired/);
    now = permit.expiresAt - 30;
    await assert.rejects(broker.dispatch(scope, lease, 5), /clock regression/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runtime_fixture_dispatch_v1').get().count, 0);
});

test('active fixture stops when the reserved wall deadline passes within a valid permit and lease', async (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    let now = 10_000;
    const { broker, scope, lease, permit, caps } = fixture(db, {}, () => now);
    broker.admit(scope, lease, permit, caps);
    const running = broker.dispatch(scope, lease, 5000, 5000);
    now += 5000;
    const result = await running;
    assert.equal(result.status, 'timed-out');
    assert.equal(result.evidence.started, true);
    assert.ok(result.evidence.elapsedMs < 2500, 'the reservation deadline should stop the child before the relative timeout');
    assert.ok(result.evidence.signal || result.evidence.exitCode !== 0);
    assert.equal(new FixtureRunEvents(db, () => now).latest(scope.runId).kind, 'checkpoint');
    assert.equal(JSON.parse(db.prepare('SELECT spent FROM runtime_budget_v1').get().spent).toolCalls, 1);
});

test('broker process termination leaves an ambiguous durable attempt and spends its full reservation', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'framer-fixture-broker-'));
    const filename = path.join(root, 'fixture.db');
    const db = new Database(filename);
    t.after(() => { db.close(); fs.rmSync(root, { recursive: true }); });
    const { broker, scope, lease, leases, permit, key, caps } = fixture(db);
    broker.admit(scope, lease, permit, caps);
    const source = `
        const Database = require(process.argv[1]);
        const {FixtureBroker} = require(process.argv[2]);
        const db = new Database(process.argv[3]);
        let input = '';
        process.stdin.on('data', chunk => { input += chunk; });
        process.stdin.on('end', () => {
            const {scope, lease, key} = JSON.parse(input);
            const running = new FixtureBroker(db, key).dispatch(scope, lease, 5000, 2000);
            process.stdout.write('admitted\\n');
            running.catch(() => { process.exitCode = 1; });
        });`;
    const child = spawn(process.execPath, ['-e', source, require.resolve('better-sqlite3'),
        path.join(runtime, 'fixture-broker.js'), filename], { stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    try {
        child.stdin.end(JSON.stringify({ scope, lease, key }));
        const result = await Promise.race([
            once(child.stdout, 'data'),
            closed.then(() => { throw new Error('Synthetic broker exited before dispatch.'); }),
        ]);
        assert.equal(result[0].toString(), 'admitted\n');
        assert.equal(child.kill('SIGKILL'), true);
        await closed;
        leases.revoke(scope.runId, lease.fence, 'crashed');
        const takeover = leases.acquire(scope.runId, 'new-worker', 'restart', 2500).lease;
        const recovered = new FixtureBroker(db, key);
        assert.deepEqual(await recovered.dispatch(scope, takeover, 250), { status: 'ambiguous' });
        assert.equal(JSON.parse(db.prepare('SELECT spent FROM runtime_budget_v1').get().spent).toolCalls, 1);
        assert.equal(JSON.parse(db.prepare('SELECT spent FROM runtime_budget_v1').get().spent).outputBytes, 64 * 1024);
        assert.equal(new FixtureRunEvents(db).latest(scope.runId).kind, 'failed');
        assert.deepEqual(await recovered.dispatch(scope, takeover, 250), { status: 'closed' });
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
    }
});
