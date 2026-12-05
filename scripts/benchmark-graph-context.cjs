const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const framer = path.resolve(__dirname, '..');
const ledger = process.argv[2];
if (!ledger) throw new Error('Supply the local ChatLedger checkout.');
const build = process.env.FRAMER_TEST_BUILD ?? path.join(framer, 'dist');
const cli = path.join(build, 'cli/index.js');
const { compareTaskLinks } = require(path.join(build, 'v2/intelligence/task-link-ranking.js'));
const { repositoryGraph } = require(path.join(build, 'v2/intelligence/graph.js'));
const { FTS5Retriever } = require(path.join(build, 'core/retrieval/fts5.js'));
const heldOut = process.argv[3] === '--held-out-imports';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const temp = fs.realpathSync(os.tmpdir());
const workspace = fs.mkdtempSync(path.join(temp, 'framer-context-benchmark-'));

const cases = [
    { key: 'framer', root: framer, source: 'src', checks: [
        ['lease owner', ['src/v2/runtime/run-lease.ts', 'src/v2/runtime/fixture-worker.ts', 'src/v2/runtime/run-events.ts'], 0],
        ['packet acceptance', ['src/v2/runtime/packet-seal.ts', 'src/v2/runtime/proposal-dag.ts', 'src/v2/explain/index.ts'], 1],
    ], indirect: [
        ['cancellation intent', 'src/v2/runtime/fixture-worker.ts', ['src/v2/runtime/run-events.ts', 'src/v2/runtime/run-lease.ts']],
        ['approval source revision', 'src/v2/runtime/plan-session.ts',
            ['src/v2/runtime/plan-approval.ts', 'src/v2/runtime/packet-seal.ts', 'src/v2/runtime/proposal-dag.ts']],
    ] },
    { key: 'chatledger', root: path.resolve(ledger), source: 'services/api/src', checks: [
        ['owner scope', ['services/api/src/control-router.ts', 'services/api/src/task-repository-links.ts', 'services/api/src/task-run-evidence.ts'], 0],
        ['checkpoint revision', ['services/api/src/graph-checkpoints.ts', 'services/api/src/project-graph.ts', 'services/api/src/linked-projection.ts'], 0],
    ], indirect: [
        ['recent run evidence', 'services/api/src/task-run-evidence-router.ts',
            ['services/api/src/task-run-evidence.ts', 'services/api/src/task-run-evidence-format.ts', 'services/api/src/db.ts']],
        ['stale repository references', 'services/api/src/linked-projection.ts',
            ['services/api/src/task-repository-links.ts', 'services/api/src/task-repository-link-format.ts', 'services/api/src/repository-observation-format.ts']],
    ] },
];

function cloneSource(from, to) {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const input = path.join(from, entry.name);
        const output = path.join(to, entry.name);
        if (entry.isDirectory()) cloneSource(input, output);
        else if (entry.isFile() && /\.(tsx?|jsx?)$/.test(entry.name)) fs.copyFileSync(input, output);
    }
}

function run(cwd, command) {
    const result = spawnSync(process.execPath, [cli, command], { cwd, encoding: 'utf8',
        env: { ...process.env, NODE_PATH: path.join(framer, 'node_modules') }, timeout: 60_000 });
    if (result.status !== 0) throw new Error('Isolated CLI ' + command + ' failed.');
}

function indirectCase(copy, project, [query, seed, expected]) {
    const started = performance.now();
    const lexical = new FTS5Retriever(copy).search(query, 100).map(item => item.path);
    const lexicalMs = performance.now() - started;
    const graph = repositoryGraph(copy, { root: 'file:' + seed, relation: 'imports', depth: 2, limit: 60, direction: 'outgoing' });
    const importFiles = graph.nodes.filter(node => node.kind === 'file' && node.source?.path)
        .map(node => node.source.path);
    const graphMs = performance.now() - started - lexicalMs;
    const limit = 768;
    function fit(ranked) {
        const files = [];
        let estimatedTokens = 0;
        for (const file of [...new Set(ranked)]) {
            if (file === seed || file.split('/').some(part => part === '..' || !part) || path.isAbsolute(file)) continue;
            const lines = fs.readFileSync(path.join(copy, file), 'utf8').split(/\r?\n/, 26).slice(0, 25);
            const cost = Math.ceil((file.length + lines.join('\n').length) / 4);
            if (estimatedTokens + cost > limit) continue;
            files.push(file);
            estimatedTokens += cost;
        }
        const hits = files.filter(file => expected.includes(file)).length;
        return { files, hits, estimatedTokens, precision: files.length ? hits / files.length : 0, recall: hits / expected.length };
    }
    return {project, query, seed, expected, estimatedTokenLimit: limit, partialGraph: graph.partial,
        lexical: fit(lexical), importsThenLexical: fit([...importFiles, ...lexical]), timingsMs: { lexical: lexicalMs, observedImports: graphMs }};
}

try {
    const results = [];
    for (const project of cases) {
        const copy = path.join(workspace, project.key);
        cloneSource(path.join(project.root, project.source), path.join(copy, project.source));
        run(copy, 'init');
        run(copy, 'index');
        if (heldOut) {
            results.push(...project.indirect.map(entry => indirectCase(copy, project.key, entry)));
            continue;
        }
        for (const [query, expected, linkIndex] of project.checks) {
            const link = expected[linkIndex];
            const bytes = fs.readFileSync(path.join(copy, link));
            const scope = { projectId: randomUUID(), repositoryId: randomUUID(), taskId: randomUUID(), selectionId: digest(query) };
            const source = { path: link, contentHash: digest(bytes) };
            const sourceRevision = digest(project.key + ':' + source.contentHash);
            const response = { ...scope, schemaVersion: 1, partial: false, sourceRevision, links: [{
                id: randomUUID(), nodeId: 'file:' + link, relation: 'affects', status: 'current',
                evidence: { kind: 'explicit' }, pinned: { selectionId: scope.selectionId, sourceRevision, source },
                comparison: { source },
            }] };
            const report = compareTaskLinks(copy, query, scope, response, 5, expected);
            if (!report.evaluation) throw new Error('A benchmark index is unavailable.');
            const unlinked = new Set(expected.filter(file => file !== link));
            const unlinkedHits = candidate => candidate.filter(item => unlinked.has(item.path)).length;
            results.push({ project: project.key, query, knownLink: link, expected,
                scores: report.evaluation, unlinkedHits: {
                    lexical: unlinkedHits(report.lexical.candidates), expanded: unlinkedHits(report.expanded.candidates),
                }, timingsMs: report.timingsMs });
        }
    }
    const workload = heldOut ? 'Held-out hand-labeled indirect import queries on two local source copies' :
        'Hand-labeled queries on two local source copies with one seeded link per case';
    console.log(JSON.stringify({ workload, providerCalls: 0, ...(heldOut ? { estimated: true } : { k: 5 }), results }, null, 2));
} finally {
    if (path.dirname(fs.realpathSync(workspace)) === temp && path.basename(workspace).startsWith('framer-context-benchmark-')) {
        fs.rmSync(workspace, { recursive: true });
    }
}
