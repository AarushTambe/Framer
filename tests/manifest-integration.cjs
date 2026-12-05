const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const { captureSources, restoreSources } = require(path.join(build, 'v2/runtime/source-manifest.js'));
const { integrateSources } = require(path.join(build, 'v2/runtime/manifest-integration.js'));
const { freezePacket } = require(path.join(build, 'v2/runtime/packet-seal.js'));
const temp = fs.realpathSync(os.tmpdir());

function workspaceCleanup(t, workspace, prefix) {
    t.after(() => {
        const resolved = fs.realpathSync(workspace);
        if (resolved === workspace && path.dirname(resolved) === temp && path.basename(resolved).startsWith(prefix)) {
            fs.rmSync(resolved, {recursive: true});
        }
    });
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(temp, 'framer-manifest-integration-'));
    workspaceCleanup(t, root, 'framer-manifest-integration-');
    const baseRoot = path.join(root, 'base');
    const editRoot = path.join(root, 'edit');
    fs.mkdirSync(baseRoot);
    fs.mkdirSync(editRoot);
    fs.writeFileSync(path.join(baseRoot, 'feature.cjs'), 'module.exports = () => 3;\n');
    fs.writeFileSync(path.join(baseRoot, 'fixture.test.cjs'),
        "const assert = require('node:assert/strict'); require('node:test')('fixture calculation', () => assert.equal(require('./feature.cjs')(), 4));\n");
    fs.writeFileSync(path.join(editRoot, 'feature.cjs'), 'module.exports = () => 4;\n');
    fs.writeFileSync(path.join(editRoot, 'new.cjs'), 'module.exports = 2;\n');
    const base = captureSources(baseRoot, ['feature.cjs', 'fixture.test.cjs']);
    const replacement = captureSources(editRoot, ['feature.cjs']);
    const replacements = [{path: 'feature.cjs', expectedBaseSha256: base.files[0].sha256}];
    return {root, baseRoot, editRoot, packageBody: {schemaVersion: 1, base, replacement, replacements}};
}

test('authorized fixture replacement fixes a known failed test in a disposable integrated workspace', (t) => {
    const {root, baseRoot, editRoot, packageBody} = fixture(t);
    const {base, replacement} = packageBody;
    const original = restoreSources(base, base.sha256).workspace;
    workspaceCleanup(t, original, 'framer-restore-');
    const standaloneEnv = {...process.env};
    delete standaloneEnv.NODE_TEST_CONTEXT;
    const verify = (cwd) => spawnSync(process.execPath, ['--test', 'fixture.test.cjs'],
        {cwd, env: standaloneEnv, encoding: 'utf8', timeout: 30000});
    const before = verify(original);
    assert.equal(before.status, 1, before.stderr);
    assert.match(before.stdout, /# fail 1/);
    const result = spawnSync(process.execPath, [cli, 'workspace', 'integrate', '--base-sha256', base.sha256,
        '--replacement-sha256', replacement.sha256],
        {cwd: root, input: JSON.stringify(packageBody), encoding: 'utf8', timeout: 30000});
    assert.equal(result.status, 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    workspaceCleanup(t, receipt.workspace, 'framer-restore-');
    assert.deepEqual(receipt.replacedPaths, ['feature.cjs']);
    assert.equal(receipt.baseSha256, base.sha256);
    assert.equal(receipt.replacementSha256, replacement.sha256);
    assert.notEqual(receipt.workspace, original);
    assert.notEqual(receipt.sha256, base.sha256);
    const after = verify(receipt.workspace);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /# pass 1/);
    assert.equal(captureSources(baseRoot, ['feature.cjs', 'fixture.test.cjs']).sha256, base.sha256);
    assert.equal(captureSources(editRoot, ['feature.cjs']).sha256, replacement.sha256);
    assert.equal(captureSources(receipt.workspace, ['feature.cjs', 'fixture.test.cjs']).sha256, receipt.sha256);
    t.diagnostic('Same Node test failed before and passed after authorized synthetic replacement.');
});

test('reject stale base hashes, unexpected paths, extra entries and altered replacement authorization', (t) => {
    const {editRoot, packageBody} = fixture(t);
    const {base, replacement, replacements} = packageBody;
    const apply = (input, baseHash = base.sha256, replacementHash = replacement.sha256) =>
        integrateSources(input, baseHash, replacementHash);
    assert.throws(() => apply(packageBody, 'b'.repeat(64)), /manifest SHA-256 mismatch/);
    assert.throws(() => apply(packageBody, base.sha256, 'a'.repeat(64)), /manifest SHA-256 mismatch/);
    assert.throws(() => apply({...packageBody, replacements: []}), /requires one explicit allowed path/);
    assert.throws(() => apply({...packageBody, replacements: [...replacements, ...replacements]}), /requires one explicit allowed path/);
    assert.throws(() => apply({...packageBody, replacements: [{...replacements[0], path: 'Feature.cjs'}]}), /allowlist and manifest differ/);
    assert.throws(() => apply({...packageBody, replacements: [{...replacements[0], expectedBaseSha256: 'f'.repeat(64)}]}), /file SHA-256 conflicts/);
    const added = captureSources(editRoot, ['new.cjs']);
    assert.throws(() => apply({...packageBody, replacement: added, replacements: [
        {path: 'new.cjs', expectedBaseSha256: replacements[0].expectedBaseSha256},
    ]}, base.sha256, added.sha256), /missing from the base/);
    assert.throws(() => apply({...packageBody, schemaVersion: 2}), /Unsupported workspace integration format/);
});

test('assisted integration binds the attached replacement to the recorded packet and base', (t) => {
    const { root, packageBody: { base, replacement, replacements } } = fixture(t);
    const packet = freezePacket({ implementationPacket: {
        authoritativeTask: { rawTask: 'Fix sample', specificationCompleteness: 'TASK_ONLY',
            unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals', 'authoritativeAcceptanceCriteria'],
            authoritativeAcceptanceCriteria: { status: 'EMPTY_FOUND', items: [] } },
        persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    } }, base.sha256);
    const artifact = Buffer.from(JSON.stringify(replacement));
    const result = { schemaVersion: 1, sourceRevision: base.sha256, packetSha256: packet.sha256,
        surface: 'codex', reportedOutcome: 'completed', artifactSha256: createHash('sha256').update(artifact).digest('hex') };
    const handoff = { packet, result, artifactBase64: artifact.toString('base64') };
    const run = (input, expectedPacket = packet.sha256) => spawnSync(process.execPath, [cli, 'workspace', 'integrate-assisted',
        '--base-sha256', base.sha256, '--replacement-sha256', replacement.sha256, '--packet-sha256', expectedPacket],
    { cwd: root, input: JSON.stringify({ schemaVersion: 1, base, handoff: input, replacements }), encoding: 'utf8', timeout: 30_000 });
    assert.match(run(handoff, 'b'.repeat(64)).stderr, /packet SHA-256 mismatch/);
    assert.match(run({ ...handoff, artifactBase64: 'Yg==' }).stderr, /artifact SHA-256 mismatch/);
    assert.match(run({ ...handoff, result: { ...result, reportedOutcome: 'failed' } }).stderr, /completed report/);
    const integrated = run(handoff);
    assert.equal(integrated.status, 0, integrated.stderr);
    const receipt = JSON.parse(integrated.stdout);
    workspaceCleanup(t, receipt.workspace, 'framer-restore-');
    assert.equal(receipt.handoff.evidence, 'user-reported');
    assert.equal(receipt.handoff.artifactVerification, 'digest-verified');
    assert.deepEqual(receipt.replacedPaths, ['feature.cjs']);
    assert.match(fs.readFileSync(path.join(receipt.workspace, 'feature.cjs'), 'utf8'), /=> 4/);
});
