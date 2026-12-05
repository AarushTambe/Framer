const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { captureSources } = require(path.join(build, 'v2/runtime/source-manifest.js'));
const { canonicalJson } = require(path.join(build, 'v2/runtime/packet-seal.js'));
const { prepareRealProjectProfile, verifyRealProjectProfile } = require(path.join(build, 'v2/runtime/project-profile.js'));

const sha = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'framer-real-profile-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    const lockfile = '{"lockfileVersion":3,"packages":{}}\n';
    const tsconfig = '{"compilerOptions":{"strict":true}}\n';
    fs.writeFileSync(path.join(dir, 'package-lock.json'), lockfile);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), tsconfig);
    fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const value: number = 1;\n');
    fs.writeFileSync(path.join(dir, 'tests/index.test.cjs'), 'const assert = require("node:assert/strict");\n');
    const base = captureSources(dir, ['package-lock.json', 'tsconfig.json', 'src/index.ts', 'tests/index.test.cjs']);
    const validRequest = {
        repoRootId: 'sample-ts-repo',
        imageDigest: 'a'.repeat(64),
        dependencyLayerDigest: 'b'.repeat(64),
        lockfilePath: 'package-lock.json',
        lockfileSha256: sha(lockfile),
        tsconfigPath: 'tsconfig.json',
        tsconfigSha256: sha(tsconfig),
        editablePaths: ['src/index.ts'],
        expectedAbsentPaths: ['src/helper.ts'],
        protectedTestPaths: ['tests/index.test.cjs'],
        compileArgv: [
            '/usr/local/bin/node', '/workspace/node_modules/typescript/bin/tsc',
            '--project', '/workspace/tsconfig.json', '--noEmit', '--incremental', 'false',
        ],
        testArgv: ['/usr/local/bin/node', '--test', '--test-concurrency=1', '/workspace/tests/index.test.cjs'],
        cwd: '/workspace',
        envAllowlist: ['NODE_ENV=test'],
        maxDiagnosticBytes: 4096,
        timeoutMs: 15000,
        memoryMb: 512,
        pidsLimit: 64,
        network: 'none',
    };
    return { dir, base, validRequest };
}

test('RealProjectProfileV1 prepares, pins, and verifies deterministic canonical profiles', t => {
    const { dir, base, validRequest } = fixture(t);
    const profile = prepareRealProjectProfile(base, validRequest);
    assert.equal(profile.schemaVersion, 1);
    assert.match(profile.profileSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(verifyRealProjectProfile(base, profile), profile);
    const { profileSha256, ...body } = profile;
    assert.equal(profileSha256, sha(canonicalJson({ sourceManifestSha256: base.sha256, profile: body })));
    assert.throws(() => verifyRealProjectProfile(base, { ...profile, profileSha256: sha(canonicalJson(body)) }), /digest/);

    const tampered = { ...profile, timeoutMs: 15001 };
    assert.throws(() => verifyRealProjectProfile(base, tampered), /digest or canonical fields mismatch/);
    assert.throws(() => verifyRealProjectProfile(base, { ...profile, extra: true }), /unexpected or missing fields/);

    const editsOnly = prepareRealProjectProfile(base, { ...validRequest, expectedAbsentPaths: [] });
    assert.deepEqual(editsOnly.expectedAbsentPaths, []);
    assert.deepEqual(verifyRealProjectProfile(base, editsOnly), editsOnly);

    fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const value: number = 2;\n');
    const changedSource = captureSources(dir, profile.allowedSourcePaths);
    assert.throws(() => verifyRealProjectProfile(changedSource, profile), /digest or canonical fields mismatch/);
    assert.notEqual(prepareRealProjectProfile(changedSource, validRequest).profileSha256, profileSha256);
});

test('RealProjectProfileV1 admits only exact trusted compiler and test arguments', t => {
    const { base, validRequest } = fixture(t);
    const { compileArgv, testArgv } = validRequest;
    for (const args of [
        ['npm', 'run', 'build'],
        ['node', ...compileArgv.slice(1)],
        [compileArgv[0], '/workspace/src/index.ts', ...compileArgv.slice(2)],
        [...compileArgv.slice(0, 3), '/workspace/other.json', ...compileArgv.slice(4)],
        [...compileArgv, '--outDir', '/tmp'],
        [compileArgv[0], '-e', ''],
    ]) {
        assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, compileArgv: args }), /compileArgv/);
    }
    for (const args of [
        ...['--require', '--import', '--loader', '--inspect'].map(flag => [testArgv[0], flag, ...testArgv.slice(1)]),
        [...testArgv.slice(0, -1), '/workspace/src/index.ts'],
        [...testArgv.slice(0, -1), '/workspace/tests/../tests/index.test.cjs'],
        [...testArgv, '/workspace/tests/index.test.cjs'],
        testArgv.slice(0, -1),
        new Array(testArgv.length),
    ]) {
        assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, testArgv: args }), /testArgv/);
    }
});

test('RealProjectProfileV1 rejects unpinned digests, writable configs, and network/env escapes', t => {
    const { base, validRequest } = fixture(t);

    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, imageDigest: 'latest' }), /SHA-256/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, lockfileSha256: 'c'.repeat(64) }), /lockfileSha256/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, tsconfigSha256: 'd'.repeat(64) }), /tsconfigSha256/);

    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, editablePaths: ['src/index.ts', 'tests/index.test.cjs'] }), /disjoint/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, editablePaths: ['package-lock.json'] }), /read-only/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, editablePaths: ['tsconfig.json'] }), /read-only/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, expectedAbsentPaths: ['../escape.ts'] }), /repository-relative paths/);

    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, cwd: '/tmp' }), /\/workspace/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, network: 'bridge' }), /none/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, envAllowlist: ['FRAMER_PLAN_APPROVAL_KEY=secret'] }), /unapproved/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, timeoutMs: 60000 }), /timeoutMs/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, memoryMb: 4096 }), /memoryMb/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, pidsLimit: 512 }), /pidsLimit/);
});

test('RealProjectProfileV1 validates the pinned compiler config bytes and exact source selectors', t => {
    const { dir, base, validRequest } = fixture(t);
    const prepareWithConfigBytes = bytes => {
        fs.writeFileSync(path.join(dir, 'tsconfig.json'), bytes);
        return prepareRealProjectProfile(captureSources(dir, base.files.map(file => file.path)), {
            ...validRequest, tsconfigSha256: sha(bytes),
        });
    };
    const prepareWithConfig = config => prepareWithConfigBytes(JSON.stringify(config));
    assert.doesNotThrow(() => prepareWithConfig({ compilerOptions: { strict: true }, files: ['src/index.ts'] }));
    assert.doesNotThrow(() => prepareWithConfigBytes('{\n "compilerOptions": {"strict": true}, "files": ["src\\/index.ts"]}\n'));
    assert.throws(() => prepareWithConfigBytes('{"compilerOptions":{"typeRoots":["../outside"]},"compilerOptions":{"strict":true}}'),
        /unique JSON keys/);
    assert.throws(() => prepareWithConfigBytes('{"compilerOptions":{"strict":"true","str\\u0069ct":true}}'), /unique JSON keys/);
    for (const config of [
        { extends: './other.json' },
        { references: [{ path: '../other' }] },
        { compilerOptions: { plugins: [{ name: 'untrusted' }] } },
        { compilerOptions: { typeRoots: ['../types'] } },
        { compilerOptions: { tsBuildInfoFile: '../build-info' } },
        { compilerOptions: { strict: 'true' } },
        { files: ['src/INDEX.ts'] },
        { files: ['src/../src/index.ts'] },
        { files: ['src/helper.ts'] },
        { include: ['../**/*'] },
    ]) {
        assert.throws(() => prepareWithConfig(config), /tsconfig/);
    }

    const nestedConfig = '{"files":["index.ts"]}';
    fs.writeFileSync(path.join(dir, 'src/tsconfig.json'), nestedConfig);
    const nestedSource = captureSources(dir, [...base.files.map(file => file.path), 'src/tsconfig.json']);
    const compileArgv = validRequest.compileArgv.map(arg => arg === '/workspace/tsconfig.json' ? '/workspace/src/tsconfig.json' : arg);
    assert.doesNotThrow(() => prepareRealProjectProfile(nestedSource, {
        ...validRequest, compileArgv, tsconfigPath: 'src/tsconfig.json', tsconfigSha256: sha(nestedConfig),
    }));
});

test('RealProjectProfileV1 rejects case and parent aliases and prevents dependency or package metadata overrides', t => {
    const { dir, base, validRequest } = fixture(t);
    for (const file of ['SRC/helper.ts', 'tests/INDEX.test.cjs', 'tests', 'src/index.ts/nested.ts']) {
        assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, expectedAbsentPaths: [file] }), /collision/);
    }
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, editablePaths: ['src/INDEX.ts'] }), /editablePaths/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, protectedTestPaths: ['tests/INDEX.test.cjs'] }), /protectedTestPaths/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, lockfilePath: './package-lock.json' }), /lockfilePath/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, expectedAbsentPaths: ['src/package.json'] }), /read-only/);
    assert.throws(() => prepareRealProjectProfile(base, { ...validRequest, expectedAbsentPaths: ['src/TSCONFIG.test.json'] }), /read-only/);

    const capturedPaths = base.files.map(file => file.path);
    fs.writeFileSync(path.join(dir, 'src/package.json'), '{}');
    const packageMetadata = captureSources(dir, [...capturedPaths, 'src/package.json']);
    assert.throws(() => prepareRealProjectProfile(packageMetadata, {
        ...validRequest, editablePaths: ['src/package.json'],
    }), /read-only/);

    fs.writeFileSync(path.join(dir, 'tests/[index].cjs'), '');
    const globTest = captureSources(dir, [...capturedPaths, 'tests/[index].cjs']);
    assert.throws(() => prepareRealProjectProfile(globTest, {
        ...validRequest, protectedTestPaths: ['tests/[index].cjs'],
    }), /literal test files/);

    fs.mkdirSync(path.join(dir, 'src/Node_Modules'));
    fs.writeFileSync(path.join(dir, 'src/Node_Modules/index.js'), '');
    const dependencies = captureSources(dir, [...capturedPaths, 'src/Node_Modules/index.js']);
    assert.throws(() => prepareRealProjectProfile(dependencies, validRequest), /reserved node_modules/);
});
