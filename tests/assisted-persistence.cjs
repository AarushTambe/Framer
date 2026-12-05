const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { AssistedPersistence } = require(path.join(runtime, 'assisted-persistence.js'));
const { RunLeaseStore } = require(path.join(runtime, 'run-lease.js'));
const { ExecutionAuthorizationStore } = require(path.join(runtime, 'execution-authorization.js'));
const { freezePacket } = require(path.join(runtime, 'packet-seal.js'));
const { approvePlan, reviewPlan } = require(path.join(runtime, 'plan-approval.js'));

const authorizationKey = 'a'.repeat(64);
const approvalKey = 'b'.repeat(64);
const source = 'c'.repeat(64);
const project = 'a1111111-1111-4111-8111-111111111111';
const target = { taskId: 'b1111111-1111-4111-8111-111111111111', repositoryId: 'c1111111-1111-4111-8111-111111111111' };
const intent = { replacementSha256: 'd'.repeat(64), protectedSha256: 'e'.repeat(64) };
const imported = { artifactSha256: 'f'.repeat(64), evidenceSha256: '0'.repeat(64), provenance: 'assisted-user-reported' };
const payloads = { checkpoint: '1'.repeat(64), observation: '2'.repeat(64), evidence: '3'.repeat(64) };
const remoteReceipt = '4'.repeat(64);
const stepClock = { admit: 1000, intent: 1300, import: 2000, confirm: 2200, checkpoint: 2400, observation: 2600, evidence: 2800 };
const packet = freezePacket({ implementationPacket: {
    authoritativeTask: { rawTask: 'Verify storage', specificationCompleteness: 'ARCHITECT_SPECIFIED',
        unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
        authoritativeAcceptanceCriteria: { status: 'POPULATED', items: ['Keep the source unchanged'] } },
    persistentProjectState: { chatLedger: { schemaVersion: 1, source: 'chatledger', capturedAt: '2026-11-30T00:00:00.000Z',
        project: { id: project, name: 'Persistence fixture', updatedAt: '2026-11-30T00:00:00.000Z' },
        tasks: { status: 'available', items: [] } } },
    repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
} }, source);
const bundle = { schemaVersion: 1, packet, proposal: { schemaVersion: 1, tasks: [
    { id: 'check', summary: 'Check storage', dependsOn: [], acceptanceCriteria: [0] },
] } };
const trust = { expectedRevision: source, expectedSha256: packet.sha256 };
const review = reviewPlan(bundle, trust);
const approval = approvePlan(bundle, { ...trust, expectedProposalSha256: review.proposalSha256, mode: 'assisted', approvalKey, now: 1000 });
const scope = { ownerId: 'project-owner', projectId: project, mode: 'assisted', runId: 'run-a', sourceRevision: source,
    packetSha256: packet.sha256, proposalSha256: review.proposalSha256, operations: ['assisted.export', 'assisted.import'] };

function runStep(filename, step) {
    const db = new Database(filename);
    const now = stepClock[step];
    const leases = new RunLeaseStore(db, () => now);
    const journal = new AssistedPersistence(db, authorizationKey, () => now);
    const lease = leases.acquire(scope.runId, 'worker-' + step, 'lease-' + step, 100);
    assert.equal(lease.status, 'applied');
    const worker = lease.lease;
    try {
        if (step === 'admit') {
            const authorization = new ExecutionAuthorizationStore(db, authorizationKey, () => now);
            const permit = authorization.issue(scope, { bundle, approval, approvalKey, expiresAt: 1500 });
            journal.admit(scope, source, worker, permit);
            assert.throws(() => journal.admit(scope, source, worker, permit), /already consumed/);
        } else if (step === 'intent') {
            assert.deepEqual(journal.beginImport(scope, source, worker, intent), { created: true });
            assert.deepEqual(journal.beginImport(scope, source, worker, intent), { created: false });
            assert.throws(() => journal.beginImport(scope, source, worker, { ...intent, protectedSha256: source }), /Conflicting/);
        } else if (step === 'import') {
            assert.throws(() => journal.recordImport(scope, '9'.repeat(64), worker, intent, imported), /stale/);
            assert.throws(() => journal.recordImport(scope, source, { ...worker, fence: worker.fence - 1 }, intent, imported), /stale/);
            assert.throws(() => journal.beginImport(scope, source, worker, intent), /expired/);
            assert.deepEqual(journal.recover(scope, source, worker).importIntent, intent);
            assert.deepEqual(journal.recordImport(scope, source, worker, intent, imported), { created: true });
            assert.deepEqual(journal.recordImport(scope, source, worker, intent, imported), { created: false });
        } else if (step === 'confirm') {
            assert.deepEqual(journal.recover(scope, source, worker).importReceipt, imported);
            assert.deepEqual(journal.confirmPublication(scope, source, worker, target, payloads), { created: true });
            assert.throws(() => journal.recordPublication(scope, source, worker, 'evidence', payloads.evidence, remoteReceipt), /out of order/);
        } else {
            assert.equal(journal.recover(scope, source, worker).pendingPublication, step);
            assert.throws(() => journal.recordPublication(scope, source, worker, step, source, remoteReceipt), /identical/);
            assert.deepEqual(journal.recordPublication(scope, source, worker, step, payloads[step], remoteReceipt), { created: true });
            assert.deepEqual(journal.recordPublication(scope, source, worker, step, payloads[step], remoteReceipt), { created: false });
            assert.throws(() => journal.recordPublication(scope, source, worker, step, payloads[step], source), /Conflicting/);
        }
        fs.writeSync(process.stdout.fd, 'transition committed\n');
        process.kill(process.pid, 'SIGKILL');
        throw new Error('Fixture process survived abrupt termination.');
    } finally {
        db.close();
    }
}

if (process.argv[2] === '--step') {
    runStep(process.argv[3], process.argv[4]);
} else test('assisted journal recovers exact import and publication receipts across process restarts and backup', async t => {
    const parent = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'framer-assisted-journal-'));
    t.after(() => {
        assert.equal(path.dirname(fs.realpathSync(root)), parent);
        fs.rmSync(root, { recursive: true });
    });
    const filename = path.join(root, 'assisted.db');
    const backup = path.join(root, 'backup.db');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (const step of ['admit', 'intent', 'import', 'confirm', 'checkpoint', 'observation', 'evidence']) {
        const child = spawnSync(process.execPath, [__filename, '--step', filename, step], { env, encoding: 'utf8', timeout: 15000 });
        assert.ifError(child.error);
        assert.equal(child.stdout.trim(), 'transition committed', child.stderr);
        assert.equal(child.stderr, '');
        assert.ok(child.signal === 'SIGKILL' || child.status === 1);
    }
    const stored = new Database(filename);
    try { await stored.backup(backup); } finally { stored.close(); }
    const db = new Database(backup);
    try {
        const journal = new AssistedPersistence(db, authorizationKey, () => 4000);
        const worker = new RunLeaseStore(db, () => 4000).acquire(scope.runId, 'recovery', 'restore', 500).lease;
        const state = journal.recover(scope, source, worker);
        assert.deepEqual(state.importReceipt, imported);
        assert.deepEqual(state.publicationTarget, target);
        assert.deepEqual(state.publicationPayloads, payloads);
        assert.deepEqual(state.publicationReceipts, { checkpoint: remoteReceipt, observation: remoteReceipt, evidence: remoteReceipt });
        assert.equal(state.pendingPublication, null);
        assert.throws(() => journal.recover({ ...scope, ownerId: 'someone-else' }, source, worker), /run scope/);
    } finally { db.close(); }
});
