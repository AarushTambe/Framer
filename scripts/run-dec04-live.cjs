const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const build = path.resolve(__dirname, '../dist');
const runtime = path.join(build, 'v2/runtime');
const { captureSources, inspectSources } = require(path.join(runtime, 'source-manifest.js'));
const { canonicalJson, freezePacket } = require(path.join(runtime, 'packet-seal.js'));
const { reviewPlan, verifyPlanApproval } = require(path.join(runtime, 'plan-approval.js'));
const { prepareRealProjectProfile, verifyRealProjectProfile } = require(path.join(runtime, 'project-profile.js'));
const { createProjectEnvironmentGuard, projectTransportSha256 } = require(path.join(runtime, 'project-qualification.js'));
const { projectProtectedInputHash, verifyProjectAcceptance } = require(path.join(runtime, 'project-runner.js'));
const { projectTaskExecutionSha256, runProjectDevelopment } = require(path.join(runtime, 'project-development.js'));
const { runNextWorkflowTask } = require(path.join(runtime, 'workflow-orchestrator.js'));
const { WorkflowStore, verifyWorkflowTaskApproval } = require(path.join(runtime, 'workflow-store.js'));
const { openWorktreeSnapshot } = require(path.join(runtime, 'worktree-snapshot.js'));
const { WorktreePromotion, promotionApprovalKey, renderPromotionReview } = require(path.join(runtime, 'worktree-promotion.js'));
const { suggestWorkflow } = require(path.join(runtime, 'workflow-advice.js'));
const { describeSequentialPipeline } = require(path.join(runtime, 'role-boundaries.js'));
const { OllamaProvider } = require(path.join(build, 'v2/inference/ollama.js'));

const sha = value => createHash('sha256').update(value).digest('hex');

const usage = 'Usage: node scripts/run-dec04-live.cjs --artifacts <new-dir> --phase prepare --model-digest <sha256> [--model <name> --image <sha256> --dependency-layer <sha256>]\n'
    + '       node scripts/run-dec04-live.cjs --artifacts <dir> --phase run --task-approval <file> [--qualification <file>]\n'
    + '       node scripts/run-dec04-live.cjs --artifacts <dir> --phase follow-up --follow-up-approval <file>\n'
    + '       node scripts/run-dec04-live.cjs --artifacts <dir> --phase promote --promotion-approval <file>';

function parseArgs(argv) {
    const out = Object.create(null);
    for (let i = 0; i < argv.length; i += 2) {
        const flag = argv[i];
        const value = argv[i + 1];
        if (!/^--[a-z-]+$/.test(flag) || !value || value.startsWith('--') || Object.hasOwn(out, flag.slice(2))) {
            return;
        }
        out[flag.slice(2)] = value;
    }
    const allowed = new Map([
        ['prepare', ['model', 'model-digest', 'image', 'dependency-layer', 'repo', 'objective', 'edit', 'source', 'candidate-spec', 'independent-spec']],
        ['run', ['task-approval', 'qualification']],
        ['follow-up', ['follow-up-approval']],
        ['promote', ['promotion-approval']],
    ]).get(out.phase);
    if (out.artifacts && allowed && Object.keys(out).every(key => ['phase', 'artifacts', ...allowed].includes(key))) {
        return out;
    }
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
    console.error(usage);
    process.exit(2);
}
const artifacts = path.resolve(args.artifacts);

const imageDigest = args.image ?? 'e7855633783815d0e0c0d63e585cd43befb03c332ddf68b1138380931d362b1d';
const dependencyLayerDigest = args['dependency-layer'] ?? 'e78c1a89348cdef4dc74e9efca21f5f737242d471512ea0c1b54aa351ebdd0ee';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const readArtifact = name => readJson(path.join(artifacts, name));
const writeArtifact = (name, value) => fs.writeFileSync(path.join(artifacts, name), JSON.stringify(value, null, 2));

function repairScope(workflow, base, packetSha256, proposalSha256, profile) {
    return {
        workflow,
        task: 'repair',
        priorAttempt: null,
        inputRevision: base.sha256,
        writePaths: [...profile.editablePaths, ...profile.expectedAbsentPaths].sort(),
        packetSha256,
        proposalSha256,
    };
}

async function prepare() {
    const model = String(args.model ?? 'qwen2.5-coder:7b-instruct-q4_K_M');
    const modelDigest = String(args['model-digest'] ?? '');
    if (!/^[a-f0-9]{64}$/.test(modelDigest)) throw new Error('Supply --model-digest <64-hex>.');

    fs.mkdirSync(path.dirname(artifacts), { recursive: true, mode: 0o700 });
    fs.mkdirSync(artifacts, { mode: 0o700 });
    const sourceDir = path.join(artifacts, 'source');

    let repoRootId = 'dec04-disposable-ts';
    let editablePaths = ['src/app.ts', 'src/helper.ts'];
    let protectedTestPaths = ['tests/candidate.oracle.json', 'tests/independent.oracle.json'];
    let independentTestPaths = ['tests/independent.oracle.json'];
    let lockText = '{"lockfileVersion":3,"packages":{}}\n';
    let tsconfigText = '{"compilerOptions":{"strict":true,"target":"ES2022","module":"CommonJS"}}\n';
    let rawTask = 'Repair the TypeScript compile error in src/app.ts and update src/helper.ts so compute(x) returns (x * 2) + 5. src/app.ts default export must call compute(x) and return its number result.';
    let criteriaItems = ['Compile cleanly under strict TypeScript and return (x * 2) + 5 from default export in src/app.ts via src/helper.ts.'];
    let files = [];

    if (args.repo) {
        const repoDir = path.resolve(args.repo);
        if (!fs.existsSync(repoDir)) throw new Error('Repository path does not exist: ' + repoDir);
        repoRootId = path.basename(repoDir).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64) || 'framer-repo';
        editablePaths = String(args.edit ?? '').split(',').map(s => s.trim()).filter(Boolean);
        if (!editablePaths.length) throw new Error('Supply --edit <comma-separated relative paths> with --repo.');
        rawTask = String(args.objective ?? '').trim();
        if (!rawTask) throw new Error('Supply --objective <text> with --repo.');
        const candRel = String(args['candidate-spec'] ?? 'tests/candidate.oracle.json').trim();
        const indRel = String(args['independent-spec'] ?? 'tests/independent.oracle.json').trim();
        protectedTestPaths = [candRel, indRel];
        independentTestPaths = [indRel];
        const extraSources = String(args.source ?? '').split(',').map(s => s.trim()).filter(Boolean);
        const relSet = new Set(['package-lock.json', 'tsconfig.json', ...editablePaths, ...extraSources, ...protectedTestPaths]);
        tsconfigText = '{"compilerOptions":{"strict":true,"target":"ES2022","module":"CommonJS","esModuleInterop":true}}\n';
        for (const rel of relSet) {
            const dst = path.join(sourceDir, rel);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            const srcPath = path.join(repoDir, rel);
            if (rel === 'package-lock.json' && !fs.existsSync(srcPath)) {
                fs.writeFileSync(dst, lockText, { flag: 'wx' });
            } else if (rel === 'tsconfig.json') {
                fs.writeFileSync(dst, tsconfigText, { flag: 'wx' });
            } else {
                if (!fs.existsSync(srcPath)) throw new Error('Missing repository file: ' + srcPath);
                fs.copyFileSync(srcPath, dst, fs.constants.COPYFILE_EXCL);
            }
        }
        files = [...relSet];
        lockText = fs.readFileSync(path.join(sourceDir, 'package-lock.json'), 'utf8');
        criteriaItems = [rawTask];
    } else {
        fs.mkdirSync(path.join(sourceDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(sourceDir, 'tests'), { recursive: true });

        const appText = 'import { compute } from "./helper";\nexport default function run(x: number): number {\n    return compute(x, "bad-arg");\n}\n';
        const helperText = 'export function compute(x: number): number {\n    return x * 2;\n}\n';
        const candidateOracleText = JSON.stringify({
            schemaVersion: 1,
            cases: [
                { entry: 'src/app.ts', name: 'default', args: [2], expected: 9 },
            ],
        });
        const oracleText = JSON.stringify({
            schemaVersion: 1,
            cases: [
                { entry: 'src/app.ts', name: 'default', args: [4], expected: 13 },
                { entry: 'src/app.ts', name: 'default', args: [0], expected: 5 },
            ],
        });

        const builtFiles = [
            ['package-lock.json', lockText],
            ['tsconfig.json', tsconfigText],
            ['src/app.ts', appText],
            ['src/helper.ts', helperText],
            ['tests/candidate.oracle.json', candidateOracleText],
            ['tests/independent.oracle.json', oracleText],
        ];
        for (const [rel, content] of builtFiles) {
            fs.writeFileSync(path.join(sourceDir, rel), content, { flag: 'wx' });
        }
        files = builtFiles.map(([rel]) => rel);
    }

    const base = captureSources(sourceDir, files);
    const advice = suggestWorkflow(rawTask, 'implement', criteriaItems.length, editablePaths, criteriaItems);
    const roles = describeSequentialPipeline(editablePaths);
    const profile = prepareRealProjectProfile(base, {
        repoRootId,
        imageDigest,
        dependencyLayerDigest,
        lockfilePath: 'package-lock.json',
        lockfileSha256: sha(lockText),
        tsconfigPath: 'tsconfig.json',
        tsconfigSha256: sha(tsconfigText),
        editablePaths,
        expectedAbsentPaths: [],
        protectedTestPaths,
        compileArgv: ['/usr/local/bin/node', '/workspace/node_modules/typescript/bin/tsc', '--project', '/workspace/tsconfig.json', '--noEmit', '--incremental', 'false'],
        testArgv: ['/usr/local/bin/node', '--test', '--test-concurrency=1', ...protectedTestPaths.map(p => '/workspace/' + p)],
        cwd: '/workspace',
        network: 'none',
        envAllowlist: ['NODE_ENV=test'],
        maxDiagnosticBytes: 4096,
        timeoutMs: 12000,
        memoryMb: 512,
        pidsLimit: 64,
    });

    const packet = freezePacket({
        implementationPacket: {
            authoritativeTask: {
                rawTask,
                specificationCompleteness: 'ARCHITECT_SPECIFIED',
                unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
                authoritativeAcceptanceCriteria: {
                    status: 'POPULATED',
                    items: criteriaItems,
                },
            },
            persistentProjectState: {},
            repositoryFacts: {},
            framerAnalysis: { primaryModificationSurface: { items: editablePaths.map(filePath => ({ filePath })) } },
            diagnosticTelemetry: {},
        },
    }, base.sha256);

    const bundle = {
        schemaVersion: 1,
        packet,
        proposal: {
            schemaVersion: 1,
            tasks: [
                { id: 'repair', summary: rawTask.slice(0, 512), dependsOn: [], acceptanceCriteria: [0] },
                { id: 'follow-up', summary: 'Verify durable checkpoint handoff of the repaired revision.', dependsOn: ['repair'], acceptanceCriteria: [] },
            ],
        },
    };
    const review = reviewPlan(bundle, { expectedRevision: base.sha256, expectedSha256: packet.sha256 });
    const execution = {
        packetSha256: packet.sha256,
        model,
        modelDigest,
        profileSha256: profile.profileSha256,
        independentTestPaths,
    };

    const workflow = 'dec04-live-' + randomUUID();
    const scope = repairScope(workflow, base, packet.sha256, review.proposalSha256, profile);
    const db = new Database(path.join(artifacts, 'workflow.sqlite'));
    try {
        const store = new WorkflowStore(db);
        store.create({
            id: workflow,
            bundle,
            sourceRevision: base.sha256,
            packetSha256: packet.sha256,
            proposalSha256: review.proposalSha256,
            scopes: { repair: scope.writePaths, 'follow-up': [] },
            reviewedPaths: scope.writePaths,
        });
    } finally {
        db.close();
    }

    fs.writeFileSync(path.join(artifacts, 'base.json'), JSON.stringify(base));
    fs.writeFileSync(path.join(artifacts, 'profile.json'), JSON.stringify(profile, null, 2));
    fs.writeFileSync(path.join(artifacts, 'bundle.json'), canonicalJson(bundle));
    fs.writeFileSync(path.join(artifacts, 'execution.json'), JSON.stringify(execution, null, 2));
    writeArtifact('review-display.json', {
        taskScope: scope,
        protectedInputsSha256: projectProtectedInputHash(base, profile.protectedTestPaths, execution.independentTestPaths),
        sourceRevision: base.sha256,
        packetSha256: packet.sha256,
        proposalSha256: review.proposalSha256,
        profileSha256: profile.profileSha256,
        executionSha256: projectTaskExecutionSha256(execution),
        model,
        modelDigest,
        imageDigest,
        dependencyLayerDigest,
        editablePaths: profile.editablePaths,
        protectedTestPaths: profile.protectedTestPaths,
        suggestedRoles: advice.suggestedRoles,
        rolePipeline: roles,
        task: bundle.packet.implementationPacket.authoritativeTask.rawTask,
    });
    console.log(JSON.stringify({ status: 'prepared', artifacts, profileSha256: profile.profileSha256, modelDigest }));
}

function readApproval(flag) {
    if (!args[flag]) throw new Error('Supply an independently signed --' + flag + ' file.');
    return readJson(path.resolve(args[flag]));
}

function ownerKey() {
    const key = process.env.FRAMER_OWNER_KEY_STDIN === '1'
        ? fs.readFileSync(0, 'utf8')
        : process.env.FRAMER_PLAN_APPROVAL_KEY;
    delete process.env.FRAMER_OWNER_KEY_STDIN;
    delete process.env.FRAMER_PLAN_APPROVAL_KEY;
    if (!key || !/^[0-9a-f]{64}$/.test(key)) throw new Error('Set FRAMER_PLAN_APPROVAL_KEY (64-hex).');
    return key;
}

function loadPrepared() {
    const recordedBase = readArtifact('base.json');
    const base = inspectSources(recordedBase, recordedBase.sha256).verified;
    const profile = verifyRealProjectProfile(base, readArtifact('profile.json'));
    const bundle = readArtifact('bundle.json');
    const execution = readArtifact('execution.json');
    const review = reviewPlan(bundle, { expectedRevision: base.sha256, expectedSha256: execution.packetSha256 });
    const workflow = readArtifact('review-display.json').taskScope?.workflow;
    if (typeof workflow !== 'string' || !/^dec04-live-[a-f0-9-]{36}$/.test(workflow)) {
        throw new Error('Missing prepared workflow identity. Use prepare with a new artifact directory.');
    }
    if (execution.profileSha256 !== profile.profileSha256 || !/^[a-f0-9]{64}$/.test(execution.modelDigest) ||
        typeof execution.model !== 'string' || !/^[a-z\d_./:-]{1,150}$/i.test(execution.model)) {
        throw new Error('Invalid prepared project execution.');
    }
    return { base, profile, bundle, execution, review, workflow };
}

function originalUnchanged(base) {
    const current = captureSources(path.join(artifacts, 'source'), base.files.map(file => file.path));
    return canonicalJson(current) === canonicalJson(base);
}

function promotionInputs(base, candidate, receipt, key) {
    const acceptanceSha256 = verifyProjectAcceptance(receipt.body, receipt.signature, key);
    const reviewedDiff = renderPromotionReview(base, candidate);
    const scope = {
        runId: receipt.body.runId,
        target: {
            id: 'dec04-private-snapshot-' + receipt.body.runId,
            repositoryId: 'dec04-disposable-ts',
            revision: base.sha256,
            isolated: true,
        },
        baseRevision: base.sha256,
        candidateRevision: candidate.sha256,
        candidateSha256: sha(canonicalJson(candidate)),
        acceptanceSha256,
        diffSha256: sha(reviewedDiff),
    };
    return { scope, reviewedDiff };
}

function readCompletedRepair(store, workflow, execution, review, base, profile, key) {
    const completed = store.readCompletedProjectTask(workflow, 'repair', key, {
        packetSha256: execution.packetSha256,
        proposalSha256: review.proposalSha256,
        executionSha256: projectTaskExecutionSha256(execution),
    });
    if (!completed) return;
    const body = completed.receipt.body;
    const protectedInputs = projectProtectedInputHash(base, profile.protectedTestPaths, execution.independentTestPaths);
    if (body.baseRevision !== base.sha256 || body.profileSha256 !== profile.profileSha256 ||
        body.protectedInputsSha256 !== protectedInputs) {
        throw new Error('The completed repair differs from the prepared project scope.');
    }
    return completed;
}

function writePromotionReview(base, candidate, receipt, key, execution, review) {
    const { scope, reviewedDiff } = promotionInputs(base, candidate, receipt, key);
    fs.writeFileSync(path.join(artifacts, 'review.json'), reviewedDiff);
    fs.writeFileSync(path.join(artifacts, 'verified-source.json'), canonicalJson(candidate));
    writeArtifact('promotion-review.json', {
        scope,
        packetSha256: execution.packetSha256,
        proposalSha256: review.proposalSha256,
    });
}

function followUpScope(prepared, completed) {
    return {
        workflow: prepared.workflow,
        task: 'follow-up',
        priorAttempt: null,
        inputRevision: completed.source.sha256,
        writePaths: [],
        packetSha256: prepared.execution.packetSha256,
        proposalSha256: prepared.review.proposalSha256,
        prerequisite: { task: 'repair', attempt: completed.receipt.body.runId },
    };
}

function writeFollowUpReview(prepared, completed) {
    writeArtifact('follow-up-review.json', {
        taskScope: followUpScope(prepared, completed),
        sourceRevision: prepared.base.sha256,
        profileSha256: completed.receipt.body.profileSha256,
        protectedInputsSha256: completed.receipt.body.protectedInputsSha256,
        executionSha256: projectTaskExecutionSha256(prepared.execution),
    });
}

function requiredTasks(store, workflow) {
    const tasks = store.readTaskStatuses(workflow);
    assert.deepEqual(tasks.map(task => task.id), ['repair', 'follow-up'], 'Unexpected required DEC04 tasks in the workflow ledger.');
    return tasks;
}

async function run() {
    const approval = readApproval('task-approval');
    const key = ownerKey();
    if (process.env.FRAMER_OLLAMA_NO_CLOUD !== '1') throw new Error('Set FRAMER_OLLAMA_NO_CLOUD=1.');
    const prepared = loadPrepared();
    const { base, profile, bundle, execution, review, workflow } = prepared;
    const expectedScope = repairScope(workflow, base, execution.packetSha256, review.proposalSha256, profile);
    const approvalInputs = {
        bundle,
        approval,
        sourceRevision: base.sha256,
        profileSha256: profile.profileSha256,
        protectedInputsSha256: projectProtectedInputHash(base, profile.protectedTestPaths, execution.independentTestPaths),
        executionSha256: projectTaskExecutionSha256(execution),
        ownerKey: key,
    };
    verifyWorkflowTaskApproval(expectedScope, approvalInputs);
    const qualification = readJson(path.resolve(args.qualification ?? path.join(artifacts, 'project-qualification.json')));
    const assertEnvironmentQualified = createProjectEnvironmentGuard(qualification, key);
    assertEnvironmentQualified(profile.profileSha256, profile.imageDigest, projectTransportSha256(profile));
    assert.ok(originalUnchanged(base), 'Prepared source changed.');

    const db = new Database(path.join(artifacts, 'workflow.sqlite'), { fileMustExist: true });
    const started = Date.now();
    try {
        const store = new WorkflowStore(db);
        const completed = readCompletedRepair(store, workflow, execution, review, base, profile, key);
        if (completed) {
            writePromotionReview(base, completed.source, completed.receipt, key, execution, review);
            writeFollowUpReview(prepared, completed);
            const report = {
                status: 'awaiting-promotion-approval',
                dispatchStatus: 'recovered-review',
                requiredTasks: requiredTasks(store, workflow),
                originalUnchanged: true,
            };
            writeArtifact('live-report.json', report);
            console.log(JSON.stringify(report, null, 2));
            process.exitCode = 1;
            return;
        }
        const budget = { wallMs: 210000, toolCalls: 48, modelCalls: 16, modelTokens: 16 * 18432, retries: 0, outputBytes: 1500000 };
        const headroom = { wallMs: 30000, toolCalls: 4, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 16384 };
        let unverified;
        const result = await runNextWorkflowTask({
            store,
            workflow,
            owner: 'dec04-live-worker-' + randomUUID(),
            leaseMs: 220000,
            budget,
            verificationHeadroom: headroom,
            verifyFreshApproval: scope => {
                assert.equal(canonicalJson(scope), canonicalJson(expectedScope), 'Current task differs from the prepared repair scope.');
                return verifyWorkflowTaskApproval(scope, approvalInputs);
            },
            acceptanceKey: key,
            signal: AbortSignal.timeout(220000),
            confirmWorkerCleanup: () => {
                try {
                    const active = execFileSync('wsl.exe', ['-d', 'Ubuntu', '--exec', '/usr/bin/podman', 'ps', '-q', '--filter', 'name=framer-'], {
                        encoding: 'utf8',
                        timeout: 4000,
                    }).trim();
                    return active.length === 0;
                } catch {
                    return false;
                }
            },
            worker: async ({ claim, signal }) => {
                let provider;
                try {
                    const keepAliveSeconds = Number(process.env.FRAMER_OLLAMA_KEEP_ALIVE_SECONDS ?? 300);
                    provider = new OllamaProvider({
                        port: Number(process.env.FRAMER_OLLAMA_PORT ?? 11434),
                        cloudDisabledAttested: true,
                        keepAliveSeconds,
                    });
                    const models = await provider.discover(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
                    if (!models.some(m => m.model === execution.model && m.digest === execution.modelDigest)) {
                        throw new Error(`Expected Ollama model ${execution.model} (${execution.modelDigest}) is unavailable.`);
                    }
                } catch (error) {
                    // Discovery cannot start a project sandbox, so this failure has no worker resources to reconcile.
                    console.error(error instanceof Error ? error.message : String(error));
                    return { outcome: { kind: 'failed' }, confirmCleanup: () => true };
                }
                return runProjectDevelopment({
                    store, claim, signal, packet: bundle.packet, profile, initialSource: base,
                    execution, provider, assertEnvironmentQualified, signatureKey: key,
                    onUnverified: evidence => { unverified = evidence; },
                });
            },
        });
        const checks = result.claim ? store.readProjectChecks(result.claim.id) : [];
        const unverifiedArtifact = unverified?.review && result.claim ? `unverified-candidate-${result.claim.id}.json` : undefined;
        if (unverifiedArtifact) {
            fs.writeFileSync(path.join(artifacts, unverifiedArtifact), unverified.review, { flag: 'wx', mode: 0o600 });
        }
        const unchanged = originalUnchanged(base);
        let status = result.outcome?.kind ?? result.status;
        if (result.status === 'finished' && result.outcome.kind === 'verified') {
            const receipt = result.outcome.receipt;
            const candidate = store.readVerifiedSource(workflow, receipt.body.candidateRevision);
            writePromotionReview(base, candidate, receipt, key, execution, review);
            writeFollowUpReview(prepared, { receipt, source: candidate });
            status = unchanged ? 'awaiting-promotion-approval' : 'source-conflict';
        }
        const report = {
            elapsedMs: Date.now() - started,
            status,
            dispatchStatus: result.status,
            outcome: result.outcome,
            ...(result.error ? { error: result.error } : {}),
            ...((result.diagnostics ?? unverified?.diagnostics) && { diagnostics: result.diagnostics ?? unverified.diagnostics }),
            ...(unverifiedArtifact && { unverifiedArtifact }),
            checks,
            requiredTasks: requiredTasks(store, workflow),
            originalUnchanged: unchanged,
        };
        writeArtifact('live-report.json', report);
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = 1;
    } finally {
        db.close();
    }
}

async function followUp() {
    const approval = readApproval('follow-up-approval');
    const key = ownerKey();
    const prepared = loadPrepared();
    const { base, profile, bundle, execution, review, workflow } = prepared;
    assert.ok(originalUnchanged(base), 'Prepared source changed.');
    const db = new Database(path.join(artifacts, 'workflow.sqlite'), { fileMustExist: true });
    try {
        const store = new WorkflowStore(db);
        const completed = readCompletedRepair(store, workflow, execution, review, base, profile, key);
        if (!completed) throw new Error('Checkpoint handoff requires a completed verified repair in the workflow ledger.');
        const expectedScope = followUpScope(prepared, completed);
        const approvalInputs = {
            bundle, approval, ownerKey: key, sourceRevision: base.sha256,
            profileSha256: completed.receipt.body.profileSha256,
            protectedInputsSha256: completed.receipt.body.protectedInputsSha256,
            executionSha256: projectTaskExecutionSha256(execution),
        };
        const verifiedApproval = verifyWorkflowTaskApproval(expectedScope, approvalInputs);
        let outcome = store.readCompletedCheckpointHandoff(workflow, 'follow-up', key, verifiedApproval.sha256);
        let dispatchStatus = 'replayed';
        let error;
        if (!outcome) {
            const verification = { wallMs: 5000, toolCalls: 1, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 4096 };
            const result = await runNextWorkflowTask({
                store, workflow, owner: 'dec04-handoff-' + randomUUID(), leaseMs: 10000,
                budget: { ...verification, wallMs: 8000 }, verificationHeadroom: verification, acceptanceKey: key,
                signal: AbortSignal.timeout(10000),
                verifyFreshApproval: scope => {
                    assert.equal(canonicalJson(scope), canonicalJson(expectedScope), 'Current task differs from the approved checkpoint handoff.');
                    return verifiedApproval;
                },
                confirmWorkerCleanup: () => true,
                worker: async ({ claim, invoke }) => {
                    const handoff = await invoke('verification', 'checkpoint-handoff', verification, async signal => {
                        signal.throwIfAborted();
                        return {
                            value: store.verifyCheckpointHandoff(claim.id, claim.owner, claim.fence, claim.prerequisite, key),
                            cleanupConfirmed: true,
                        };
                    });
                    return { outcome: handoff, confirmCleanup: () => true };
                },
            });
            dispatchStatus = result.status;
            outcome = result.outcome;
            error = result.error;
        }
        const report = {
            status: outcome?.kind === 'checkpoint-handoff' ? 'checkpoint-verified' : outcome?.kind ?? dispatchStatus,
            dispatchStatus, outcome, error,
            requiredTasks: requiredTasks(store, workflow),
            originalUnchanged: originalUnchanged(base),
        };
        writeArtifact('follow-up-report.json', report);
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = 1;
    } finally {
        db.close();
    }
}

function promote() {
    const approval = readApproval('promotion-approval');
    const key = ownerKey();
    const { base, profile, bundle, execution, review, workflow } = loadPrepared();
    const workflowDb = new Database(path.join(artifacts, 'workflow.sqlite'), { readonly: true, fileMustExist: true });
    let completed;
    let handoff;
    let tasks;
    try {
        const store = new WorkflowStore(workflowDb);
        completed = readCompletedRepair(store, workflow, execution, review, base, profile, key);
        tasks = requiredTasks(store, workflow);
        handoff = store.readCompletedCheckpointHandoff(workflow, 'follow-up', key);
    } finally {
        workflowDb.close();
    }
    if (!completed) throw new Error('Promotion requires a completed verified repair in the workflow ledger.');
    const { source: candidate, receipt } = completed;
    const { scope, reviewedDiff } = promotionInputs(base, candidate, receipt, key);
    verifyPlanApproval(bundle, approval, {
        expectedRevision: base.sha256,
        expectedSha256: execution.packetSha256,
        expectedProposalSha256: review.proposalSha256,
        mode: 'native-podman',
        allowNativePodman: true,
        approvalKey: promotionApprovalKey(scope, key),
    });
    assert.ok(originalUnchanged(base), 'Prepared source changed.');

    if (!handoff || !tasks.every(task => task.status === 'completed')) {
        throw new Error('Promotion requires an independently verified handoff and all required tasks to be complete.');
    }

    const promotionDir = fs.realpathSync.native(artifacts);
    const snapshotDb = new Database(path.join(promotionDir, 'snapshot.sqlite'));
    try {
        const journalDb = new Database(path.join(promotionDir, 'promotion-journal.sqlite'));
        try {
            snapshotDb.pragma('synchronous = FULL');
            journalDb.pragma('synchronous = FULL');
            const snap = openWorktreeSnapshot(snapshotDb, scope.target, base, base.sha256);
            const journal = new WorktreePromotion(journalDb, snap.worktree);
            const promotionId = sha(canonicalJson(approval));
            const recorded = journalDb.prepare('SELECT state,target,base_files,candidate_files FROM project_promotion_v1 WHERE id=?')
                .get(promotionId);
            const authorizeApply = binding => {
                assert.equal(binding.id, promotionId);
                assert.equal(canonicalJson(binding.target), canonicalJson(scope.target));
                assert.equal(binding.direction, 'apply');
            };
            if (recorded) {
                const hashes = manifest => manifest.files.map(file => [file.path, file.sha256]);
                assert.equal(recorded.target, canonicalJson(scope.target), 'Recorded promotion target differs.');
                assert.equal(recorded.base_files, canonicalJson(hashes(base)), 'Recorded promotion base differs.');
                assert.equal(recorded.candidate_files, canonicalJson(hashes(candidate)), 'Recorded promotion candidate differs.');
                assert.ok(snapshotDb.prepare('SELECT 1 FROM promotion_snapshot_approval_v1 WHERE slot=? AND id=?')
                    .get(canonicalJson(scope.target), promotionId), 'Promotion approval was not recorded.');
                if (recorded.state==='finalized') snap.worktree.assertManifest(hashes(candidate));
            } else {
                const preparedId = journal.prepare({
                    base,
                    candidate,
                    scope,
                    reviewedDiff,
                    acceptance: receipt.body,
                    acceptanceSignature: receipt.signature,
                    acceptanceKey: key,
                    ownerKey: key,
                    bundle,
                    approval,
                    packetSha256: execution.packetSha256,
                    proposalSha256: review.proposalSha256,
                });
                assert.equal(preparedId, promotionId);
            }
            assert.equal(journal.advance(promotionId, 'apply', authorizeApply), 'finalized');
            const materialized = snap.materialize(candidate.sha256);
            const unchanged = originalUnchanged(base);
            const complete = unchanged && handoff && tasks.every(task => task.status === 'completed');
            const report = {
                status: complete ? 'completed' : 'incomplete',
                requiredTasks: tasks,
                ...(handoff && { handoff }),
                snapshotIntegration: {
                    promotionId,
                    state: 'finalized',
                    materializedWorkspace: materialized.workspace,
                    candidateRevision: candidate.sha256,
                },
                originalUnchanged: unchanged,
            };
            writeArtifact('promotion-report.json', report);
            console.log(JSON.stringify(report, null, 2));
            process.exitCode = complete ? 0 : 1;
        } finally {
            journalDb.close();
        }
    } finally {
        snapshotDb.close();
    }
}

const phases = { prepare, run, 'follow-up': followUp, promote };
Promise.resolve().then(phases[args.phase]).catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
});
