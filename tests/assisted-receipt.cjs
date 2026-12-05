const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { freezePacket } = require(path.join(build, 'v2/runtime/packet-seal.js'));
const { assistedReceipt } = require(path.join(build, 'v2/runtime/assisted-receipt.js'));

test('assisted results are bound to a frozen packet and remain reported evidence', () => {
    const revision = 'a'.repeat(40);
    const packet = freezePacket({ implementationPacket: {
        authoritativeTask: {
            rawTask: 'Test the sample',
            specificationCompleteness: 'TASK_ONLY',
            unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals', 'authoritativeAcceptanceCriteria'],
            authoritativeAcceptanceCriteria: { status: 'EMPTY_FOUND', items: [] },
        },
        persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    } }, revision);
    const result = { schemaVersion: 1, sourceRevision: revision, packetSha256: packet.sha256,
        surface: 'codex', reportedOutcome: 'completed', artifactSha256: 'b'.repeat(64) };
    const receipt = assistedReceipt({ packet, result }, revision, packet.sha256);
    assert.equal(receipt.mode, 'manual-handoff');
    assert.equal(receipt.evidence, 'user-reported');
    assert.equal(receipt.artifactVerification, 'not-performed');
    assert.equal(receipt.reportedOutcome, 'completed');
    assert.match(receipt.resultSha256, /^[a-f0-9]{64}$/);
    assert.throws(() => assistedReceipt({ packet, result }, 'c'.repeat(40), packet.sha256), /revision mismatch/);
    assert.throws(() => assistedReceipt({ packet, result: { ...result, packetSha256: 'c'.repeat(64) } }, revision, packet.sha256));
    assert.throws(() => assistedReceipt({ packet, result: { ...result, verified: true } }, revision, packet.sha256));
    const command = spawnSync(process.execPath, [path.join(build, 'cli/index.js'), 'packet', 'verify-assisted',
        '--expected-revision', revision, '--expected-sha256', packet.sha256], {
        input: JSON.stringify({ packet, result }), encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(command.status, 0, command.stderr);
    assert.deepEqual(JSON.parse(command.stdout), receipt);
    const bytes = Buffer.from('isolated sample patch\n');
    const attached = { packet, result: { ...result, artifactSha256: createHash('sha256').update(bytes).digest('hex') },
        artifactBase64: bytes.toString('base64') };
    assert.equal(assistedReceipt(attached, revision, packet.sha256).artifactVerification, 'digest-verified');
    assert.equal(assistedReceipt(attached, revision, packet.sha256).evidence, 'user-reported');
    assert.throws(() => assistedReceipt({ ...attached, artifactBase64: 'Yg==' }, revision, packet.sha256), /mismatch/);
    assert.throws(() => assistedReceipt({ ...attached, artifactBase64: '!===' }, revision, packet.sha256), /mismatch/);
    assert.throws(() => assistedReceipt({ ...attached, artifactBase64: 'a'.repeat(700000) }, revision, packet.sha256), /512 KiB/);
});
