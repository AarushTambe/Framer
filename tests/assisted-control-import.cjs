const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { captureSources } = require(path.join(runtime, 'source-manifest'));
const { freezePacket } = require(path.join(runtime, 'packet-seal'));
const { importAssistedContribution } = require(path.join(runtime, 'assisted-control-import'));

test('assisted import validates exact scope, hashes and preserved acceptance bytes before integration', t => {
    const temp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, 'framer-import-test-'));
    t.after(() => fs.rmSync(root, { recursive: true }));
    fs.writeFileSync(path.join(root, 'source.js'), 'before');
    fs.writeFileSync(path.join(root, 'accept.js'), 'independent');
    const base = captureSources(root, ['source.js', 'accept.js']);
    const packet = freezePacket({ implementationPacket: {
        authoritativeTask: { rawTask: 'Fix sample', specificationCompleteness: 'TASK_ONLY',
            unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals', 'authoritativeAcceptanceCriteria'],
            authoritativeAcceptanceCriteria: { status: 'EMPTY_FOUND', items: [] } },
        persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    } }, base.sha256);
    const scope = { base, packet, baseSha256: base.sha256, packetSha256: packet.sha256,
        approvedPaths: ['source.js'], protectedPaths: ['accept.js'] };
    fs.writeFileSync(path.join(root, 'source.js'), 'after');
    const replacement = captureSources(root, ['source.js']);
    const upload = { replacement, expectedReplacementSha256: replacement.sha256, surface: 'codex', reportedOutcome: 'completed' };
    for (const overrides of [
        { protectedPaths: [] }, { protectedPaths: ['source.js'] }, { approvedPaths: ['accept.js'] },
        { baseSha256: '0'.repeat(64) }, { packetSha256: '0'.repeat(64) },
    ]) assert.throws(() => importAssistedContribution({ ...scope, ...overrides }, upload));
    assert.throws(() => importAssistedContribution(scope, { ...upload, expectedReplacementSha256: '0'.repeat(64) }));
    assert.throws(() => importAssistedContribution(scope, { ...upload, approvedPaths: ['accept.js'] }));
    const integrated = importAssistedContribution(scope, upload);
    assert.equal(path.dirname(integrated.workspace), temp);
    assert.match(path.basename(integrated.workspace), /^framer-restore-/);
    t.after(() => fs.rmSync(integrated.workspace, { recursive: true }));
    assert.equal(fs.readFileSync(path.join(integrated.workspace, 'source.js'), 'utf8'), 'after');
    assert.equal(fs.readFileSync(path.join(integrated.workspace, 'accept.js'), 'utf8'), 'independent');
    assert.equal(integrated.handoff.evidence, 'user-reported');
});
