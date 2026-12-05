// tests/v2_phase5.ts
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getVerificationFixture } from './verification-fixture';
const REPO_ROOT = getVerificationFixture();
const BUILD = path.join(REPO_ROOT, 'dist');
const CLI_PATH = path.join(BUILD, 'cli/index.js');
const { runInit }: typeof import('../src/cli/commands/init') = require(path.join(BUILD, 'cli/commands/init.js'));
const { runIndex }: typeof import('../src/core/indexer/index') = require(path.join(BUILD, 'core/indexer/index.js'));
const { ExplainEngine }: typeof import('../src/v2/explain/index') = require(path.join(BUILD, 'v2/explain/index.js'));

function assert(condition: unknown, message: string): void {
    if (!condition) {
        throw new Error(`Assertion Failed: ${message}`);
    }
}

function snapshotSrcHashes(rootDir: string): Record<string, string> {
    const hashes: Record<string, string> = {};
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else {
                hashes[full] = crypto
                    .createHash('sha256')
                    .update(fs.readFileSync(full))
                    .digest('hex');
            }
        }
    };
    walk(path.join(rootDir, 'src'));
    return hashes;
}

function runV2Phase5Tests() {
    console.log('=== Framer V2 Phase 5: Authority-Separated ImplementationPacket Tests ===\n');

    runInit(REPO_ROOT);
    runIndex(REPO_ROOT);

    const beforeHashes = snapshotSrcHashes(REPO_ROOT);
    const engine = new ExplainEngine(REPO_ROOT);

    // 1. Zero-Hallucination Authority Check (TASK_ONLY vs ARCHITECT_SPECIFIED)
    const bareTask = 'change how context is generated';
    const bareResult = engine.explain(bareTask);
    const barePacket = bareResult.implementationPacket;

    assert(
        barePacket.authoritativeTask.rawTask === bareTask &&
            barePacket.authoritativeTask.specificationCompleteness === 'TASK_ONLY',
        'Bare prompt must be classified as TASK_ONLY'
    );
    assert(
        barePacket.authoritativeTask.unspecifiedDimensions.includes('desiredBehavior') &&
            barePacket.authoritativeTask.unspecifiedDimensions.includes('explicitRequirements') &&
            barePacket.authoritativeTask.unspecifiedDimensions.includes('explicitConstraints') &&
            barePacket.authoritativeTask.unspecifiedDimensions.includes('explicitNonGoals') &&
            barePacket.authoritativeTask.unspecifiedDimensions.includes(
                'authoritativeAcceptanceCriteria'
            ),
        'Bare prompt must explicitly enumerate all 5 unspecifiedDimensions'
    );
    assert(
        barePacket.authoritativeTask.desiredBehavior === undefined &&
            barePacket.authoritativeTask.explicitRequirements === undefined &&
            barePacket.authoritativeTask.explicitConstraints === undefined &&
            barePacket.authoritativeTask.explicitNonGoals === undefined &&
            barePacket.authoritativeTask.authoritativeAcceptanceCriteria.status === 'EMPTY_FOUND' &&
            barePacket.authoritativeTask.authoritativeAcceptanceCriteria.items.length === 0,
        'Framer must NEVER fabricate desiredBehavior, requirements, constraints, non-goals, or acceptance criteria for TASK_ONLY prompts'
    );

    const specResult = engine.explain(bareTask, {
        authoritativeSpec: {
            desiredBehavior: 'Prioritize symbol definitions before lexical chunks',
            explicitRequirements: ['Maintain 12000 default token ceiling'],
            authoritativeAcceptanceCriteria: ['Symbol definitions appear first in chunks array'],
        },
    });
    assert(
        specResult.implementationPacket.authoritativeTask.specificationCompleteness ===
            'ARCHITECT_SPECIFIED' &&
            specResult.implementationPacket.authoritativeTask.desiredBehavior ===
                'Prioritize symbol definitions before lexical chunks' &&
            specResult.implementationPacket.authoritativeTask.authoritativeAcceptanceCriteria
                .status === 'POPULATED' &&
            specResult.implementationPacket.authoritativeTask.authoritativeAcceptanceCriteria
                .items[0] === 'Symbol definitions appear first in chunks array',
        'Explicit architect specification must be preserved verbatim under authoritativeTask'
    );
    console.log(
        '[PASS] 1. Authority Separation & Zero-Hallucination Check: TASK_ONLY reports unspecifiedDimensions without fabricating requirements.'
    );

    // 2. Non-Prescriptive Navigation, Callable Enclosing Symbols & Structural Verification
    assert(
        barePacket.framerAnalysis.primaryModificationSurface.status === 'POPULATED' &&
            barePacket.framerAnalysis.primaryModificationSurface.items.length === 1 &&
            barePacket.framerAnalysis.primaryModificationSurface.items[0].filePath ===
                'src/core/context/engine.ts' &&
            barePacket.framerAnalysis.primaryModificationSurface.items[0].confidenceRank === 1,
        'Expected src/core/context/engine.ts as confidenceRank 1 in framerAnalysis.primaryModificationSurface'
    );
    assert(
        barePacket.framerAnalysis.recommendedInspectionOrder?.status === 'POPULATED' &&
            barePacket.framerAnalysis.recommendedInspectionOrder.items.length > 0 &&
            barePacket.authoritativeTask.authoritativeAcceptanceCriteria.items.length === 0 &&
            barePacket.architecturalInvariants.length === 0,
        'Inferred inspection recommendations must remain in framerAnalysis'
    );
    assert(
        barePacket.repositoryFacts.existingCapabilities.status === 'POPULATED' &&
            barePacket.repositoryFacts.existingCapabilities.items.some(
                (c) => c.name === 'ContextEngine'
            ) &&
            barePacket.repositoryFacts.existingCapabilities.items.some(
                (c) => c.name === 'Retriever'
            ),
        'Expected ContextEngine and Retriever in repositoryFacts.existingCapabilities'
    );
    assert(
        barePacket.repositoryFacts.dependencyContracts.status === 'POPULATED' &&
            barePacket.repositoryFacts.dependencyContracts.items.some(
                (d) =>
                    d.filePath === 'src/core/retrieval/interface.ts' &&
                    d.importedBy.includes('src/core/context/engine.ts')
            ),
        'Expected dependencyContracts to link src/core/retrieval/interface.ts -> importedBy src/core/context/engine.ts'
    );

    // Regression Check 2a: Function caller in src/cli/commands/context.ts must resolve to #runContext
    // and NEVER to local variable declarations #engine or #contextPackage
    const contextCmdCaller = barePacket.repositoryFacts.callerAndEntryTopology.items.find(
        (c) => c.filePath === 'src/cli/commands/context.ts'
    );
    assert(
        contextCmdCaller !== undefined &&
            contextCmdCaller.enclosingCallerSymbols.includes(
                'src/cli/commands/context.ts#runContext'
            ) &&
            !contextCmdCaller.enclosingCallerSymbols.some(
                (id) => id.endsWith('#engine') || id.endsWith('#contextPackage')
            ),
        `Expected src/cli/commands/context.ts enclosingCallerSymbols to include #runContext and exclude #engine/#contextPackage, got [${contextCmdCaller?.enclosingCallerSymbols.join(', ')}]`
    );

    // Regression Check 2b: Function caller in src/mcp/tools.ts and Method caller in src/v2/explain/index.ts
    const mcpToolsCaller = barePacket.repositoryFacts.callerAndEntryTopology.items.find(
        (c) => c.filePath === 'src/mcp/tools.ts'
    );
    assert(
        mcpToolsCaller !== undefined &&
            mcpToolsCaller.enclosingCallerSymbols.includes(
                'src/mcp/tools.ts#registerMcpTools'
            ) &&
            !mcpToolsCaller.enclosingCallerSymbols.some(
                (id) => id.endsWith('#engine') || id.endsWith('#ctx')
            ),
        `Expected src/mcp/tools.ts enclosingCallerSymbols to include #registerMcpTools and exclude local variables, got [${mcpToolsCaller?.enclosingCallerSymbols.join(', ')}]`
    );

    const explainCaller = barePacket.repositoryFacts.callerAndEntryTopology.items.find(
        (c) => c.filePath === 'src/v2/explain/index.ts'
    );
    if (explainCaller) {
        assert(
            explainCaller.enclosingCallerSymbols.includes(
                'src/v2/explain/index.ts#ExplainEngine.explain'
            ) &&
                !explainCaller.enclosingCallerSymbols.some(
                    (id) =>
                        id.endsWith('#ExplainEngine') ||
                        id.endsWith('#contextEngine') ||
                        id.endsWith('#internalContextPackage')
                ),
            `Expected method caller in src/v2/explain/index.ts to resolve to #ExplainEngine.explain and exclude class/variable symbols, got [${explainCaller.enclosingCallerSymbols.join(', ')}]`
        );
    }

    assert(
        barePacket.repositoryFacts.structuralVerification.relatedTests.status === 'POPULATED' &&
            barePacket.repositoryFacts.structuralVerification.verificationCommands.status ===
                'POPULATED' &&
            barePacket.repositoryFacts.structuralVerification.verificationCommands.items.includes(
                'npm run build'
            ) &&
            barePacket.repositoryFacts.structuralVerification.verificationCommands.items.includes(
                'npx tsx tests/phase3.ts'
            ),
        'Expected structuralVerification to include npm run build and npx tsx tests/phase3.ts'
    );
    console.log(
        '[PASS] 2. Non-Prescriptive Surface, Callable Enclosing Symbols (Function + Method, Zero Variable Leak) & Structural Verification verified.'
    );

    // 3. Authoritative Decisions (.framer/decisions.md) vs Observed Repository Facts Conflict Detection,
    //    Callable Method vs Variable Filtering, and Honest Resolution Semantics in Isolated Fixture Repo
    const tempRoot = fs.realpathSync(os.tmpdir());
    const FIXTURE_REPO = fs.mkdtempSync(path.join(tempRoot, 'framer-v2-phase5-'));
    try {
        fs.mkdirSync(path.join(FIXTURE_REPO, 'src', 'core', 'context'), { recursive: true });
        fs.mkdirSync(path.join(FIXTURE_REPO, 'src', 'core', 'indexer'), { recursive: true });
        runInit(FIXTURE_REPO);

        // Write an authoritative architectural decision in .framer/decisions.md
        fs.writeFileSync(
            path.join(FIXTURE_REPO, '.framer', 'decisions.md'),
            '# Decisions\n\n## Layer Separation\nContextEngine must not directly access SQLite or import indexer/db.\n',
            'utf-8'
        );

        // Write current repository code that intentionally VIOLATES the architectural decision
        fs.writeFileSync(
            path.join(FIXTURE_REPO, 'src', 'core', 'indexer', 'db.ts'),
            'export function getDb() { return null; }\n',
            'utf-8'
        );
        fs.writeFileSync(
            path.join(FIXTURE_REPO, 'src', 'core', 'context', 'engine.ts'),
            'import { getDb } from "../indexer/db";\nexport class ContextEngine {\n  generateContext() { return getDb(); }\n}\n',
            'utf-8'
        );

        runIndex(FIXTURE_REPO);

        const fixtureEngine = new ExplainEngine(FIXTURE_REPO);
        const conflictRes = fixtureEngine.explain('update ContextEngine generateContext');
        const conflictPacket = conflictRes.implementationPacket;

        // Verify .framer/decisions.md is preserved verbatim as authoritative
        assert(
            conflictPacket.persistentProjectState.relevantDecisions.status === 'POPULATED' &&
                conflictPacket.persistentProjectState.relevantDecisions.items[0].decisionText.includes(
                    'ContextEngine must not directly access SQLite'
                ),
            'Expected authoritative decision from .framer/decisions.md to be preserved exactly'
        );

        // Verify current repository fact (the violating import) is reported independently
        assert(
            conflictPacket.repositoryFacts.dependencyContracts.status === 'POPULATED' &&
                conflictPacket.repositoryFacts.dependencyContracts.items.some(
                    (d) => d.filePath === 'src/core/indexer/db.ts'
                ),
            'Expected observed violating dependency src/core/indexer/db.ts to be reported in repositoryFacts'
        );

        // Verify conflict is surfaced in framerAnalysis.architectureDiscrepancies
        assert(
            conflictPacket.framerAnalysis.architectureDiscrepancies.status === 'POPULATED' &&
                conflictPacket.framerAnalysis.architectureDiscrepancies.items.length === 1 &&
                conflictPacket.framerAnalysis.architectureDiscrepancies.items[0]
                    .authoritativeSource === '.framer/decisions.md' &&
                conflictPacket.framerAnalysis.architectureDiscrepancies.items[0].affectedFiles.includes(
                    'src/core/context/engine.ts'
                ),
            'Expected discrepancy between .framer/decisions.md and current implementation to be surfaced in architectureDiscrepancies'
        );
        assert(
            conflictPacket.authoritativeTask.specificationCompleteness === 'TASK_ONLY' &&
                conflictPacket.authoritativeTask.explicitConstraints === undefined,
            'Recorded project decisions must not be copied into authoritative task constraints'
        );

        // Verify EMPTY_FOUND when target exists but has zero callers and zero tests
        assert(
            conflictPacket.repositoryFacts.callerAndEntryTopology.status === 'EMPTY_FOUND' &&
                conflictPacket.repositoryFacts.structuralVerification.relatedTests.status ===
                    'EMPTY_FOUND',
            'Expected EMPTY_FOUND when target exists but has zero callers and zero tests'
        );

        // Add a caller file with a top-level variable, a class with a method, and a function
        // to verify enclosingCallerSymbols selects ONLY callable symbols ('method' and 'function')
        fs.writeFileSync(
            path.join(FIXTURE_REPO, 'src', 'caller.ts'),
            [
                'import { ContextEngine } from "./core/context/engine";',
                'export const moduleLevelEngine = new ContextEngine();',
                'export class CallerService {',
                '  executeRun() {',
                '    const engine = new ContextEngine();',
                '    const result = engine.generateContext();',
                '    return result;',
                '  }',
                '}',
            ].join('\n') + '\n',
            'utf-8'
        );
        runIndex(FIXTURE_REPO);

        const fixtureWithCallerEngine = new ExplainEngine(FIXTURE_REPO);
        const callerRes = fixtureWithCallerEngine.explain('update ContextEngine generateContext');
        const callerTopology =
            callerRes.implementationPacket.repositoryFacts.callerAndEntryTopology.items.find(
                (c) => c.filePath === 'src/caller.ts'
            );
        assert(
            callerTopology !== undefined &&
                callerTopology.enclosingCallerSymbols.length === 1 &&
                callerTopology.enclosingCallerSymbols[0] ===
                    'src/caller.ts#CallerService.executeRun',
            `Expected src/caller.ts enclosingCallerSymbols to be strictly ['src/caller.ts#CallerService.executeRun'] (excluding class #CallerService and variables #moduleLevelEngine, #engine, #result), got [${callerTopology?.enclosingCallerSymbols.join(', ')}]`
        );

        // Verify NOT_APPLICABLE when task targets an isolated greenfield concept with no existing match
        const unmatchedRes = fixtureWithCallerEngine.explain(
            'build isolated quantum telemetry widget'
        );
        const unmatchedPacket = unmatchedRes.implementationPacket;
        assert(
            unmatchedPacket.framerAnalysis.primaryModificationSurface.status === 'EMPTY_FOUND' &&
                unmatchedPacket.repositoryFacts.existingCapabilities.status === 'NOT_APPLICABLE' &&
                unmatchedPacket.repositoryFacts.dependencyContracts.status === 'NOT_APPLICABLE' &&
                unmatchedPacket.repositoryFacts.callerAndEntryTopology.status === 'NOT_APPLICABLE' &&
                unmatchedPacket.repositoryFacts.structuralVerification.relatedTests.status ===
                    'NOT_APPLICABLE',
            'Expected NOT_APPLICABLE on repositoryFacts when task targets a net-new unmatched component'
        );

        console.log(
            '[PASS] 3. Decision-vs-Fact Conflict Visibility, Method Caller Scope Precision & Honest FieldResolution verified.'
        );
    } finally {
        if (path.dirname(fs.realpathSync(FIXTURE_REPO)) === tempRoot) {
            fs.rmSync(FIXTURE_REPO, { recursive: true, force: true });
        }
    }

    // 4. End-to-End CLI & JSON Authority Namespaces Check
    const cliJson = execFileSync(process.execPath, [CLI_PATH, 'explain', bareTask, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
    });
    const parsed = JSON.parse(cliJson);
    assert(
        parsed.implementationPacket?.authoritativeTask &&
            parsed.implementationPacket?.persistentProjectState &&
            parsed.implementationPacket?.repositoryFacts &&
            parsed.implementationPacket?.framerAnalysis &&
            parsed.implementationPacket?.diagnosticTelemetry,
        'CLI --json output must expose all 5 authority namespaces in implementationPacket'
    );
    assert(
        JSON.stringify(parsed.implementationPacket.authoritativeTask) ===
            JSON.stringify(barePacket.authoritativeTask),
        'Bare CLI input and programmatic input must have the same authoritative task'
    );
    const architectCliJson = execFileSync(process.execPath, [
        CLI_PATH, 'explain', bareTask, '--json',
        '--desired-behavior', 'Prioritize symbol definitions',
        '--requirement', 'Preserve "quoted" text',
        '--requirement', 'Keep lexical fallback',
        '--constraint', 'Respect the token budget',
        '--non-goal', 'Change index storage',
        '--acceptance', 'Symbol definitions appear first',
        '--acceptance', 'Lexical results remain available',
    ], { cwd: REPO_ROOT, encoding: 'utf-8' });
    const architectPacket = JSON.parse(architectCliJson).implementationPacket;
    assert(
        JSON.stringify(architectPacket.authoritativeTask) === JSON.stringify({
            rawTask: bareTask,
            specificationCompleteness: 'ARCHITECT_SPECIFIED',
            unspecifiedDimensions: [],
            desiredBehavior: 'Prioritize symbol definitions',
            explicitRequirements: ['Preserve "quoted" text', 'Keep lexical fallback'],
            explicitConstraints: ['Respect the token budget'],
            explicitNonGoals: ['Change index storage'],
            authoritativeAcceptanceCriteria: {
                status: 'POPULATED',
                items: ['Symbol definitions appear first', 'Lexical results remain available'],
            },
        }),
        'Structured CLI input must preserve all supplied fields and repeated values verbatim'
    );
    for (const key of ['persistentProjectState', 'repositoryFacts', 'diagnosticTelemetry']) {
        assert(
            JSON.stringify(architectPacket[key]) === JSON.stringify(parsed.implementationPacket[key]),
            `Structured input without an architecture discrepancy must leave ${key} unchanged`
        );
    }
    const { architectureDiscrepancies: architectDiscrepancies, ...architectAnalysis } =
        architectPacket.framerAnalysis;
    const { architectureDiscrepancies: bareDiscrepancies, ...bareAnalysis } =
        parsed.implementationPacket.framerAnalysis;
    assert(
        bareDiscrepancies.status === 'NOT_APPLICABLE' &&
            architectDiscrepancies.status === 'EMPTY_FOUND' &&
            architectDiscrepancies.items.length === 0 &&
            JSON.stringify(architectAnalysis) === JSON.stringify(bareAnalysis),
        'An explicit, non-conflicting constraint must only change the discrepancy evaluation status'
    );
    console.log('[PASS] 4. End-to-End CLI: Verified all 5 namespaces and structured architect input.');

    // 5. Determinism & Source Immutability
    const repeatEngine = new ExplainEngine(REPO_ROOT);
    const repeatResult = repeatEngine.explain(bareTask);
    assert(
        JSON.stringify(barePacket) === JSON.stringify(repeatResult.implementationPacket),
        'Expected byte-identical ImplementationPacket across independent runs'
    );

    const afterHashes = snapshotSrcHashes(REPO_ROOT);
    assert(
        JSON.stringify(beforeHashes) === JSON.stringify(afterHashes),
        'Source files in src/ were mutated during V2 Phase 5 tests'
    );
    console.log('[PASS] 5. Determinism & Source Immutability verified.');

    console.log('\n=== Framer V2 Phase 5 Validation Complete ===');
}

runV2Phase5Tests();
