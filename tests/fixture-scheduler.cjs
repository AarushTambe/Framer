const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { runFixturePlan } = require(path.join(build, 'v2/runtime/fixture-scheduler.js'));
const task = (id, dependsOn = [], outcome = 'pass') => ({
    id, dependsOn, outcome, handoff: { task: { rawTask: 'Perform the explicit fixture task' } },
});
const plan = (...tasks) => ({ schemaVersion: 1, tasks });

test('dependency ordering, failure propagation and independent tasks are deterministic', () => {
    const input = plan(task('publish', ['test']), task('test', ['build']), task('build', [], 'fail'),
        task('docs'), task('format', ['docs']));
    const first = runFixturePlan(input);
    assert.deepEqual(runFixturePlan(input), first);
    assert.equal(first.adapter, 'deterministic-fixture');
    assert.equal(first.status, 'failed');
    assert.deepEqual(first.results, [
        { id: 'build', status: 'failed', attempts: 1 },
        { id: 'test', status: 'blocked', attempts: 0, blockedBy: ['build'] },
        { id: 'publish', status: 'blocked', attempts: 0, blockedBy: ['test'] },
        { id: 'docs', status: 'passed', attempts: 1 },
        { id: 'format', status: 'passed', attempts: 1 },
    ]);
});

test('validates the entire graph before returning a run', () => {
    for (const invalid of [
        plan(), plan(task('a'), task('a')), plan(task('a', ['b'])),
        plan(task('x'), task('a', ['b']), task('b', ['a'])),
        plan(task('a', ['a'])), plan(task('a'), task('b', ['a', 'a'])),
        plan(task('invalid id')), plan(task('a', [], 'execute')),
        plan({ ...task('a'), handoff: { candidateFiles: ['inferred.ts'] } }),
        plan(...Array.from({ length: 65 }, (_, id) => task(String(id)))),
        { ...plan(task('a')), schemaVersion: 2 },
    ]) assert.throws(() => runFixturePlan(invalid));
});

test('built CLI consumes an explain handoff and never executes its strings or writes a run', (t) => {
    const root = fs.realpathSync(os.tmpdir());
    const cwd = fs.mkdtempSync(path.join(root, 'framer-fixture-scheduler-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(cwd)) === root) fs.rmSync(cwd, { recursive: true });
    });
    const cli = (args, input) => spawnSync(process.execPath, [path.join(build, 'cli/index.js'), ...args],
        { cwd, input, encoding: 'utf8', timeout: 30000 });
    const handoff = cli(['explain', 'Create owned.txt', '--acceptance', 'Create owned.txt', '--handoff']);
    assert.equal(handoff.status, 0, handoff.stderr);
    const explicit = JSON.parse(handoff.stdout);
    const run = (input) => cli(['run-fixture'], input);
    const initialFiles = fs.readdirSync(cwd);
    const success = run(JSON.stringify(plan({ ...task('implement'), handoff: explicit })));
    assert.equal(success.status, 0, success.stderr);
    assert.equal(JSON.parse(success.stdout).status, 'passed');
    const failed = run(JSON.stringify(plan(task('fail', [], 'fail'))));
    assert.equal(failed.status, 1);
    assert.equal(JSON.parse(failed.stdout).results[0].status, 'failed');
    for (const invalid of ['private-invalid-input', ' '.repeat(65537), JSON.stringify(plan(task('a', ['a'])))]) {
        const rejected = run(invalid);
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, '');
        assert.doesNotMatch(rejected.stderr, /private-invalid-input/);
    }
    assert.deepEqual(fs.readdirSync(cwd), initialFiles);
});
