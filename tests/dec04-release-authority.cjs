const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const repo = path.resolve(__dirname, '..');
const dist = path.join(repo, 'dist');
const runner = path.join(repo, 'scripts/run-dec04-live.cjs');
const load = name => require(path.join(dist, 'v2/runtime', name + '.js'));
const { approvePlan } = load('plan-approval');
const { workflowTaskApprovalKey } = load('workflow-store');
const { promotionApprovalKey } = load('worktree-promotion');
const { acceptProjectQualification, projectLiveQualificationChecks, projectTransportSha256 } = load('project-qualification');
const key = '1'.repeat(64);
const digest = '2'.repeat(64);
const sha = value => createHash('sha256').update(value).digest('hex');

function fixture(t, { noProgress = false, ownerPipe = false } = {}) {
    const temp = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(temp, 'framer-dec04-authority-'));
    t.after(() => {
        assert.equal(path.dirname(fs.realpathSync(dir)), temp);
        fs.rmSync(dir, { recursive: true });
    });
    const artifacts = path.join(dir, 'nested', 'prepared');
    const preload = path.join(dir, 'offline.cjs');
    const trace = path.join(dir, 'io.log');
    fs.writeFileSync(preload, `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const net = require('node:net');
        const child = require('node:child_process');
        const record = value => fs.appendFileSync(${JSON.stringify(trace)}, value + '\\n');
        const forbidden = () => { record('unexpected external I/O'); throw new Error('Offline fixture'); };
        global.fetch = net.Socket.prototype.connect = child.execFile = child.spawn = forbidden;
        const dist = ${JSON.stringify(dist)};
        if (process.env.FRAMER_FIXTURE_INTERRUPT_PROMOTION === '1') {
            const { WorktreePromotion } = require(dist + '/v2/runtime/worktree-promotion.js');
            WorktreePromotion.prototype.advance = () => process.exit(73);
        }
        const { OllamaProvider } = require(dist + '/v2/inference/ollama.js');
        const runtime = require(dist + '/v2/runtime/project-development.js');
        const runProjectDevelopment = runtime.runProjectDevelopment;
        OllamaProvider.prototype.discover = async () => {
            record('discover');
            return [{ model: 'fixture:offline', digest: ${JSON.stringify(digest)} }];
        };
        const actions = [
            { op: 'replace', path: 'src/app.ts', before: 'compute(x, "bad-arg")', after: 'compute(x)' },
            { op: 'replace', path: 'src/helper.ts', before: 'return x * 2;', after: 'return (x * 2) + 5;' },
            { op: 'finish' },
        ];
        OllamaProvider.prototype.generate = async input => {
            record('generate');
            assert.equal(input.expectedModelDigest, ${JSON.stringify(digest)});
            const action = false || ACTION_FROM_FIXTURE;
            assert.ok(action);
            return {
                capability: { provider: 'ollama', model: 'fixture:offline', digest: input.expectedModelDigest, dataBoundary: 'local' },
                output: JSON.stringify(action), outcome: 'complete', usage: { inputTokens: 150, outputTokens: 20 },
            };
        };
        runtime.runProjectDevelopment = options => {
            record('worker');
            const { profile } = options;
            return runProjectDevelopment({ ...options, sandbox: {
                inspect: async () => ({ rootless: true, imageDigest: profile.imageDigest,
                    lockfileSha256: profile.lockfileSha256, dependencyLayers: [profile.dependencyLayerDigest] }),
                execute: async request => {
                    const app = Buffer.from(request.files.find(file => file.path === 'src/app.ts').contentBase64, 'base64').toString();
                    const helper = Buffer.from(request.files.find(file => file.path === 'src/helper.ts').contentBase64, 'base64').toString();
                    const ok = app.includes('return compute(x);') && helper.includes('return (x * 2) + 5;');
                    return { exitCode: ok ? 0 : 1, diagnostics: ok ? '' : 'Still broken', cleanupConfirmed: true,
                        ...(ok && { compiledPaths: ['src/app.ts', 'src/helper.ts'] }) };
                },
                verifyIndependent: async () => ({ passed: true, cleanupConfirmed: true }),
            }});
        };
    `.replace('false || ACTION_FROM_FIXTURE', noProgress
        ? "({ op: 'replace', path: 'src/app.ts', before: 'missing text', after: 'another missing text' })"
        : 'actions.shift()'));
    function invokePhase(interruptPromotion, phase, ...args) {
        const result = spawnSync(process.execPath, ['--require', preload, runner, '--phase', phase, '--artifacts', artifacts, ...args], {
            encoding: 'utf8', timeout: 15000, input: ownerPipe ? key : undefined,
            env: {
                SystemRoot: process.env.SystemRoot,
                TEMP: dir,
                TMP: dir,
                ...(ownerPipe ? { FRAMER_OWNER_KEY_STDIN: '1' } : { FRAMER_PLAN_APPROVAL_KEY: key }),
                FRAMER_OLLAMA_NO_CLOUD: '1',
                ...(interruptPromotion && {FRAMER_FIXTURE_INTERRUPT_PROMOTION:'1'}),
            },
        });
        assert.ifError(result.error);
        return result;
    }
    const invoke=(...args)=>invokePhase(false,...args);
    const interruptPromotion=(...args)=>invokePhase(true,'promote',...args);
    const prepare = () => invoke('prepare', '--model', 'fixture:offline', '--model-digest', digest);
    const read = name => JSON.parse(fs.readFileSync(path.join(artifacts, name), 'utf8'));
    const write = (name, data) => {
        const file = path.join(artifacts, name);
        fs.writeFileSync(file, JSON.stringify(data));
        return file;
    };
    const log = () => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n') : [];
    function withLedger(operation) {
        const db = new Database(path.join(artifacts, 'workflow.sqlite'), { fileMustExist: true });
        try {
            return operation(db);
        } finally {
            db.close();
        }
    }
    return { artifacts, invoke, interruptPromotion, prepare, read, write, log, withLedger };
}

function sign(f, approvalKey) {
    const review = f.read('review-display.json');
    return approvePlan(f.read('bundle.json'), {
        expectedRevision: review.sourceRevision,
        expectedSha256: review.packetSha256,
        expectedProposalSha256: review.proposalSha256,
        mode: 'native-podman',
        allowNativePodman: true,
        approvalKey,
    });
}

function assertDenied(result, message) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
}

function qualify(f) {
    const profile = f.read('profile.json');
    const tap = [
        ...projectLiveQualificationChecks.map((check, i) => `ok ${i + 1} - project live: ${check}`),
        '# tests 5', '# fail 0', '# skipped 0', '# profile-sha256=' + profile.profileSha256,
        '# image-digest=' + profile.imageDigest, '# transport-sha256=' + projectTransportSha256(profile),
    ].join('\n');
    // Exercise the real qualification verifier with synthetic evidence.
    f.write('project-qualification.json', acceptProjectQualification({ tap, profile, key, evidenceSha256: sha(tap) }));
}

test('prepare creates a new destination and rejects invalid phases and an existing fixture', t => {
    const f = fixture(t);
    const invalid = f.invoke('unknown');
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.match(invalid.stderr, /Usage:/);
    assert.equal(fs.existsSync(f.artifacts), false);
    const first = f.prepare();
    assert.equal(first.status, 0, first.stderr);
    const review = f.read('review-display.json');
    const sentinel = path.join(f.artifacts, 'source', 'keep.txt');
    fs.writeFileSync(sentinel, 'existing');
    assertDenied(f.prepare(), /EEXIST/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'existing');
    assert.deepEqual(f.read('review-display.json'), review);
    assert.deepEqual(f.log(), []);
});

test('task and promotion approvals are distinct and checked before dispatch or snapshot writes', t => {
    const f = fixture(t, { ownerPipe: true });
    const prepared = f.prepare();
    assert.equal(prepared.status, 0, prepared.stderr);
    const review = f.read('review-display.json');
    const normalApproval = f.write('plain-plan.json', sign(f, key));
    const scopedKey = (scope, execution = review.executionSha256) =>
        workflowTaskApprovalKey(scope, review.profileSha256, review.protectedInputsSha256, key, execution);
    const taskApproval = f.write('task-approval.json', sign(f, scopedKey(review.taskScope)));
    assertDenied(f.invoke('run'), /independently signed --task-approval/);
    assertDenied(f.invoke('run', '--task-approval', normalApproval), /does not match/);
    const wrongWorkflow = f.write('wrong-workflow.json', sign(f, scopedKey({ ...review.taskScope, workflow: 'another-workflow' })));
    assertDenied(f.invoke('run', '--task-approval', wrongWorkflow), /does not match/);
    const wrongExecution = f.write('wrong-execution.json', sign(f, scopedKey(review.taskScope, '3'.repeat(64))));
    assertDenied(f.invoke('run', '--task-approval', wrongExecution), /does not match/);
    assertDenied(f.invoke('promote'), /independently signed --promotion-approval/);
    assertDenied(f.invoke('promote', '--promotion-approval', taskApproval), /completed verified repair/);
    assert.deepEqual(f.log(), []);

    f.write('project-qualification.json', {});
    assertDenied(f.invoke('run', '--task-approval', taskApproval), /qualification does not match/);
    qualify(f);
    f.withLedger(db => db.prepare("UPDATE workflow_tasks_v1 SET scope=? WHERE id='repair'").run('["src/helper.ts"]'));
    assertDenied(f.invoke('run', '--task-approval', taskApproval), /differs from the prepared repair scope/);
    assert.deepEqual(f.log(), []);
    f.withLedger(db => {
        assert.equal(db.prepare('SELECT count(*) AS count FROM workflow_attempts_v1').get().count, 0);
        db.prepare("UPDATE workflow_tasks_v1 SET scope=? WHERE id='repair'").run(JSON.stringify(review.taskScope.writePaths));
    });

    const ran = f.invoke('run', '--task-approval', taskApproval);
    assert.equal(ran.status, 1, ran.stderr);
    assert.equal(f.read('live-report.json').status, 'awaiting-promotion-approval', ran.stdout + ran.stderr);
    assert.deepEqual(f.log(), ['discover', 'worker', 'generate', 'generate', 'generate']);
    const { scope } = f.read('promotion-review.json');
    const followUpPending = () => f.withLedger(db => assert.deepEqual(
        db.prepare("SELECT status, latest, attempts FROM workflow_tasks_v1 WHERE id='follow-up'").get(),
        { status: 'pending', latest: null, attempts: 0 },
    ));
    followUpPending();
    const handoffReview = f.read('follow-up-review.json');
    assert.deepEqual(handoffReview.taskScope.prerequisite, { task: 'repair', attempt: scope.runId });
    assert.deepEqual(handoffReview.taskScope.writePaths, []);
    assert.equal(handoffReview.taskScope.inputRevision, scope.candidateRevision);
    for (const artifact of ['review.json', 'verified-source.json', 'promotion-review.json', 'follow-up-review.json', 'live-report.json']) {
        fs.unlinkSync(path.join(f.artifacts, artifact));
    }
    const recovered = f.invoke('run', '--task-approval', taskApproval);
    assert.equal(recovered.status, 1, recovered.stderr);
    assert.equal(recovered.stderr, '');
    assert.equal(f.read('live-report.json').dispatchStatus, 'recovered-review');
    assert.deepEqual(f.read('promotion-review.json').scope, scope);
    assert.deepEqual(f.read('follow-up-review.json'), handoffReview);
    followUpPending();
    assert.deepEqual(f.log(), ['discover', 'worker', 'generate', 'generate', 'generate']);

    assertDenied(f.invoke('promote', '--promotion-approval', taskApproval), /does not match/);
    const wrongCandidate = f.write('wrong-candidate.json', sign(f, promotionApprovalKey({ ...scope, candidateSha256: digest }, key)));
    assertDenied(f.invoke('promote', '--promotion-approval', wrongCandidate), /does not match/);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'snapshot.sqlite')), false);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'promotion-journal.sqlite')), false);

    const promotionApproval = f.write('promotion-approval.json', sign(f, promotionApprovalKey(scope, key)));
    f.withLedger(db => db.prepare("UPDATE workflow_tasks_v1 SET status='running' WHERE id='repair'").run());
    assertDenied(f.invoke('promote', '--promotion-approval', promotionApproval), /completed verified repair/);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'snapshot.sqlite')), false);
    f.withLedger(db => db.prepare("UPDATE workflow_tasks_v1 SET status='completed' WHERE id='repair'").run());

    const original = path.join(f.artifacts, 'source/src/app.ts');
    const originalBytes = fs.readFileSync(original);
    fs.appendFileSync(original, '\n// Unexpected change\n');
    assertDenied(f.invoke('promote', '--promotion-approval', promotionApproval), /Prepared source changed/);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'snapshot.sqlite')), false);
    fs.writeFileSync(original, originalBytes);
    assertDenied(f.invoke('promote', '--promotion-approval', promotionApproval), /independently verified handoff/);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'snapshot.sqlite')), false);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'promotion-journal.sqlite')), false);

    const handoff = expected => f.invoke('follow-up', '--follow-up-approval', expected);
    const validScope = handoffReview.taskScope;
    const signedHandoff = (name, scopeToSign) => f.write(name, sign(f, scopedKey(scopeToSign)));
    const followUpApproval = signedHandoff('follow-up-approval.json', validScope);
    assertDenied(handoff(taskApproval), /does not match/);
    assertDenied(handoff(promotionApproval), /does not match/);
    assertDenied(handoff(signedHandoff('stale-revision.json', { ...validScope, inputRevision: review.sourceRevision })), /does not match/);
    assertDenied(handoff(signedHandoff('stale-predecessor.json', { ...validScope,
        prerequisite: { task: 'repair', attempt: 'old-repair' } })), /does not match/);
    followUpPending();
    const repaired = handoff(followUpApproval);
    assert.equal(repaired.status, 1, repaired.stderr);
    assert.equal(repaired.stderr, '');
    const checkpointReport = f.read('follow-up-report.json');
    assert.equal(checkpointReport.status, 'checkpoint-verified', repaired.stdout);
    assert.deepEqual(checkpointReport.outcome, {
        kind: 'checkpoint-handoff', prerequisite: validScope.prerequisite,
        revision: scope.candidateRevision, acceptanceSha256: scope.acceptanceSha256,
    });
    assert.equal(checkpointReport.dispatchStatus, 'finished');
    const verifiedAttempt = checkpointReport.requiredTasks.find(task => task.id === 'follow-up');
    f.withLedger(db => {
        const budget = db.prepare('SELECT caps,spent FROM runtime_budget_v1 WHERE run_id=?').get(verifiedAttempt.latest);
        assert.equal(JSON.parse(budget.caps).modelCalls, 0);
        assert.equal(JSON.parse(budget.spent).modelCalls, 0);
        assert.equal(JSON.parse(budget.spent).toolCalls, 1);
        assert.equal(db.prepare('SELECT count(*) AS count FROM workflow_verified_source_v1').get().count, 1);
    });
    fs.unlinkSync(path.join(f.artifacts, 'follow-up-report.json'));
    assert.equal(handoff(followUpApproval).status, 1);
    assert.deepEqual(f.read('follow-up-report.json'), { ...checkpointReport, dispatchStatus: 'replayed' });

    const checkpoint = f.withLedger(db => {
        const row = db.prepare('SELECT receipt FROM workflow_verified_checkpoint_v1 WHERE attempt=?').get(scope.runId);
        db.prepare('UPDATE workflow_verified_checkpoint_v1 SET receipt=? WHERE attempt=?').run('{}', scope.runId);
        return row.receipt;
    });
    assertDenied(handoff(followUpApproval), /source or sealed receipt differs/);
    assertDenied(f.invoke('promote', '--promotion-approval', promotionApproval), /source or sealed receipt differs/);
    f.withLedger(db => db.prepare('UPDATE workflow_verified_checkpoint_v1 SET receipt=? WHERE attempt=?').run(checkpoint, scope.runId));
    const terminal = f.withLedger(db => {
        const row = db.prepare('SELECT result FROM workflow_attempts_v1 WHERE id=?').get(scope.runId);
        const changed = JSON.parse(row.result);
        changed.receipt.signature = '0'.repeat(64);
        db.prepare('UPDATE workflow_attempts_v1 SET result=? WHERE id=?').run(JSON.stringify(changed), scope.runId);
        return row.result;
    });
    assertDenied(handoff(followUpApproval), /Invalid project acceptance receipt/);
    f.withLedger(db => db.prepare('UPDATE workflow_attempts_v1 SET result=? WHERE id=?').run(terminal, scope.runId));

    assertDenied(f.invoke('promote', '--promotion-approval', followUpApproval), /does not match/);
    assert.equal(f.interruptPromotion('--promotion-approval', promotionApproval).status,73);
    assert.equal(fs.existsSync(path.join(f.artifacts, 'promotion-report.json')), false);
    const done = f.invoke('promote', '--promotion-approval', promotionApproval);
    assert.equal(done.status, 0, done.stderr);
    const finalReport = f.read('promotion-report.json');
    assert.equal(finalReport.status, 'completed');
    assert.deepEqual(finalReport.requiredTasks, checkpointReport.requiredTasks);
    assert.deepEqual(finalReport.handoff, checkpointReport.outcome);
    assert.equal(finalReport.snapshotIntegration.state, 'finalized');
    assert.equal(finalReport.snapshotIntegration.candidateRevision, scope.candidateRevision);
    const materialized = finalReport.snapshotIntegration.materializedWorkspace;
    assert.match(fs.readFileSync(path.join(materialized, 'src/app.ts'), 'utf8'), /return compute\(x\);/);
    assert.match(fs.readFileSync(path.join(materialized, 'src/helper.ts'), 'utf8'), /return \(x \* 2\) \+ 5;/);
    assert.equal(f.invoke('promote', '--promotion-approval', promotionApproval).status, 0);
    assert.equal(f.read('promotion-report.json').snapshotIntegration.promotionId, finalReport.snapshotIntegration.promotionId);
    assert.equal(finalReport.originalUnchanged, true);
    assert.deepEqual(f.log(), ['discover', 'worker', 'generate', 'generate', 'generate']);
});

test('the hardened runner reports owner failure diagnostics and blocked follow-up', t => {
    const f = fixture(t, { noProgress: true });
    assert.equal(f.prepare().status, 0);
    qualify(f);
    const review = f.read('review-display.json');
    const signingKey = workflowTaskApprovalKey(review.taskScope, review.profileSha256,
        review.protectedInputsSha256, key, review.executionSha256);
    const taskApproval = f.write('task-approval.json', sign(f, signingKey));
    const run = f.invoke('run', '--task-approval', taskApproval);
    assert.equal(run.status, 1, run.stderr);
    const report = f.read('live-report.json');
    assert.equal(report.status, 'failed', run.stdout);
    assert.ok(report.diagnostics.terminalReason);
    assert.equal(report.requiredTasks[1].status, 'blocked');
    assertDenied(f.invoke('follow-up', '--follow-up-approval', taskApproval), /completed verified repair/);
});
