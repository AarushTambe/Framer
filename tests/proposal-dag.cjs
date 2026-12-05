const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const { freezePacket } = require(path.join(build, 'v2/runtime/packet-seal.js'));
const { validatePlanProposal } = require(path.join(build, 'v2/runtime/proposal-dag.js'));
const revision = 'a'.repeat(64);

function packet(items) {
    const authoritativeTask = {
        rawTask: 'Render a fixture',
        specificationCompleteness: items.length ? 'ARCHITECT_SPECIFIED' : 'TASK_ONLY',
        unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals',
            ...(!items.length ? ['authoritativeAcceptanceCriteria'] : [])],
        authoritativeAcceptanceCriteria: {status: items.length ? 'POPULATED' : 'EMPTY_FOUND', items},
    };
    return freezePacket({implementationPacket: {authoritativeTask, persistentProjectState: {}, repositoryFacts: {},
        framerAnalysis: {}, diagnosticTelemetry: {}}}, revision);
}

const task = (id, dependsOn = [], acceptanceCriteria = []) => ({id, summary: 'Direction for ' + id, dependsOn, acceptanceCriteria});
const proposal = (source, tasks) => ({schemaVersion: 1, packet: source, proposal: {
    schemaVersion: 1, tasks, diagnosticClaim: 'Synthetic inference claim',
}});

test('built CLI compiles a sealed synthetic proposal only as unverified analysis', () => {
    const source = packet(['Retain original output', 'Add a fixture check']);
    const tasks = [task('verify', ['prepare'], [1]), task('prepare', [], [0])];
    const request = proposal(source, tasks);
    const run = (value) => spawnSync(process.execPath, [cli, 'packet', 'validate-plan',
        '--expected-revision', revision, '--expected-sha256', source.sha256], {
        cwd: os.tmpdir(), input: JSON.stringify(value), encoding: 'utf8', timeout: 30000,
    });
    const result = run(request);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(run(proposal(source, tasks.slice().reverse())).stdout, result.stdout);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(output), ['framerAnalysis']);
    assert.deepEqual(Object.keys(output.framerAnalysis), ['planProposal']);
    const report = output.framerAnalysis.planProposal;
    assert.equal(report.status, 'unverified');
    assert.equal(report.packetSha256, source.sha256);
    assert.equal(report.sourceRevision, revision);
    assert.deepEqual(report.tasks, tasks.slice().reverse());
    assert.deepEqual(report.criteriaCoverage, {status: 'referenced', count: 2});
    assert.deepEqual(report.diagnosticClaim, {text: 'Synthetic inference claim', status: 'unverified'});
    assert.doesNotMatch(result.stdout, /Retain original output|authoritativeTask|executed|fulfilled/);
});

test('reject malformed DAGs, absent references and stale sealed packet provenance', () => {
    const source = packet(['First criterion', 'Second criterion']);
    const prepare = task('prepare', [], [0]);
    const verify = task('verify', ['prepare'], [1]);
    const run = (tasks) => validatePlanProposal(proposal(source, tasks), revision, source.sha256);
    assert.throws(() => run([prepare, {...verify, dependsOn: ['unknown']}]), /Unknown proposed plan dependency/);
    assert.throws(() => run([{...prepare, dependsOn: ['verify']}, verify]), /dependency cycle/);
    assert.throws(() => run([prepare, {...verify, id: 'prepare'}]), /Duplicate.*ID/);
    assert.throws(() => run([prepare, {...verify, dependsOn: ['prepare', 'prepare']}]), /duplicate dependency/);
    assert.throws(() => run([prepare, {...verify, acceptanceCriteria: [1, 1]}]), /duplicate acceptance/);
    assert.throws(() => run([prepare, {...verify, acceptanceCriteria: [2]}]), /acceptance criterion index/);
    assert.throws(() => run([prepare, {...verify, acceptanceCriteria: []}]), /does not reference every/);
    assert.throws(() => run([prepare, {...verify, command: 'tool'}]), /Invalid plan proposal format/);
    assert.throws(() => run([prepare, {...verify, summary: 'x'.repeat(513)}]), /bounded single-line text/);
    const request = proposal(source, [prepare, verify]);
    assert.throws(() => validatePlanProposal({...request, schemaVersion: 2}, revision, source.sha256), /request version/);
    assert.throws(() => validatePlanProposal(request, 'b'.repeat(64), source.sha256), /revision mismatch/);
    assert.throws(() => validatePlanProposal(request, revision, 'b'.repeat(64)), /SHA-256 mismatch/);
    assert.throws(() => validatePlanProposal(request, revision), /separately recorded/);
    const bare = packet([]);
    const result = validatePlanProposal(proposal(bare, [task('prepare')]), revision, bare.sha256);
    assert.deepEqual(result.framerAnalysis.planProposal.criteriaCoverage, {status: 'missing', count: 0});
    assert.throws(() => validatePlanProposal(proposal(bare, [prepare]), revision, bare.sha256), /acceptance criterion index/);
});
