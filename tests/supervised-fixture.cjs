const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { runSupervisedFixture } = require(path.join(build, 'v2/runtime/supervised-fixture.js'));

const task = (id, outcome, dependsOn = []) => ({ id, outcome, dependsOn, handoff: { task: { rawTask: id } } });
const plan = { schemaVersion: 1, tasks: [task('verify', 'pass')] };

test('supervised child returns validated task results without inheriting Node options', async () => {
    const prior = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--require=missing-supervised-fixture-preload';
    try {
        const evidence = await runSupervisedFixture({
            schemaVersion: 1,
            tasks: [task('build', 'fail'), task('verify', 'pass', ['build']), task('inspect', 'pass')],
        }, { timeoutMs: 10_000 });
        assert.equal(evidence.mode, 'deterministic-fixture');
        assert.equal(evidence.outcome, 'completed');
        assert.equal(evidence.started, true);
        assert.equal(evidence.exitCode, 0);
        assert.equal(evidence.signal, null);
        assert.equal(evidence.stderrBytes, 0);
        assert.ok(evidence.stdoutBytes > 0);
        assert.equal(evidence.result.status, 'failed');
        assert.deepEqual(evidence.result.results.map(({ status }) => status), ['failed', 'blocked', 'passed']);
    } finally {
        if (prior === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = prior;
    }
});

test('deadline and if requested cancellation return only after the child closes', async () => {
    const timeout = await runSupervisedFixture(plan, { timeoutMs: 50, fixtureDelayMs: 5000 });
    assert.equal(timeout.started, true);
    assert.equal(timeout.outcome, 'timed-out');
    assert.ok(timeout.signal || timeout.exitCode !== 0);
    assert.equal(timeout.result, undefined);

    const controller = new AbortController();
    const running = runSupervisedFixture(plan, { timeoutMs: 10_000, signal: controller.signal, fixtureDelayMs: 5000 });
    const timer = setTimeout(() => controller.abort(), 50);
    try {
        const cancelled = await running;
        assert.equal(cancelled.started, true);
        assert.equal(cancelled.outcome, 'cancelled');
        assert.ok(cancelled.signal || cancelled.exitCode !== 0);
        assert.equal(cancelled.result, undefined);
    } finally { clearTimeout(timer); }
});

test('pre-aborted and invalid requests never start fixture work', async () => {
    const evidence = await runSupervisedFixture(plan, { timeoutMs: 100, signal: AbortSignal.abort() });
    assert.equal(evidence.outcome, 'cancelled');
    assert.equal(evidence.started, false);
    assert.equal(evidence.exitCode, null);
    await assert.rejects(runSupervisedFixture(plan, { timeoutMs: Infinity }), /fixture limits/);
    await assert.rejects(runSupervisedFixture(plan, { timeoutMs: 100, fixtureDelayMs: 5001 }), /fixture limits/);
    await assert.rejects(runSupervisedFixture({ ...plan, extra: 'x'.repeat(64 * 1024) }, { timeoutMs: 100 }), /exceeds 64 KiB/);
    await assert.rejects(runSupervisedFixture({ schemaVersion: 1, tasks: [task('verify', 'pass', ['absent'])] },
        { timeoutMs: 100 }), /Unknown fixture dependency/);
});

test('built CLI exposes supervised results as fixture evidence', () => {
    const cli = path.join(build, 'cli/index.js');
    const run = (input) => spawnSync(process.execPath, [cli, 'worker-fixture', 'supervise'], {
        input: JSON.stringify(input), encoding: 'utf8', timeout: 15000,
    });
    const success = run(plan);
    assert.equal(success.status, 0, success.stderr);
    assert.equal(JSON.parse(success.stdout).mode, 'deterministic-fixture');
    const failure = run({ schemaVersion: 1, tasks: [task('verify', 'fail')] });
    assert.equal(failure.status, 1, failure.stderr);
    assert.equal(JSON.parse(failure.stdout).result.status, 'failed');
});
