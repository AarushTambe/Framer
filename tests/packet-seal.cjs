const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const revision = 'a'.repeat(40);

test('freeze built explain JSON with five namespaces and verify integrity against a revision', (t) => {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const repo = fs.mkdtempSync(path.join(tempRoot, 'framer-packet-seal-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(repo)) === tempRoot) fs.rmSync(repo, {recursive: true});
    });
    fs.writeFileSync(path.join(repo, 'render.ts'), 'export function render() { return true; }\n');
    const run = (args, input) => spawnSync(process.execPath, [cli, ...args], {
        cwd: repo, input, encoding: 'utf8', timeout: 30000,
    });
    const explain = run(['explain', 'Update render', '--desired-behavior', 'Keep colors stable',
        '--requirement', 'Maintain existing output', '--acceptance', 'Run a fixture', '--json']);
    assert.equal(explain.status, 0, explain.stderr);
    const frozen = run(['packet', 'freeze', '--source-revision', revision], explain.stdout);
    assert.equal(frozen.status, 0, frozen.stderr);
    const output = JSON.parse(frozen.stdout);
    assert.equal(output.schemaVersion, 1);
    assert.equal(output.sourceRevision, revision);
    assert.deepEqual(Object.keys(output.implementationPacket).sort(), [
        'authoritativeTask', 'diagnosticTelemetry', 'framerAnalysis', 'persistentProjectState', 'repositoryFacts',
    ]);
    const actual = JSON.parse(explain.stdout).implementationPacket;
    for (const key of Object.keys(output.implementationPacket)) {
        assert.deepEqual(output.implementationPacket[key], actual[key]);
    }
    assert.equal(output.implementationPacket.authoritativeTask.specificationCompleteness, 'ARCHITECT_SPECIFIED');
    assert.deepEqual(output.implementationPacket.authoritativeTask.authoritativeAcceptanceCriteria.items, ['Run a fixture']);
    assert.equal(output.sha256, createHash('sha256').update(frozen.stdout.trim().replace(/,"sha256":"[a-f0-9]{64}"/, '')).digest('hex'));
    const reordered = run(['packet', 'freeze', '--source-revision', revision],
        JSON.stringify({implementationPacket: Object.fromEntries(Object.entries(actual).reverse())}));
    assert.equal(reordered.status, 0, reordered.stderr);
    assert.equal(reordered.stdout, frozen.stdout);
    const verify = (value, expected = revision, ...args) =>
        run(['packet', 'verify', '--expected-revision', expected, ...args], JSON.stringify(value));
    const confirmed = verify(output, revision, '--expected-sha256', output.sha256);
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.equal(JSON.parse(confirmed.stdout).integrity, 'verified');
    assert.match(verify(output, 'b'.repeat(40)).stderr, /revision mismatch/);
    assert.match(verify(output, revision, '--expected-sha256', '0'.repeat(64)).stderr, /SHA-256 mismatch/);
    const modified = structuredClone(output);
    modified.implementationPacket.framerAnalysis.primaryModificationSurface = {};
    assert.match(verify(modified).stderr, /SHA-256 mismatch/);
    assert.match(verify({...output, sha256: '0'.repeat(64)}).stderr, /SHA-256 mismatch/);
    assert.match(verify({...output, schemaVersion: 2}).stderr, /Unsupported frozen packet/);
    assert.match(verify({...output, implementationPacket: {...output.implementationPacket, task: 'extra'}}).stderr, /Unsupported implementation packet namespace/);
    const contradictory = JSON.parse(explain.stdout);
    contradictory.implementationPacket.authoritativeTask.specificationCompleteness = 'TASK_ONLY';
    assert.match(run(['packet', 'freeze', '--source-revision', revision], JSON.stringify(contradictory)).stderr,
        /Contradictory authoritative task/);
    assert.match(run(['packet', 'freeze'], explain.stdout).stderr, /required option/);
    const bare = run(['explain', 'Update render', '--json']);
    assert.equal(bare.status, 0, bare.stderr);
    const bareFrozen = run(['packet', 'freeze', '--source-revision', revision], bare.stdout);
    assert.equal(bareFrozen.status, 0, bareFrozen.stderr);
    const bareAuthority = JSON.parse(bareFrozen.stdout).implementationPacket.authoritativeTask;
    assert.equal(bareAuthority.specificationCompleteness, 'TASK_ONLY');
    assert.deepEqual(bareAuthority.authoritativeAcceptanceCriteria.items, []);
});
