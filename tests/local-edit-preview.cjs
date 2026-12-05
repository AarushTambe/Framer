const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { createSourceManifest } = require(path.join(runtime, 'source-manifest.js'));
const { freezePacket } = require(path.join(runtime, 'packet-seal.js'));
const { previewLocalEdits } = require(path.join(runtime, 'local-edit-preview.js'));

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = contents => Buffer.from(contents).toString('base64');

function fixture() {
    const paths = ['src/z.js', 'src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'test/independent.js'];
    const base = createSourceManifest(paths.map(path => {
        const contents = 'base: ' + path;
        return { path, bytes: Buffer.byteLength(contents), sha256: sha256(contents), contentBase64: encode(contents) };
    }));
    const implementationPacket = {
        authoritativeTask: {
            rawTask: 'Change the approved source files',
            specificationCompleteness: 'TASK_ONLY',
            unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals', 'authoritativeAcceptanceCriteria'],
            authoritativeAcceptanceCriteria: { status: 'EMPTY_FOUND', items: [] },
        },
        persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    };
    const packet = freezePacket({ implementationPacket }, base.sha256);
    const policy = { packetSha256: packet.sha256, baseSha256: base.sha256, approvedPaths: paths.slice(0, -1) };
    const replacement = (path, contents) => ({
        path, expectedBaseSha256: base.files.find(file => file.path === path).sha256, contentBase64: encode(contents),
    });
    const envelope = {
        schemaVersion: 1, packet, base, proposal: {
            schemaVersion: 1, packetSha256: packet.sha256, baseSha256: base.sha256,
            replacements: [replacement('src/z.js', 'replacement: z'), replacement('src/a.js', 'replacement: a')],
        },
    };
    return { base, envelope, implementationPacket, policy, replacement };
}

test('preview binds approved text changes and returns canonical hash and size metadata only', () => {
    const { base, envelope, policy } = fixture();
    const original = JSON.stringify(envelope);
    const preview = previewLocalEdits(envelope, policy);
    assert.deepEqual(preview, {
        schemaVersion: 1, mode: 'proposal-only', status: 'preview', packetSha256: policy.packetSha256, baseSha256: base.sha256,
        replacements: ['a', 'z'].map(name => {
            const file = base.files.find(item => item.path === `src/${name}.js`);
            const replacement = `replacement: ${name}`;
            return { path: file.path, beforeSha256: file.sha256, afterSha256: sha256(replacement),
                beforeBytes: file.bytes, afterBytes: Buffer.byteLength(replacement) };
        }),
    });
    assert.equal(JSON.stringify(envelope), original);
});

test('preview rejects stale source and packet hashes and changes to trusted approvals', () => {
    const { base, envelope, implementationPacket, policy } = fixture();
    const wrongRevision = freezePacket({ implementationPacket }, 'a'.repeat(64));
    assert.throws(() => previewLocalEdits({
        ...envelope, packet: wrongRevision, proposal: { ...envelope.proposal, packetSha256: wrongRevision.sha256 },
    }, { ...policy, packetSha256: wrongRevision.sha256 }), /source revision mismatch/);
    assert.throws(() => previewLocalEdits({
        ...envelope, packet: { ...envelope.packet, sha256: 'a'.repeat(64) },
    }, policy), /packet SHA-256 mismatch/);
    assert.throws(() => previewLocalEdits({
        ...envelope, base: { ...base, sha256: 'a'.repeat(64) },
    }, policy), /manifest SHA-256 mismatch/);
    assert.throws(() => previewLocalEdits(envelope, { ...policy, approvedPaths: ['src/*.js'] }), /exact paths/);
    assert.throws(() => previewLocalEdits(envelope, { ...policy, approvedPaths: ['src/a.js', 'src/a.js'] }), /distinct exact paths/);
});

test('preview rejects unauthorized paths, commands and malformed or excessive proposal content', () => {
    const { envelope, policy, replacement } = fixture();
    const change = (replacements, extra = {}) => previewLocalEdits({
        ...envelope, proposal: { ...envelope.proposal, replacements, ...extra },
    }, policy);
    const valid = replacement('src/a.js', 'different');
    assert.throws(() => change([replacement('test/independent.js', 'changed')]), /unapproved/);
    assert.throws(() => change([{ ...valid, path: 'src/A.js' }]), /unapproved/);
    assert.throws(() => change([{ ...valid, path: 'src/../test/independent.js' }]), /unapproved/);
    assert.throws(() => change([valid, valid]), /duplicate/);
    assert.throws(() => change([{ ...valid, expectedBaseSha256: 'a'.repeat(64) }]), /base file SHA-256 mismatch/);
    assert.throws(() => change([valid], { command: 'fixture' }), /Unsupported local edit preview format/);
    assert.throws(() => change([{ ...valid, command: 'fixture' }]), /Unsupported local edit preview format/);
    assert.throws(() => change([replacement('src/a.js', 'base: src/a.js')]), /leave its target unchanged/);
    assert.throws(() => change([{ ...valid, contentBase64: 'YQ' }]), /canonical base64/);
    assert.throws(() => change([replacement('src/a.js', Buffer.from([0xc0, 0xaf]))]), /UTF-8/);
    assert.throws(() => change([replacement('src/a.js', 'like\0binary')]), /NUL/);
    assert.throws(() => change([replacement('src/a.js', 'x'.repeat(16 * 1024 + 1))]), /per-file budget/);
    assert.throws(() => change(['a', 'b', 'c', 'd'].map(name => replacement(`src/${name}.js`, 'x'.repeat(16 * 1024)))),
        /total replacement byte budget/);
    assert.throws(() => change(Array.from({ length: 9 }, () => valid)), /replacement bounds/);
});

test('built CLI requires an independent allowlist and outputs preview metadata', () => {
    const { envelope, policy } = fixture();
    const cli = path.resolve(runtime, '../../cli/index.js');
    const run = (paths) => spawnSync(process.execPath, [cli, 'workspace', 'preview-local-edits',
        '--packet-sha256', policy.packetSha256, '--base-sha256', policy.baseSha256, '--allow', ...paths],
    { input: JSON.stringify(envelope), encoding: 'utf8', timeout: 10000 });
    const accepted = run(policy.approvedPaths);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), previewLocalEdits(envelope, policy));
    const denied = run(['src/z.js']);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /unapproved/);
});
