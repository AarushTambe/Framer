const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const load = name => require(path.join(runtime, name + '.js'));
const { createSourceManifest } = load('source-manifest');
const { canonicalJson, freezePacket } = load('packet-seal');
const { approvePlan, reviewPlan } = load('plan-approval');
const { verifyProjectAcceptance } = load('project-runner');
const { WorktreePromotion, promotionApprovalKey, renderPromotionReview } = load('worktree-promotion');
const { createLocalAtomicWorktree } = load('worktree-adapter');

const sha = value => createHash('sha256').update(value).digest('hex');
const file = 'src/app.ts';
const created = 'src/added.ts';
const oracle = 'tests/spec.cjs';

function entry(relPath, text) {
    const bytes = Buffer.from(text);
    return { path: relPath, bytes: bytes.length, sha256: sha(bytes), contentBase64: bytes.toString('base64') };
}

function setup(t, hookOptions = {}) {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'framer-wt-adapter-'));
    const worktreeRoot = path.join(temp, 'worktree');
    fs.mkdirSync(path.join(worktreeRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(worktreeRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(worktreeRoot, '.git'), 'gitdir: ../repo/.git/worktrees/wt-1\n');
    const originalText = 'export const value = 1;\n';
    const changedText = 'export const value = 2;\n';
    const createdText = 'export const extra = 3;\n';
    const oracleText = '// protected\n';
    fs.writeFileSync(path.join(worktreeRoot, file), originalText);
    fs.writeFileSync(path.join(worktreeRoot, oracle), oracleText);

    const journalDb = new Database(path.join(temp, 'promotion.sqlite'));
    journalDb.pragma('synchronous = FULL');
    const stateDb = new Database(path.join(temp, 'worktree-state.sqlite'));
    stateDb.pragma('synchronous = FULL');
    t.after(() => {
        journalDb.close();
        stateDb.close();
        fs.rmSync(temp, { recursive: true, force: true });
    });

    const original = entry(file, originalText);
    const changed = entry(file, changedText);
    const newFile = entry(created, createdText);
    const oracleEntry = entry(oracle, oracleText);
    const base = createSourceManifest([original, oracleEntry]);
    const candidate = createSourceManifest([changed, newFile, oracleEntry]);

    const acceptanceKey = '3'.repeat(64);
    const ownerKey = '4'.repeat(64);
    const acceptance = {
        schemaVersion: 1, runId: 'run-1', baseRevision: base.sha256, candidateRevision: candidate.sha256,
        profileSha256: '5'.repeat(64), protectedInputsSha256: '6'.repeat(64), changedPaths: [created, file],
        checks: ['compile', 'candidate-test', 'independent-test'],
    };
    const acceptanceSignature = createHmac('sha256', Buffer.from(acceptanceKey, 'hex'))
        .update('framer:project-verification:v1\n').update(canonicalJson(acceptance)).digest('hex');
    const target = { id: 'isolated-worktree-1', repositoryId: 'fixture', revision: 'a'.repeat(40), isolated: true };
    const reviewedDiff = renderPromotionReview(base, candidate);
    const scope = {
        runId: acceptance.runId, target, baseRevision: base.sha256, candidateRevision: candidate.sha256,
        candidateSha256: sha(canonicalJson(candidate)),
        acceptanceSha256: verifyProjectAcceptance(acceptance, acceptanceSignature, acceptanceKey),
        diffSha256: sha(reviewedDiff),
    };
    const packet = freezePacket({
        implementationPacket: {
            authoritativeTask: {
                rawTask: 'Promote verified edit', specificationCompleteness: 'ARCHITECT_SPECIFIED',
                unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
                authoritativeAcceptanceCriteria: { status: 'POPULATED', items: ['Preserve protected inputs'] },
            },
            persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
        },
    }, base.sha256);
    const bundle = {
        schemaVersion: 1, packet,
        proposal: { schemaVersion: 1, diagnosticClaim: 'Synthetic', tasks: [{ id: 'apply', summary: 'Apply', dependsOn: [], acceptanceCriteria: [0] }] },
    };
    const trust = { expectedRevision: base.sha256, expectedSha256: packet.sha256 };
    const proposalSha256 = reviewPlan(bundle, trust).proposalSha256;
    const approval = approvePlan(bundle, {
        ...trust, expectedProposalSha256: proposalSha256, mode: 'native-podman',
        allowNativePodman: true, approvalKey: promotionApprovalKey(scope, ownerKey),
    });

    const lockPath = path.join(temp, 'worktree.lock');
    const makeAdapter = (hooks = {}) => createLocalAtomicWorktree({
        worktreeRoot, stateDb, lockPath, target, requireGitWorktree: true, ...hooks,
    });
    const options = {
        base, candidate, scope, reviewedDiff, acceptance, acceptanceSignature, acceptanceKey, ownerKey, bundle, approval,
        packetSha256: packet.sha256, proposalSha256,
    };
    return { temp, worktreeRoot, journalDb, stateDb, lockPath, makeAdapter, options, originalText, changedText, createdText, oracleText };
}

test('local atomic worktree applies, rolls back, and prevents approval replay across journals', t => {
    const f = setup(t);
    const adapter = f.makeAdapter();
    const journal = new WorktreePromotion(f.journalDb, adapter);
    const id = journal.prepare(f.options);

    const secondDb = new Database(path.join(f.temp, 'second-journal.sqlite'));
    secondDb.pragma('synchronous = FULL');
    try {
        const secondJournal = new WorktreePromotion(secondDb, adapter);
        assert.throws(() => secondJournal.prepare(f.options), /already consumed/);
    } finally {
        secondDb.close();
    }

    assert.equal(journal.advance(id, 'apply', () => {}), 'finalized');
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, file), 'utf8'), f.changedText);
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, created), 'utf8'), f.createdText);
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, oracle), 'utf8'), f.oracleText);

    assert.equal(journal.advance(id, 'rollback', () => {}), 'rolled-back');
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, file), 'utf8'), f.originalText);
    assert.equal(fs.existsSync(path.join(f.worktreeRoot, created)), false);
});

test('local atomic worktree detects concurrent owner edit before commit and preserves owner bytes', t => {
    const f = setup(t);
    const ownerBytes = 'export const owner = "kept";\n';
    let injected = false;
    const adapter = f.makeAdapter({
        onBeforeCommitWrite(_op, targetFile) {
            if (!injected && targetFile === file) {
                injected = true;
                fs.writeFileSync(path.join(f.worktreeRoot, file), ownerBytes);
            }
        },
    });
    const journal = new WorktreePromotion(f.journalDb, adapter);
    const id = journal.prepare(f.options);
    assert.equal(journal.advance(id, 'apply', () => {}), 'conflicted');
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, file), 'utf8'), ownerBytes);

    // Rollback of unaffected created file succeeds, while owner-edited file remains intact and journal stays conflicted.
    assert.equal(journal.advance(id, 'rollback', () => {}), 'conflicted');
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, file), 'utf8'), ownerBytes);
    assert.equal(fs.existsSync(path.join(f.worktreeRoot, created)), false);
});

test('local atomic worktree fails closed via O_EXCL when external writer creates expected-absent path', t => {
    const f = setup(t);
    const externalBytes = 'export const external = true;\n';
    let injected = false;
    const adapter = f.makeAdapter({
        onBeforeCommitWrite(_op, targetFile) {
            if (!injected && targetFile === created) {
                injected = true;
                fs.writeFileSync(path.join(f.worktreeRoot, created), externalBytes);
            }
        },
    });
    const journal = new WorktreePromotion(f.journalDb, adapter);
    const id = journal.prepare(f.options);
    assert.equal(journal.advance(id, 'apply', () => {}), 'conflicted');
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, created), 'utf8'), externalBytes);
});

test('local atomic worktree recovers cleanly from crash between file writes and fails closed on unrecorded rename', t => {
    const f = setup(t);
    let crashed = false;
    const baseAdapter = f.makeAdapter();
    const crashingAdapter = {
        ...baseAdapter,
        compareAndSwap(opId, targetFile, before, after) {
            const outcome = baseAdapter.compareAndSwap(opId, targetFile, before, after);
            if (!crashed && targetFile === created) {
                crashed = true;
                throw new Error('Simulated crash after durable CAS receipt');
            }
            return outcome;
        },
    };
    const journal1 = new WorktreePromotion(f.journalDb, crashingAdapter);
    const id = journal1.prepare(f.options);
    assert.throws(() => journal1.advance(id, 'apply', () => {}), /Simulated crash/);

    const adapter2 = f.makeAdapter();
    const journal2 = new WorktreePromotion(f.journalDb, adapter2);
    assert.equal(journal2.advance(id, 'apply', () => {}), 'finalized');
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, file), 'utf8'), f.changedText);
    assert.equal(fs.readFileSync(path.join(f.worktreeRoot, created), 'utf8'), f.createdText);

    // A crash after filesystem rename before CAS receipt persistence must fail closed as conflicted on recovery.
    const f2 = setup(t);
    let crashedBeforeReceipt = false;
    const partialAdapter = f2.makeAdapter({
        onAfterCommitWrite(_op, targetFile) {
            if (!crashedBeforeReceipt && targetFile === created) {
                crashedBeforeReceipt = true;
                throw new Error('Simulated crash before CAS receipt');
            }
        },
    });
    const jPartial = new WorktreePromotion(f2.journalDb, partialAdapter);
    const id2 = jPartial.prepare(f2.options);
    assert.throws(() => jPartial.advance(id2, 'apply', () => {}), /before CAS receipt/);
    assert.equal(new WorktreePromotion(f2.journalDb, f2.makeAdapter()).advance(id2, 'apply', () => {}), 'conflicted');
});

test('local atomic worktree rejects unsafe paths and case collisions', t => {
    const f = setup(t);
    const adapter = f.makeAdapter();
    assert.throws(() => adapter.read('../escape.ts'), /Unsafe worktree/);
    assert.throws(() => adapter.read('.git'), /Unsafe worktree/);
    assert.throws(() => adapter.read('SRC/app.ts'), /collides by case/);
});
