const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const repo = path.resolve(__dirname, '..');
const dist = path.join(repo, 'dist');
const load = name => require(path.join(dist, 'v2/runtime', name + '.js'));
const { createSourceManifest } = load('source-manifest');
const { freezePacket, canonicalJson } = load('packet-seal');
const { approvePlan, reviewPlan } = load('plan-approval');
const { prepareRealProjectProfile } = load('project-profile');
const { acceptProjectAcceptance, signProjectAcceptance } = (() => {
    const pr = load('project-runner');
    return { acceptProjectAcceptance: pr.verifyProjectAcceptance, signProjectAcceptance: pr.prepareProjectCandidateVerification };
})();
const { WorkflowStore, verifyWorkflowTaskApproval, workflowTaskApprovalKey } = load('workflow-store');
const { runNextWorkflowTask } = load('workflow-orchestrator');

const sha = v => createHash('sha256').update(v).digest('hex');
const key = '1'.repeat(64);
const image = 'a'.repeat(64);
const dep = 'b'.repeat(64);

function entry(p, text) {
    const bytes = Buffer.from(text);
    return { path: p, bytes: bytes.length, sha256: sha(bytes), contentBase64: bytes.toString('base64') };
}

function makeFixture(t) {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'framer-dec04-rel-'));
    const db = new Database(path.join(temp, 'workflow.sqlite'));
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    t.after(() => {
        db.close();
        fs.rmSync(temp, { recursive: true, force: true });
    });

    const lock = entry('package-lock.json', '{"lockfileVersion":3,"packages":{}}');
    const cfg = entry('tsconfig.json', '{"compilerOptions":{"strict":true}}');
    const app = entry('src/app.ts', 'export const x: number = 1;');
    const helper = entry('src/helper.ts', 'export const y: number = 2;');
    const cSpec = entry('tests/candidate.oracle.json', JSON.stringify({ schemaVersion: 1, cases: [{ entry: 'src/app.ts', name: 'default', args: [], expected: 1 }] }));
    const iSpec = entry('tests/independent.oracle.json', JSON.stringify({ schemaVersion: 1, cases: [{ entry: 'src/app.ts', name: 'default', args: [], expected: 1 }] }));
    const base = createSourceManifest([lock, cfg, app, helper, cSpec, iSpec]);
    const profile = prepareRealProjectProfile(base, {
        repoRootId: 'rel-fixture', imageDigest: image, dependencyLayerDigest: dep,
        lockfilePath: lock.path, lockfileSha256: lock.sha256, tsconfigPath: cfg.path, tsconfigSha256: cfg.sha256,
        editablePaths: ['src/app.ts', 'src/helper.ts'], expectedAbsentPaths: [], protectedTestPaths: ['tests/candidate.oracle.json', 'tests/independent.oracle.json'],
        compileArgv: ['/usr/local/bin/node', '/workspace/node_modules/typescript/bin/tsc', '--project', '/workspace/tsconfig.json', '--noEmit', '--incremental', 'false'],
        testArgv: ['/usr/local/bin/node', '--test', '--test-concurrency=1', '/workspace/tests/candidate.oracle.json', '/workspace/tests/independent.oracle.json'],
        cwd: '/workspace', network: 'none', envAllowlist: ['NODE_ENV=test'], maxDiagnosticBytes: 4096, timeoutMs: 7000, memoryMb: 512, pidsLimit: 64,
    });
    const packet = freezePacket({
        implementationPacket: {
            authoritativeTask: {
                rawTask: 'Reliability fixture', specificationCompleteness: 'ARCHITECT_SPECIFIED',
                unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
                authoritativeAcceptanceCriteria: { status: 'POPULATED', items: ['Pass'] },
            },
            persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
        },
    }, base.sha256);
    const bundle = {
        schemaVersion: 1, packet,
        proposal: {
            schemaVersion: 1,
            tasks: [
                { id: 'repair', summary: 'Repair', dependsOn: [], acceptanceCriteria: [0] },
                { id: 'follow-up', summary: 'Follow-up', dependsOn: ['repair'], acceptanceCriteria: [] },
            ],
        },
    };
    const review = reviewPlan(bundle, { expectedRevision: base.sha256, expectedSha256: packet.sha256 });
    const protectedInputsSha256 = sha(canonicalJson(profile.protectedTestPaths.map(p => [p, base.files.find(f => f.path === p).sha256, p === 'tests/independent.oracle.json'])));
    return { db, base, profile, packet, bundle, review, protectedInputsSha256 };
}

const budget = { wallMs: 60000, toolCalls: 10, modelCalls: 5, modelTokens: 50000, retries: 0, outputBytes: 100000 };
const headroom = { wallMs: 10000, toolCalls: 2, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 4096 };

test('rejects expired approvals, changed source revisions, and duplicate dispatch while active', t => {
    const f = makeFixture(t);
    let now = Date.now();
    const store = new WorkflowStore(f.db, () => now);
    store.create({
        id: 'wf-1', bundle: f.bundle, sourceRevision: f.base.sha256,
        packetSha256: f.packet.sha256, proposalSha256: f.review.proposalSha256,
        scopes: { repair: ['src/app.ts', 'src/helper.ts'], 'follow-up': ['src/helper.ts'] },
        reviewedPaths: ['src/app.ts', 'src/helper.ts'],
    });

    // Expired approval rejected before claim
    const scope0 = { workflow: 'wf-1', task: 'repair', priorAttempt: null, inputRevision: f.base.sha256, writePaths: ['src/app.ts', 'src/helper.ts'], packetSha256: f.packet.sha256, proposalSha256: f.review.proposalSha256 };
    const approvalKey = workflowTaskApprovalKey(scope0, f.profile.profileSha256, f.protectedInputsSha256, key);
    const expiredApproval = approvePlan(f.bundle, {
        expectedRevision: f.base.sha256, expectedSha256: f.packet.sha256, expectedProposalSha256: f.review.proposalSha256,
        mode: 'native-podman', allowNativePodman: true, approvalKey, now: now - 20 * 60 * 1000,
    });
    assert.throws(() => store.claim('wf-1', 'owner-1', 60000, budget, headroom, scope => verifyWorkflowTaskApproval(scope, {
        bundle: f.bundle, approval: expiredApproval, sourceRevision: f.base.sha256,
        profileSha256: f.profile.profileSha256, protectedInputsSha256: f.protectedInputsSha256, ownerKey: key,
    })), /expired/i);

    // Changed source revision rejected
    const validApproval = approvePlan(f.bundle, {
        expectedRevision: f.base.sha256, expectedSha256: f.packet.sha256, expectedProposalSha256: f.review.proposalSha256,
        mode: 'native-podman', allowNativePodman: true, approvalKey, now,
    });
    assert.throws(() => verifyWorkflowTaskApproval(scope0, {
        bundle: f.bundle, approval: validApproval, sourceRevision: '9'.repeat(64),
        profileSha256: f.profile.profileSha256, protectedInputsSha256: f.protectedInputsSha256, ownerKey: key,
    }), /mismatch/);

    // Valid claim succeeds; duplicate dispatch while unresolved returns undefined
    const claim = store.claim('wf-1', 'owner-1', 60000, budget, headroom, scope => verifyWorkflowTaskApproval(scope, {
        bundle: f.bundle, approval: validApproval, sourceRevision: f.base.sha256,
        profileSha256: f.profile.profileSha256, protectedInputsSha256: f.protectedInputsSha256, ownerKey: key,
    }));
    assert.ok(claim);
    assert.equal(store.claim('wf-1', 'owner-2', 60000, budget, headroom, () => { throw new Error('must not run'); }), undefined);

    // Stale execution fence and wrong owner rejected
    assert.throws(() => store.reserve(claim.id, 'owner-1', claim.fence + 1, 'candidate', 'r1', { wallMs: 1000, toolCalls: 1, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 100 }), /stale|fence|ownership/i);
    assert.throws(() => store.finish(claim.id, 'wrong-owner', claim.fence, { kind: 'failed' }, key, () => true), /authority/);
    assert.throws(() => store.finish(claim.id, 'owner-1', claim.fence + 1, { kind: 'failed' }, key, () => true), /authority/);

    // Budget exhaustion enforced on candidate reservation (leaves verification headroom)
    for (let i = 0; i < 8; i++) {
        const res = store.reserve(claim.id, 'owner-1', claim.fence, 'candidate', `tc-${i}`, { wallMs: 100, toolCalls: 1, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 100 });
        assert.equal(res.status, 'reserved');
    }
    const exhausted = store.reserve(claim.id, 'owner-1', claim.fence, 'candidate', 'tc-over', { wallMs: 100, toolCalls: 1, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 100 });
    assert.notEqual(exhausted.status, 'reserved');

    // Exact replay vs conflicting replay
    assert.equal(store.finish(claim.id, 'owner-1', claim.fence, { kind: 'failed' }, key, () => true), 'applied');
    assert.equal(store.finish(claim.id, 'owner-1', claim.fence, { kind: 'failed' }, key, () => true), 'replayed');
    assert.throws(() => store.finish(claim.id, 'owner-1', claim.fence, { kind: 'cancelled' }, key, () => true), /conflicts/);

    // Failed predecessor blocks dependent follow-up
    const fuRow = f.db.prepare("SELECT status FROM workflow_tasks_v1 WHERE workflow='wf-1' AND id='follow-up'").get();
    assert.equal(fuRow.status, 'blocked');
});

test('cancellation, cleanup-required, and expired-attempt recovery preserve workflow invariants', async t => {
    const f = makeFixture(t);
    let now = Date.now();
    const store = new WorkflowStore(f.db, () => now);
    store.create({
        id: 'wf-2', bundle: f.bundle, sourceRevision: f.base.sha256,
        packetSha256: f.packet.sha256, proposalSha256: f.review.proposalSha256,
        scopes: { repair: ['src/app.ts', 'src/helper.ts'], 'follow-up': ['src/helper.ts'] },
        reviewedPaths: ['src/app.ts', 'src/helper.ts'],
    });

    const scope0 = { workflow: 'wf-2', task: 'repair', priorAttempt: null, inputRevision: f.base.sha256, writePaths: ['src/app.ts', 'src/helper.ts'], packetSha256: f.packet.sha256, proposalSha256: f.review.proposalSha256 };
    const approvalKey0 = workflowTaskApprovalKey(scope0, f.profile.profileSha256, f.protectedInputsSha256, key);
    const approval0 = approvePlan(f.bundle, {
        expectedRevision: f.base.sha256, expectedSha256: f.packet.sha256, expectedProposalSha256: f.review.proposalSha256,
        mode: 'native-podman', allowNativePodman: true, approvalKey: approvalKey0, now,
    });

    // Worker failure with unconfirmed cleanup returns cleanup-required and leaves attempt unresolved
    const cleanupRes = await runNextWorkflowTask({
        store, workflow: 'wf-2', owner: 'w-1', leaseMs: 60000, budget, headroom,
        verificationHeadroom: headroom,
        verifyFreshApproval: s => verifyWorkflowTaskApproval(s, {
            bundle: f.bundle, approval: approval0, sourceRevision: f.base.sha256,
            profileSha256: f.profile.profileSha256, protectedInputsSha256: f.protectedInputsSha256, ownerKey: key,
        }),
        acceptanceKey: key, signal: new AbortController().signal,
        confirmWorkerCleanup: () => false,
        worker: async () => { throw new Error('simulated worker crash'); },
    });
    assert.equal(cleanupRes.status, 'cleanup-required');
    assert.equal(store.claim('wf-2', 'w-2', 60000, budget, headroom, () => { throw new Error('unresolved attempt'); }), undefined);

    // Expire lease and recover interrupted attempt after cleanup confirmation
    now += 120000;
    assert.throws(() => store.recoverExpired(cleanupRes.claim.id, () => false), /unconfirmed/);
    assert.equal(store.recoverExpired(cleanupRes.claim.id, () => true), 'applied');
    assert.equal(store.recoverExpired(cleanupRes.claim.id, () => true), 'replayed');
    assert.equal(f.db.prepare("SELECT status FROM workflow_tasks_v1 WHERE workflow='wf-2' AND id='repair'").get().status, 'failed');
    assert.equal(f.db.prepare("SELECT status FROM workflow_tasks_v1 WHERE workflow='wf-2' AND id='follow-up'").get().status, 'blocked');

    // Cancellation prevents verified finish
    const store3 = new WorkflowStore(f.db);
    store3.create({
        id: 'wf-3', bundle: f.bundle, sourceRevision: f.base.sha256,
        packetSha256: f.packet.sha256, proposalSha256: f.review.proposalSha256,
        scopes: { repair: ['src/app.ts', 'src/helper.ts'], 'follow-up': ['src/helper.ts'] },
        reviewedPaths: ['src/app.ts', 'src/helper.ts'],
    });
    const scope3 = { workflow: 'wf-3', task: 'repair', priorAttempt: null, inputRevision: f.base.sha256, writePaths: ['src/app.ts', 'src/helper.ts'], packetSha256: f.packet.sha256, proposalSha256: f.review.proposalSha256 };
    const approvalKey3 = workflowTaskApprovalKey(scope3, f.profile.profileSha256, f.protectedInputsSha256, key);
    const approval3 = approvePlan(f.bundle, {
        expectedRevision: f.base.sha256, expectedSha256: f.packet.sha256, expectedProposalSha256: f.review.proposalSha256,
        mode: 'native-podman', allowNativePodman: true, approvalKey: approvalKey3,
    });
    const claim3 = store3.claim('wf-3', 'w-3', 60000, budget, headroom, s => verifyWorkflowTaskApproval(s, {
        bundle: f.bundle, approval: approval3, sourceRevision: f.base.sha256,
        profileSha256: f.profile.profileSha256, protectedInputsSha256: f.protectedInputsSha256, ownerKey: key,
    }));
    store3.requestCancellation('wf-3');
    assert.throws(() => store3.finish(claim3.id, 'w-3', claim3.fence, { kind: 'verified', receipt: { body: {}, signature: '0'.repeat(64) } }, key, () => true), /cancellation is pending/);
    assert.equal(store3.finish(claim3.id, 'w-3', claim3.fence, { kind: 'cancelled' }, key, () => true), 'applied');
    assert.equal(f.db.prepare("SELECT status FROM workflow_tasks_v1 WHERE workflow='wf-3' AND id='follow-up'").get().status, 'cancelled');
});
