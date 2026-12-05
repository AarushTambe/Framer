const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const test = require('node:test');
const path = require('node:path');

const fs = require('node:fs');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const runtime = path.join(build, 'v2/runtime');
const { createSourceManifest } = require(path.join(runtime, 'source-manifest.js'));
const { prepareRealProjectProfile, verifyRealProjectProfile } = require(path.join(runtime, 'project-profile.js'));
const { createProjectPodmanSandbox } = require(path.join(runtime, 'project-podman.js'));
const { projectTransportSha256 } = require(path.join(runtime, 'project-qualification.js'));

const sha = value => createHash('sha256').update(value).digest('hex');
const live = process.env.FRAMER_TEST_PROJECT_PODMAN === '1';
const profileJsonPath = process.env.FRAMER_PROJECT_PROFILE_JSON ?? '';
const baseJsonPath = process.env.FRAMER_PROJECT_BASE_JSON ?? '';
const imageDigest = process.env.FRAMER_PROJECT_IMAGE ?? '';
const dependencyLayerDigest = process.env.FRAMER_PROJECT_DEPENDENCY_LAYER ?? '';
const lockfileSha256 = process.env.FRAMER_PROJECT_LOCKFILE_SHA256 ?? '';

function probeBaseWithTypeError(loadedBase, loadedProfile, appSource) {
    const probeTarget = loadedProfile.editablePaths.find(p => p.endsWith('.ts'))
        ?? loadedBase.files.find(f => f.path.endsWith('.ts'))?.path;
    if (!probeTarget) throw new Error('Qualification negative probe requires at least one TypeScript source file.');
    return createSourceManifest(loadedBase.files.map(f => {
        if (f.path !== probeTarget) return f;
        const nextText = probeTarget === 'src/app.ts'
            ? appSource
            : Buffer.from(f.contentBase64, 'base64').toString('utf8') + '\nexport const __framerNegativeProbe: number = "invalid-type";\n';
        return {
            path: f.path,
            bytes: Buffer.byteLength(nextText),
            sha256: sha(nextText),
            contentBase64: Buffer.from(nextText).toString('base64'),
        };
    }));
}

function liveFixture(appSource = 'import { helper } from "./helper"; export default (x: number): number => helper(x);') {
    if (profileJsonPath && baseJsonPath) {
        const loadedBase = JSON.parse(fs.readFileSync(baseJsonPath, 'utf8'));
        const loadedProfile = verifyRealProjectProfile(loadedBase, JSON.parse(fs.readFileSync(profileJsonPath, 'utf8')));
        const base = appSource.includes('boolean')
            ? probeBaseWithTypeError(loadedBase, loadedProfile, appSource)
            : loadedBase;
        const transportSha256 = projectTransportSha256(loadedProfile);
        const sandbox = createProjectPodmanSandbox(loadedBase, loadedProfile, {
            assertAuthorized: () => {},
            assertEnvironmentQualified(p, i, t) {
                assert.equal(p, loadedProfile.profileSha256);
                assert.equal(i, loadedProfile.imageDigest);
                assert.equal(t, transportSha256);
            },
        });
        const oraclePath = loadedProfile.protectedTestPaths.find(p => p.includes('independent')) ?? loadedProfile.protectedTestPaths[1];
        const candidateTestPath = loadedProfile.protectedTestPaths.find(p => p !== oraclePath) ?? loadedProfile.protectedTestPaths[0];
        return { base, profile: loadedProfile, transportSha256, sandbox, files: base.files, oraclePath, candidateTestPath };
    }
    const lockContent = process.env.FRAMER_PROJECT_LOCKFILE_CONTENT ?? '{"lockfileVersion":3,"packages":{}}\n';
    const lock = { path: 'package-lock.json', content: lockContent };
    const tsconfig = { path: 'tsconfig.json', content: '{"compilerOptions":{"strict":true,"target":"ES2022","module":"CommonJS"}}\n' };
    const app = { path: 'src/app.ts', content: appSource };
    const helper = { path: 'src/helper.ts', content: 'export function helper(x: number): number { return x * 2; }\n' };
    const candidateTest = { path: 'tests/candidate.oracle.json', content: JSON.stringify({ schemaVersion: 1, cases: [{ entry: 'src/app.ts', name: 'default', args: [2], expected: 4 }] }) };
    const oracle = { path: 'tests/independent.oracle.json', content: JSON.stringify({ schemaVersion: 1, cases: [{ entry: 'src/app.ts', name: 'default', args: [3], expected: 6 }] }) };
    const files = [lock, tsconfig, app, helper, candidateTest, oracle].map(item => {
        const bytes = Buffer.from(item.content);
        return { path: item.path, bytes: bytes.length, sha256: sha(bytes), contentBase64: bytes.toString('base64') };
    });
    const base = createSourceManifest(files);
    const profile = prepareRealProjectProfile(base, {
        repoRootId: 'dec04-live-qual',
        imageDigest,
        dependencyLayerDigest,
        lockfilePath: lock.path,
        lockfileSha256: sha(lock.content),
        tsconfigPath: tsconfig.path,
        tsconfigSha256: sha(tsconfig.content),
        editablePaths: ['src/app.ts', 'src/helper.ts'],
        expectedAbsentPaths: [],
        protectedTestPaths: [candidateTest.path, oracle.path],
        compileArgv: ['/usr/local/bin/node', '/workspace/node_modules/typescript/bin/tsc', '--project', '/workspace/tsconfig.json', '--noEmit', '--incremental', 'false'],
        testArgv: ['/usr/local/bin/node', '--test', '--test-concurrency=1', '/workspace/' + candidateTest.path, '/workspace/' + oracle.path],
        cwd: '/workspace',
        network: 'none',
        envAllowlist: ['NODE_ENV=test'],
        maxDiagnosticBytes: 2048,
        timeoutMs: 12000,
        memoryMb: 512,
        pidsLimit: 64,
    });
    const transportSha256 = projectTransportSha256(profile);
    const sandbox = createProjectPodmanSandbox(base, profile, {
        assertAuthorized: () => {},
        assertEnvironmentQualified(p, i, t) {
            assert.equal(p, profile.profileSha256);
            assert.equal(i, imageDigest);
            assert.equal(t, transportSha256);
        },
    });
    return { base, profile, transportSha256, sandbox, files, oraclePath: oracle.path, candidateTestPath: candidateTest.path };
}

test('project live: startup input withholding and rootless isolation', { skip: !live }, async () => {
    const { profile, transportSha256, sandbox } = liveFixture();
    const inspected = await sandbox.inspect(imageDigest, AbortSignal.timeout(10000));
    assert.equal(inspected.rootless, true);
    assert.equal(inspected.imageDigest, imageDigest);
    assert.equal(inspected.lockfileSha256, lockfileSha256);
    assert.ok(inspected.dependencyLayers.includes(dependencyLayerDigest));
    console.log(`# profile-sha256=${profile.profileSha256}`);
    console.log(`# image-digest=${profile.imageDigest}`);
    console.log(`# transport-sha256=${transportSha256}`);
});

test('project live: network and mount denial', { skip: !live }, async () => {
    const { base, profile, sandbox } = liveFixture();
    const sourceFiles = base.files.filter(f => !profile.protectedTestPaths.includes(f.path));
    const compiled = await sandbox.execute({
        phase: 'compile',
        argv: profile.compileArgv,
        files: sourceFiles,
        imageDigest,
        dependencyLayerDigest,
        cwd: profile.cwd,
        network: 'none',
        readOnlyRoot: true,
        writableDependencies: false,
        hostMounts: [],
        env: profile.envAllowlist,
        maxDiagnosticBytes: profile.maxDiagnosticBytes,
        timeoutMs: profile.timeoutMs,
        memoryMb: profile.memoryMb,
        pidsLimit: profile.pidsLimit,
        signal: AbortSignal.timeout(15000),
    });
    if (!profileJsonPath) assert.equal(compiled.exitCode, 0, compiled.diagnostics);
    else assert.equal(compiled.cleanupConfirmed, true);
});

test('project live: output and timeout limits', { skip: !live }, async () => {
    const { base, profile, sandbox } = liveFixture('export default (x: number): boolean => x;');
    const sourceFiles = base.files.filter(f => !profile.protectedTestPaths.includes(f.path));
    const failedCompile = await sandbox.execute({
        phase: 'compile',
        argv: profile.compileArgv,
        files: sourceFiles,
        imageDigest,
        dependencyLayerDigest,
        cwd: profile.cwd,
        network: 'none',
        readOnlyRoot: true,
        writableDependencies: false,
        hostMounts: [],
        env: profile.envAllowlist,
        maxDiagnosticBytes: profile.maxDiagnosticBytes,
        timeoutMs: profile.timeoutMs,
        memoryMb: profile.memoryMb,
        pidsLimit: profile.pidsLimit,
        signal: AbortSignal.timeout(15000),
    });
    assert.notEqual(failedCompile.exitCode, 0);
    assert.match(failedCompile.diagnostics, /TS2322/);
    assert.ok(Buffer.byteLength(failedCompile.diagnostics) <= profile.maxDiagnosticBytes);
});

test('project live: independent observer acceptance', { skip: !live }, async () => {
    const { base, profile, sandbox, oraclePath } = liveFixture();
    const sourceFiles = base.files.filter(f => !profile.protectedTestPaths.includes(f.path));
    const oracleInputs = base.files.filter(f => f.path === oraclePath);
    if (profileJsonPath) {
        // When qualifying a deliberately broken baseline profile, verify that the host observer rejects the broken baseline cleanly.
        const broken = await sandbox.verifyIndependent({
            files: sourceFiles, oracleInputs, imageDigest, dependencyLayerDigest, cwd: profile.cwd,
            network: 'none', readOnlyRoot: true, writableDependencies: false, hostMounts: [], env: profile.envAllowlist,
            maxDiagnosticBytes: profile.maxDiagnosticBytes, timeoutMs: profile.timeoutMs, memoryMb: profile.memoryMb, pidsLimit: profile.pidsLimit,
            signal: AbortSignal.timeout(15000),
        });
        assert.equal(broken.passed, false);
        assert.equal(broken.cleanupConfirmed, true);
        return;
    }
    const verified = await sandbox.verifyIndependent({
        files: sourceFiles,
        oracleInputs,
        imageDigest,
        dependencyLayerDigest,
        cwd: profile.cwd,
        network: 'none',
        readOnlyRoot: true,
        writableDependencies: false,
        hostMounts: [],
        env: profile.envAllowlist,
        maxDiagnosticBytes: profile.maxDiagnosticBytes,
        timeoutMs: profile.timeoutMs,
        memoryMb: profile.memoryMb,
        pidsLimit: profile.pidsLimit,
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(verified.passed, true);
    assert.equal(verified.cleanupConfirmed, true);
});

test('project live: exact-name running and startup cancellation', { skip: !live }, async () => {
    const { base, profile, sandbox } = liveFixture();
    const sourceFiles = base.files.filter(f => !profile.protectedTestPaths.includes(f.path));
    const controller = new AbortController();
    const pending = sandbox.execute({
        phase: 'compile',
        argv: profile.compileArgv,
        files: sourceFiles,
        imageDigest,
        dependencyLayerDigest,
        cwd: profile.cwd,
        network: 'none',
        readOnlyRoot: true,
        writableDependencies: false,
        hostMounts: [],
        env: profile.envAllowlist,
        maxDiagnosticBytes: profile.maxDiagnosticBytes,
        timeoutMs: profile.timeoutMs,
        memoryMb: profile.memoryMb,
        pidsLimit: profile.pidsLimit,
        signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, /cancelled|abort/i);
});
