const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { ExplainEngine } = require(path.join(build, 'v2/explain'));

function fixture(t, files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'framer-explain-ranking-'));
    t.after(() => fs.rmSync(root, { recursive: true }));
    for (const [file, contents] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), contents);
    }
    return new ExplainEngine(root);
}

test('explicit path focuses named members while retaining observed neighbors', t => {
    const target = 'src/inference/ollama.ts';
    const engine = fixture(t, {
        [target]: [
            "import { Settings } from './settings';",
            'export class OllamaProvider {',
            '    discover() { return new Settings(); }',
            '    generate() { return this.discover(); }',
            ...Array(20).fill(''),
            '    unrelated() { return 9; }',
            '}',
        ].join('\n'),
        'src/inference/settings.ts': 'export class Settings {}',
        'src/inference/ollama.js': 'export class OllamaProvider { discover() {}; generate() {} }',
        'src/runtime/other.ts': 'export class OtherProvider { discover() {}; generate() {} }',
        'src/cli/index.ts': 'export const unrelated = "discover generate provider";',
        'src/cli/commands/infer.ts': [
            "import { OllamaProvider } from '../../inference/ollama';",
            'export function run() { return new OllamaProvider().generate(); }',
        ].join('\n'),
        'tests/ollama.test.ts': [
            "import { OllamaProvider } from '../src/inference/ollama';",
            'export const assertion = new OllamaProvider().discover();',
        ].join('\n'),
        '.gitignore': 'private.ts\n',
        'private.ts': 'export class OllamaProvider { generate() {} }',
    });
    const result = engine.explain('Review `src\\inference\\ollama.ts`: OllamaProvider discover and generate');
    assert.equal(result.rankedFiles[0].filePath, target);
    assert.deepEqual(result.likelyModificationTargets, [target]);
    assert.deepEqual(result.rankedFiles[0].relevantSymbols.map(symbol => symbol.name), ['discover', 'generate']);
    assert.ok(result.rankedFiles[0].relevantRanges.every(range => range.endLine < 20));
    assert.ok(result.dependencies.some(edge => edge.resolvedFile === 'src/inference/settings.ts'));
    assert.ok(result.reverseDependencies.some(edge => edge.fromFile === 'src/cli/commands/infer.ts'));
    assert.ok(result.tests.some(item => item.testFile === 'tests/ollama.test.ts' && item.relationship === 'direct_import'));
    for (const file of ['src/inference/ollama.js', 'src/runtime/other.ts', 'src/cli/index.ts', 'private.ts']) {
        assert.ok(!result.rankedFiles.some(candidate => candidate.filePath === file), file);
    }
    const explicitTest = engine.explain('Inspect tests/ollama.test.ts');
    assert.ok(explicitTest.implementationPacket.targetSurface.relevantContext.some(item => item.filePath === 'tests/ollama.test.ts'));
});

test('qualified symbol preserves independent ambiguous definitions and avoids generic methods', t => {
    const engine = fixture(t, {
        'src/a.ts': 'export class Provider { generate() { return 1; } discover() {} }',
        'src/b.ts': 'export class Provider { generate() { return 2; } }',
        'src/c.ts': 'export class OtherProvider { generate() { return 3; } }',
    });
    const result = engine.explain('Compare Provider.generate across implementations');
    assert.deepEqual(result.likelyModificationTargets, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(result.rankedFiles.flatMap(file => file.relevantSymbols.map(symbol => symbol.name)), ['generate', 'generate']);
});

test('an explain request verb leaves the subject as the retrieval concept',t=>{
    const engine=fixture(t,{
        'src/explain/index.ts':'export function explain() {}',
        'src/inference/quota.ts':'export function reserveQuota() {}',
        'src/inference/routing.ts':'export function chooseRouting() {}',
    });
    const result=engine.explain('Explain how routing and quota work in Framer');
    assert.ok(!result.interpretation.extractedTerms.includes('explain'));
    assert.ok(result.rankedFiles.slice(0,2).some(file=>file.filePath==='src/inference/quota.ts'));
});

test('weaker broad matches on a shared concept stay out of the modification surface', t => {
    const engine = fixture(t, {
        'src/core/context/engine.ts': [
            'export interface ContextPackage {}',
            'export class ContextEngine { generateContext() {} }',
        ].join('\n'),
        'src/explain/model-context.ts': [
            'export type ContextOptions = {};',
            'export function buildModelContext() {}',
        ].join('\n'),
        'src/core/state/chatledger-live.ts': [
            'export function readContext() {}',
            'export function fetchTaskContext() {}',
            'export function parseContextEvidence() {}',
            'export function parseContextActivity() {}',
            'export function fetchProjectContext() {}',
        ].join('\n'),
        'src/inference/quota.ts': 'export function reserveQuota() {}',
    });
    const result = engine.explain('change how context is generated and track quota');
    assert.deepEqual(result.likelyModificationTargets, ['src/core/context/engine.ts', 'src/inference/quota.ts']);
    assert.ok(result.rankedFiles.find(file => file.filePath === 'src/explain/model-context.ts').roles.includes('RELEVANT_CONTEXT'));
    assert.ok(engine.explain('change buildModelContext').likelyModificationTargets.includes('src/explain/model-context.ts'));
});
