const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const cli = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'cli/index.js');
const root = fs.realpathSync(os.tmpdir());
const task = (id, dependsOn, outcome) => ({ id, dependsOn, handoff: { task: { rawTask: id } }, outcome });
const plan = { schemaVersion: 1, tasks: [task('doc', ['build'], 'pass'), task('build', [], 'fail'), task('qa', [], 'pass')] };
function run(workspace, input, ...args) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cli, 'journal-fixture', workspace, ...args], { cwd: root, timeout: 30000 });
        let stdout = '', stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (status) => resolve({ status, stdout, stderr }));
        child.stdin.end(JSON.stringify(input));
    });
}
test('journal survives process restart, serializes competing resumes and rejects altered evidence', async (t) => {
    const workspace = path.join(root, 'framer-fixture-run-' + randomUUID());
    t.after(() => {
        if (fs.existsSync(workspace) && path.dirname(fs.realpathSync(workspace)) === root) {
            fs.rmSync(workspace, { recursive: true });
        }
    });
    const invalid = await run(workspace, { ...plan, tasks: [task('a', ['a'], 'pass')] });
    assert.equal(invalid.status, 1);
    assert.equal(fs.existsSync(workspace), false);
    const start = await run(workspace, plan, '--stop-after', '1');
    assert.equal(start.status, 0, start.stderr);
    const first = JSON.parse(start.stdout);
    assert.equal(first.status, 'paused');
    assert.deepEqual(first.results, [{ id: 'build', status: 'failed', attempts: 1 }]);
    assert.equal(first.cursor, 1);
    // Exit a separate SQLite writer before COMMIT and verify the CLI recovers the original cursor.
    const interrupted = spawnSync(process.execPath, ['-e',
        "const db=require('better-sqlite3')(process.argv[1]);db.exec(\"BEGIN IMMEDIATE; UPDATE steps SET result = '{}'\");process.exit(73)",
        path.join(workspace, 'fixture-v1.sqlite')], { cwd: root, encoding: 'utf8' });
    assert.equal(interrupted.status, 73, interrupted.stderr);
    const inspected = await run(workspace, plan, '--inspect');
    assert.deepEqual(JSON.parse(inspected.stdout), first);
    assert.equal((await run(workspace, plan)).status, 1);
    const changed = structuredClone(plan);
    changed.tasks[0].handoff.task.rawTask = 'changed';
    assert.match((await run(workspace, changed, '--after', '1')).stderr, /identity mismatch/);
    const attempts = await Promise.all([1, 2].map(() => run(workspace, plan, '--after', '1', '--stop-after', '1')));
    assert.deepEqual(attempts.map((result) => result.status).sort(), [0, 1]);
    assert.match(attempts.find((result) => result.status === 1).stderr, /Stale fixture cursor/);
    const finished = await run(workspace, plan, '--after', '2');
    assert.equal(finished.status, 1);
    const final = JSON.parse(finished.stdout);
    assert.equal(final.cursor, 3);
    assert.equal(final.status, 'failed');
    assert.equal(final.planSha256, first.planSha256);
    assert.deepEqual(final.results.map((row) => row.status), ['failed', 'blocked', 'passed']);
    assert.deepEqual(JSON.parse((await run(workspace, plan, '--after', '3')).stdout), final);
    const db = require('better-sqlite3')(path.join(workspace, 'fixture-v1.sqlite'));
    try { db.prepare("UPDATE steps SET result = '{}' WHERE position = 0").run(); } finally { db.close(); }
    assert.match((await run(workspace, plan, '--inspect')).stderr, /integrity check failed/);
    const altered = require('better-sqlite3')(path.join(workspace, 'fixture-v1.sqlite'));
    try { altered.exec('CREATE VIEW substituted AS SELECT digest FROM plan'); } finally { altered.close(); }
    assert.match((await run(workspace, plan, '--inspect')).stderr, /Unexpected fixture journal schema/);
});
