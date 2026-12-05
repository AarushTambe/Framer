const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { getDb } = require(path.join(build, 'core/indexer/db.js'));
const { compareTaskLinks } = require(path.join(build, 'v2/intelligence/task-link-ranking.js'));
const hash = value => createHash('sha256').update(value).digest('hex');
const scope = {
    projectId: '00000000-0000-4000-8000-000000000001',
    repositoryId: '00000000-0000-4000-8000-000000000002',
    taskId: '00000000-0000-4000-8000-000000000003',
    selectionId: hash('selection'),
};
function link(id, file, content, status = 'current') {
    const source = {path: file, contentHash: hash(content)};
    return {id: '00000000-0000-4000-8000-' + String(id).padStart(12, '0'),
        nodeId: 'file:' + file, relation: 'affects', evidence: {kind: 'explicit', note: 'synthetic fixture'},
        pinned: {selectionId: hash('previous'), sourceRevision: hash('previous revision'), source},
        status, ...(status !== 'unobserved' && {comparison: {source}}),
    };
}

test('compare bounded FTS5 and explicit links against labeled paths, rejecting stale local bytes', (t) => {
    const tmp = fs.realpathSync(os.tmpdir());
    const repo = fs.mkdtempSync(path.join(tmp, 'framer-graph-context-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(repo)) === tmp) fs.rmSync(repo, {recursive: true});
    });
    const files = {
        'main.ts': 'export function render() {}',
        'decoy.ts': '// render',
        'serializer.ts': 'export function encode() {}',
        'stale.ts': 'replaced',
    };
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), content);
    fs.mkdirSync(path.join(repo, '.framer'));
    const db = getDb(repo);
    try {
        const insert = db.prepare('INSERT INTO chunks (path,content,start_line,end_line,type) VALUES (?, ?, 1, 1, ?)');
        for (const [file, content] of Object.entries(files)) insert.run(file, content, 'file');
    } finally { db.close(); }
    const input = {...scope, schemaVersion: 1, sourceRevision: hash('revision'), partial: false, links: [
        link(1, 'serializer.ts', files['serializer.ts']),
        link(2, 'main.ts', files['main.ts']),
        link(3, 'stale.ts', 'old bytes'),
        link(4, 'absent.ts', '', 'unobserved'),
        link(5, 'review.ts', '', 'changed'),
    ]};
    const run = (body, limit = 2) => compareTaskLinks(repo, 'render', scope, body, limit, ['main.ts', 'serializer.ts']);
    const report = run(input);
    assert.equal(report.lexical.status, 'available');
    assert.deepEqual(report.lexical.candidates.map(row => row.path).sort(), ['decoy.ts', 'main.ts']);
    assert.deepEqual(report.expanded.candidates.map(row => row.path), ['serializer.ts', 'main.ts']);
    assert.deepEqual(report.expanded.excluded.map(row => row.reason), ['local-content-unverified', 'unobserved', 'changed']);
    assert.deepEqual(report.evaluation.lexical, {hits: 1, returned: 2, relevant: 2, precision: 0.5, recall: 0.5});
    assert.deepEqual(report.evaluation.expanded, {hits: 2, returned: 2, relevant: 2, precision: 1, recall: 1});
    assert.ok(report.expanded.candidates.every(row => row.provenance === 'explicit-task-link' &&
        row.pinnedSelectionId === hash('previous')));
    assert.doesNotMatch(JSON.stringify(report), /synthetic fixture|export function/);
    assert.equal(run(input, 1).expanded.candidates.length, 1);
    assert.throws(() => run({...input, projectId: scope.taskId}), /scope/);
    assert.throws(() => run({...input, links: [link(6, '../outside.ts', '')]}), /source path/);
    assert.throws(() => run({...input, links: [{...input.links[0], comparison: undefined}]}), /conflicts/);
    t.diagnostic('Labeled fixture at k=2: FTS5 precision/recall 0.50/0.50; expanded precision/recall 1.00/1.00.');
});
