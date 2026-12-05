const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const path = require('node:path');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const load = name => require(path.join(runtime, name + '.js'));
const { createSourceManifest } = load('source-manifest');
const { prepareRealProjectProfile } = load('project-profile');
const {
    projectLiveQualificationChecks,
    projectTransportSha256,
    acceptProjectQualification,
    verifyProjectQualification,
    createProjectEnvironmentGuard,
} = load('project-qualification');

const sha = value => createHash('sha256').update(value).digest('hex');

function fixture() {
    const lock = { path: 'package-lock.json', content: '{"lockfileVersion":3,"packages":{}}\n' };
    const cfg = { path: 'tsconfig.json', content: '{"compilerOptions":{"strict":true}}\n' };
    const app = { path: 'src/app.ts', content: 'export const value = 1;\n' };
    const oracle = { path: 'tests/acceptance.oracle.json', content: '{"schemaVersion":1,"cases":[]}\n' };
    const base = createSourceManifest([lock, cfg, app, oracle].map(item => {
        const bytes = Buffer.from(item.content);
        return { path: item.path, bytes: bytes.length, sha256: sha(bytes), contentBase64: bytes.toString('base64') };
    }));
    const profile = prepareRealProjectProfile(base, {
        repoRootId: 'fixture',
        imageDigest: '1'.repeat(64),
        dependencyLayerDigest: '2'.repeat(64),
        lockfilePath: lock.path,
        lockfileSha256: sha(lock.content),
        tsconfigPath: cfg.path,
        tsconfigSha256: sha(cfg.content),
        editablePaths: [app.path],
        expectedAbsentPaths: [],
        protectedTestPaths: [oracle.path],
        compileArgv: ['/usr/local/bin/node', '/workspace/node_modules/typescript/bin/tsc', '--project', '/workspace/tsconfig.json', '--noEmit', '--incremental', 'false'],
        testArgv: ['/usr/local/bin/node', '--test', '--test-concurrency=1', '/workspace/' + oracle.path],
        cwd: '/workspace',
        network: 'none',
        envAllowlist: ['NODE_ENV=test'],
        maxDiagnosticBytes: 4096,
        timeoutMs: 7000,
        memoryMb: 512,
        pidsLimit: 64,
    });
    const transportSha256 = projectTransportSha256(profile);
    const tap = [
        'TAP version 13',
        ...projectLiveQualificationChecks.map((check, idx) => `ok ${idx + 1} - project live: ${check}`),
        '# profile-sha256=' + profile.profileSha256,
        '# image-digest=' + profile.imageDigest,
        '# transport-sha256=' + transportSha256,
        '# tests 5',
        '# fail 0',
        '# skipped 0',
        '',
    ].join('\n');
    return { profile, transportSha256, tap, key: 'a'.repeat(64) };
}

test('project qualification binds profile, image, transport, host, and signing key', () => {
    const { profile, transportSha256, tap, key } = fixture();
    const receipt = acceptProjectQualification({ tap, evidenceSha256: sha(tap), profile, key });
    const guard = createProjectEnvironmentGuard(receipt, key);
    guard(profile.profileSha256, profile.imageDigest, transportSha256);

    assert.throws(() => verifyProjectQualification(receipt, 'b'.repeat(64), {
        profileSha256: profile.profileSha256, imageDigest: profile.imageDigest, transportSha256,
    }), /does not match/);
    assert.throws(() => guard('f'.repeat(64), profile.imageDigest, transportSha256), /does not match/);
    assert.throws(() => guard(profile.profileSha256, 'f'.repeat(64), transportSha256), /does not match/);
    assert.throws(() => guard(profile.profileSha256, profile.imageDigest, 'f'.repeat(64)), /does not match/);
    assert.throws(() => acceptProjectQualification({
        tap: tap.replace('# fail 0', '# fail 1'), evidenceSha256: sha(tap.replace('# fail 0', '# fail 1')), profile, key,
    }), /five passing live checks/);
});
