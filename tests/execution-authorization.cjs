const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { ExecutionAuthorizationStore } = require(path.join(runtime, 'execution-authorization.js'));
const { freezePacket } = require(path.join(runtime, 'packet-seal.js'));
const { approvePlan, reviewPlan } = require(path.join(runtime, 'plan-approval.js'));
const { RunLeaseStore } = require(path.join(runtime, 'run-lease.js'));

const project = '11111111-1111-1111-1111-111111111111';
const otherProject = '22222222-2222-2222-2222-222222222222';
const timestamp = '2026-01-01T00:00:00.000Z';

function reviewed(mode = 'fixture', projectId = null) {
    const sourceRevision = 'a'.repeat(64);
    const state = projectId === null ? {} : { chatLedger: {
        schemaVersion: 1, source: 'chatledger', capturedAt: timestamp,
        project: { id: projectId, name: 'Fixture project', updatedAt: timestamp }, tasks: { status: 'available', items: [] },
    } };
    const packet = freezePacket({ implementationPacket: {
        authoritativeTask: {
            rawTask: 'Preserve the report status', specificationCompleteness: 'ARCHITECT_SPECIFIED',
            unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
            authoritativeAcceptanceCriteria: { status: 'POPULATED', items: ['The report returns ready.'] },
        },
        persistentProjectState: state, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    } }, sourceRevision);
    const bundle = { schemaVersion: 1, packet, proposal: { schemaVersion: 1, tasks: [
        { id: 'verify', summary: 'Verify the report status', dependsOn: [], acceptanceCriteria: [0] },
    ] } };
    const trust = { expectedRevision: sourceRevision, expectedSha256: packet.sha256 };
    const proposalSha256 = reviewPlan(bundle, trust).proposalSha256;
    const approvalKey = randomBytes(32).toString('hex');
    const approval = approvePlan(bundle, { ...trust, expectedProposalSha256: proposalSha256, mode, approvalKey, now: 1000 });
    const scope = {
        ownerId: 'project-owner', projectId, runId: 'fixture-run', sourceRevision, packetSha256: packet.sha256,
        proposalSha256, mode, operations: mode === 'fixture' ? ['fixture.test'] : ['assisted.export'],
    };
    return { scope, issuance: { bundle, approval, approvalKey, expiresAt: 1500 } };
}

test('explicit fixture permit is separate from review and scoped to its current run lease', (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const clock = () => 1000;
    const key = randomBytes(32).toString('hex');
    const authorizations = new ExecutionAuthorizationStore(db, key, clock);
    const leases = new RunLeaseStore(db, clock);
    const { scope, issuance } = reviewed();
    const { lease } = leases.acquire(scope.runId, 'worker', 'lease-1', 2000);
    const consume = (permit, expected = scope, owner = 'worker', fence = lease.fence) =>
        authorizations.consume(permit, expected, owner, fence);

    assert.throws(() => consume(issuance.approval), /authorization format/);
    assert.throws(() => authorizations.requireOperation(scope, 'worker', lease.fence, 'fixture.test'), /has not been consumed/);
    assert.throws(() => authorizations.issue({ ...scope, mode: 'managed' }, issuance), /mode is unavailable/);
    assert.throws(() => authorizations.issue({ ...scope, operations: ['shell.run'] }, issuance), /authorization operations/);
    assert.throws(() => authorizations.issue(scope, { ...issuance, expiresAt: issuance.approval.expiresAt + 1 }),
        /reviewed approval window/);
    assert.throws(() => authorizations.issue(scope, { ...issuance, approval: null }), /approval bundle/);
    assert.throws(() => new ExecutionAuthorizationStore(db, issuance.approvalKey, clock).issue(scope, issuance), /separate signing key/);

    const permit = authorizations.issue(scope, issuance);
    assert.equal(permit.signature.length, 64);
    assert.ok(!JSON.stringify(permit).includes(key));
    for (const changed of [
        { ownerId: 'another-owner' }, { projectId: project }, { runId: 'different-run' }, { sourceRevision: 'f'.repeat(40) },
        { packetSha256: 'c'.repeat(64) }, { proposalSha256: 'b'.repeat(64) }, { mode: 'assisted', operations: ['assisted.export'] },
    ]) {
        assert.throws(() => consume(permit, { ...scope, ...changed }), /requested scope or signing key/);
        assert.throws(() => consume({ ...permit, scope: { ...scope, ...changed } }, { ...scope, ...changed }), /signing key/);
    }
    assert.throws(() => consume({ ...permit, expiresAt: permit.expiresAt + 1 }), /signing key/);
    assert.throws(() => consume({ ...permit, metadata: 'shell' }), /authorization format/);
    assert.throws(() => consume(permit, scope, 'wrong-worker'), /lease is stale/);
    assert.throws(() => consume(permit, scope, 'worker', lease.fence + 1), /lease is stale/);
    assert.throws(() => leases.withOwnership(scope.runId, 'worker', lease.fence, () => {
        consume(permit);
        throw new Error('rollback admission');
    }), /rollback admission/);
    assert.deepEqual(consume(permit), { authorizationId: permit.permitId, expiresAt: permit.expiresAt, mode: 'fixture' });
    assert.throws(() => consume(permit), /already consumed/);
    assert.throws(() => consume(authorizations.issue(scope, issuance)), /already admitted/);
    assert.throws(() => authorizations.requireOperation(scope, 'worker', lease.fence, 'assisted.export'), /outside the authorized scope/);

    const late = { ...scope, runId: 'late-run' };
    const latePermit = authorizations.issue(late, issuance);
    const laterClock = () => latePermit.expiresAt;
    const later = new ExecutionAuthorizationStore(db, key, laterClock);
    const lateLease = new RunLeaseStore(db, laterClock).acquire(late.runId, 'worker', 'lease-late', 2000).lease;
    assert.throws(() => later.consume(latePermit, late, 'worker', lateLease.fence), /outside its validity window/);
});

test('admission binds ChatLedger project and assisted operation subset, and survives scope-checked lease turnover', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framer-execution-permit-'));
    const file = path.join(dir, 'fixture.sqlite');
    let db = new Database(file);
    t.after(() => {
        if (db.open) db.close();
        for (const suffix of ['', '-journal', '-shm', '-wal']) fs.rmSync(file + suffix, { force: true });
        fs.rmdirSync(dir);
    });
    let now = 1010;
    const clock = () => now;
    const key = randomBytes(32).toString('hex');
    const { scope, issuance } = reviewed('assisted', project);
    const authorizations = new ExecutionAuthorizationStore(db, key, clock);
    assert.throws(() => authorizations.issue({ ...scope, projectId: otherProject }, issuance), /does not match the packet/);
    assert.throws(() => authorizations.issue({ ...scope, projectId: null }, issuance), /does not match the packet/);
    assert.throws(() => authorizations.issue({ ...scope, operations: ['assisted.export', 'assisted.export'] }, issuance), /operations/);
    const permit = authorizations.issue(scope, issuance);
    const oldLease = new RunLeaseStore(db, clock).acquire(scope.runId, 'first', 'lease-1', 25).lease;
    authorizations.consume(permit, scope, 'first', oldLease.fence);
    db.close();

    now = 1036;
    db = new Database(file);
    const reopened = new ExecutionAuthorizationStore(db, key, clock);
    const lease = new RunLeaseStore(db, clock).acquire(scope.runId, 'second', 'lease-2', 1000).lease;
    assert.equal(lease.fence, oldLease.fence + 1);
    assert.throws(() => reopened.requireOperation(scope, 'first', oldLease.fence, 'assisted.export'), /lease is stale/);
    assert.throws(() => reopened.consume(permit, scope, 'second', lease.fence), /already consumed/);
    const operation = (scope, requested = 'assisted.export') => reopened.requireOperation(scope, 'second', lease.fence, requested);
    assert.equal(operation(scope).authorizationId, permit.permitId);
    assert.throws(() => operation(scope, 'assisted.import'), /outside the authorized scope/);
    assert.throws(() => operation({ ...scope, operations: ['assisted.export', 'assisted.import'] }), /signing key/);
    now = 1035;
    assert.throws(() => operation(scope), /clock regression/);
    now = permit.expiresAt;
    assert.throws(() => operation(scope), /authorization has expired/);
    now--;
    assert.throws(() => operation(scope), /clock regression/);
    now += 10;
    db.prepare('UPDATE runtime_execution_admission_v1 SET permit = ? WHERE run_id = ?').run('{}', scope.runId);
    assert.throws(() => operation(scope), /authorization format/);
});
