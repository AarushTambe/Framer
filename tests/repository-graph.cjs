const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const cli = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'cli/index.js');

test('repository graph captures bounded, revisioned static topology without fabricating calls', (t) => {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const repo = fs.mkdtempSync(path.join(tempRoot, 'framer-graph-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(repo)) === tempRoot) fs.rmSync(repo, { recursive: true });
    });
    fs.writeFileSync(path.join(repo, 'a.ts'), "import { b } from './b';\nexport function a() { return b(); }\n");
    fs.writeFileSync(path.join(repo, 'b.ts'), "import { a } from './a';\nexport function b() { return a; }\n");
    const run = (...args) => spawnSync(process.execPath, [cli, 'graph', ...args], {
        cwd: repo, encoding: 'utf8', timeout: 30_000,
    });
    const graph = (...args) => {
        const result = run(...args);
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
    };
    const query = ['--root', 'file:a.ts', '--relation', 'imports', '--depth', '6'];
    const first = graph(...query);
    assert.deepEqual(first.nodes.map(({ id }) => id), ['file:a.ts', 'file:b.ts']);
    assert.deepEqual(first.edges.map(({ from, to, relation, source }) => [from, to, relation, source.line]), [
        ['file:a.ts', 'file:b.ts', 'imports', 1], ['file:b.ts', 'file:a.ts', 'imports', 1],
    ]);
    assert.equal(first.partial, false);
    assert.ok(first.edges.every((edge) => edge.provenance === 'observed' && /^[a-f\d]{64}$/.test(edge.source.contentHash)));
    const clone = fs.mkdtempSync(path.join(tempRoot, 'framer-graph-clone-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(clone)) === tempRoot) fs.rmSync(clone, { recursive: true });
    });
    for (const name of ['b.ts', 'a.ts']) fs.copyFileSync(path.join(repo, name), path.join(clone, name));
    const replica = spawnSync(process.execPath, [cli, 'graph', '--depth', '6'], {
        cwd: clone, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(replica.status, 0, replica.stderr);
    const restored = JSON.parse(replica.stdout);
    assert.notEqual(restored.nodes[0].label, graph('--depth', '6').nodes[0].label);
    assert.equal(restored.revision, first.revision);
    const same = graph(...query, '--direction', 'incoming');
    assert.equal(same.revision, first.revision);
    const partial = graph(...query, '--limit', '1');
    assert.equal(partial.partial, true);
    assert.equal(partial.edges.length, 0);
    assert.match(run('--depth', '99').stderr, /Graph depth/);
    fs.unlinkSync(path.join(repo, 'b.ts'));
    const changed = graph(...query, '--find', 'symbol:');
    assert.notEqual(changed.revision, first.revision);
    assert.deepEqual(changed.edges, []);
    assert.ok(changed.matches.some(({ label }) => label === 'a'));
    const longName = 'z'.repeat(256);
    fs.writeFileSync(path.join(repo, 'private.ts'),
        `class Safe { ['private-fixture-marker' + 2]() {} }\nexport const ${longName} = 1;\nexport const café = 2;\n`);
    const filtered = graph('--depth', '6', '--find', 'symbol:');
    assert.equal(filtered.partial, true);
    assert.doesNotMatch(JSON.stringify(filtered), /private-fixture-marker/);
    assert.ok(!JSON.stringify(filtered).includes(longName));
    assert.ok(filtered.matches.some(({ label }) => label === 'café'));
    fs.writeFileSync(path.join(repo, 'large.ts'),
        '/*' + 'é'.repeat(40_000) + '*/\nexport function atTail() { return 1; }\n');
    const large = graph('--root', 'file:large.ts', '--depth', '1');
    assert.ok(large.nodes.some(({ id }) => id === 'symbol:large.ts#atTail'));
});
