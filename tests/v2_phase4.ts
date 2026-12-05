// tests/v2_phase4.ts
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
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
                hashes[full] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
            }
        }
    };
    walk(path.join(rootDir, 'src'));
    return hashes;
}

function runV2Phase4Tests() {
    console.log('=== Framer V2 Phase 4: Canonical Implementation Packet Tests ===\n');

    runInit(REPO_ROOT);
    runIndex(REPO_ROOT);

    const beforeHashes = snapshotSrcHashes(REPO_ROOT);
    const engine = new ExplainEngine(REPO_ROOT);

    const task = 'change how context is generated';
    const result = engine.explain(task);
    const packet = result.implementationPacket;

    // 1. Single External Context Representation & Semantically Grounded Primary Target Role
    assert(
        packet.authoritativeTask.rawTask === task && packet.task === task,
        'Packet authoritativeTask.rawTask must match input task'
    );
    assert(
        !('contextPackage' in (result as unknown as Record<string, unknown>)),
        'ExplainResult must expose implementationPacket as the single external context representation without contextPackage'
    );
    const telemetryBudget = packet.diagnosticTelemetry?.budgetInfo ?? packet.budgetInfo;
    assert(
        telemetryBudget.totalTokens ===
            telemetryBudget.stateTokens + telemetryBudget.codeTokens &&
            telemetryBudget.totalTokens > 0,
        'ImplementationPacket diagnosticTelemetry.budgetInfo must be populated by internal ContextEngine budgeting'
    );
    assert(
        packet.framerAnalysis.primaryModificationSurface.items.length === 1 &&
            packet.framerAnalysis.primaryModificationSurface.items[0].filePath ===
                'src/core/context/engine.ts' &&
            packet.targetSurface.primaryTargets.length === 1 &&
            packet.targetSurface.primaryTargets[0].filePath === 'src/core/context/engine.ts',
        `Expected src/core/context/engine.ts as the sole primary modification target, got [${packet.framerAnalysis.primaryModificationSurface.items.map((t) => t.filePath).join(', ')}]`
    );
    assert(
        !packet.framerAnalysis.primaryModificationSurface.items.some(
            (t) => t.filePath === 'src/cli/commands/context.ts'
        ),
        'Expected wrapper src/cli/commands/context.ts NOT to be classified as a primary modification target'
    );
    console.log(
        '[PASS] 1. Single Canonical Representation & Primary Target Semantics: src/core/context/engine.ts is the sole primary modification surface.'
    );

    // 2. Fresh-Session Implementation Sufficiency & Authority Separation
    const engineTarget = packet.framerAnalysis.primaryModificationSurface.items[0];
    assert(
        engineTarget.candidateSymbols.some((s) => s.name === 'ContextEngine') &&
            engineTarget.candidateSymbols.some((s) => s.name === 'generateContext') &&
            engineTarget.candidateSymbols.some((s) => s.name === 'ContextPackage'),
        'Expected ContextEngine, generateContext, and ContextPackage in engine.ts candidateSymbols'
    );
    const engineText = fs.readFileSync(path.join(REPO_ROOT, engineTarget.filePath), 'utf8');
    const engineSource = ts.createSourceFile(engineTarget.filePath, engineText, ts.ScriptTarget.Latest, true);
    const engineClass = engineSource.statements.find(
        statement => ts.isClassDeclaration(statement) && statement.name?.text === 'ContextEngine'
    );
    if (!engineClass) throw new Error('ContextEngine class is missing from the verification fixture');
    const classStart = engineSource.getLineAndCharacterOfPosition(engineClass.getStart(engineSource)).line + 1;
    const classEnd = engineSource.getLineAndCharacterOfPosition(engineClass.getEnd()).line + 1;
    const excerpt = engineTarget.orientationExcerpts.find(range => range.startLine <= classStart && range.endLine >= classEnd);
    assert(
        excerpt !== undefined &&
            excerpt.content === engineText.split('\n').slice(excerpt.startLine - 1, excerpt.endLine).join('\n') &&
            excerpt.content.includes('generateContext(task: string, request: Readonly<ContextRequest>') &&
            excerpt.content.includes('this.retriever.search(task, 1000)') &&
            excerpt.content.includes('getProjectState(this.repoRoot, readMetadata)'),
        `Expected engine.ts orientationExcerpts to contain the full, exact ContextEngine class (${classStart}-${classEnd}) and its context generation calls`
    );

    const retrieverDep = packet.repositoryFacts.dependencyContracts.items.find(
        (d) => d.filePath === 'src/core/retrieval/interface.ts'
    );
    assert(
        retrieverDep !== undefined &&
            retrieverDep.providedSymbols.some((s) => s.name === 'Retriever') &&
            retrieverDep.providedSymbols.some((s) => s.name === 'SearchResult') &&
            retrieverDep.contractExcerpts.some(
                (r) =>
                    r.content.includes('export interface Retriever') &&
                    r.content.includes('search(query: string, limit?: number): SearchResult[]')
            ),
        'Expected src/core/retrieval/interface.ts dependency with Retriever & SearchResult contracts'
    );

    const configDep = packet.repositoryFacts.dependencyContracts.items.find(
        (d) => d.filePath === 'src/core/config/index.ts'
    );
    assert(
        configDep !== undefined &&
            configDep.providedSymbols.some((s) => s.name === 'getConfig') &&
            configDep.contractExcerpts.some(
                (r) => r.content.includes('export function getConfig') && r.content.includes('tokenBudget')
            ),
        'Expected src/core/config/index.ts dependency with getConfig implementation'
    );

    const stateDep = packet.repositoryFacts.dependencyContracts.items.find(
        (d) => d.filePath === 'src/core/state/index.ts'
    );
    assert(
        stateDep !== undefined &&
            stateDep.providedSymbols.some((s) => s.name === 'getProjectState') &&
            stateDep.contractExcerpts.some((r) => r.content.includes('export function getProjectState')),
        'Expected src/core/state/index.ts dependency with getProjectState implementation'
    );

    const contextCliCaller = packet.repositoryFacts.callerAndEntryTopology.items.find(
        (c) => c.filePath === 'src/cli/commands/context.ts'
    );
    assert(
        contextCliCaller !== undefined &&
            contextCliCaller.callSiteExcerpts.some(
                (s) =>
                    s.content.includes('new ContextEngine') &&
                    s.content.includes('engine.generateContext(task, request, linkedState,')
            ),
        'Expected caller src/cli/commands/context.ts to include actual ContextEngine.generateContext invocation site'
    );

    const mcpToolsCaller = packet.repositoryFacts.callerAndEntryTopology.items.find(
        (c) => c.filePath === 'src/mcp/tools.ts'
    );
    assert(
        mcpToolsCaller !== undefined &&
            mcpToolsCaller.callSiteExcerpts.some(
                (s) =>
                    s.content.includes('new ContextEngine') &&
                    s.content.includes('engine.generateContext')
            ),
        'Expected caller src/mcp/tools.ts to include actual ContextEngine.generateContext invocation site'
    );

    const phase3Test = packet.repositoryFacts.structuralVerification.relatedTests.items.find(
        (t) => t.testFile === 'tests/phase3.ts'
    );
    const phase5Test = packet.repositoryFacts.structuralVerification.relatedTests.items.find(
        (t) => t.testFile === 'tests/phase5.ts'
    );
    assert(
        phase3Test !== undefined &&
            phase3Test.assertionExcerpts.some(
                (r) =>
                    r.content.includes("engine.generateContext('authentication')") &&
                    r.content.includes('context.budgetInfo.totalTokens')
            ),
        'Expected tests/phase3.ts to include actual generateContext & budgetInfo behavioral assertions'
    );
    assert(
        phase5Test !== undefined &&
            phase5Test.assertionExcerpts.some(
                (r) =>
                    r.content.includes('engine.generateContext("workflow")') &&
                    r.content.includes('ctx.budgetInfo.totalTokens')
            ),
        'Expected tests/phase5.ts to include actual generateContext & budgetInfo behavioral assertions'
    );

    // Authority model check: No hardcoded architectural invariants are invented;
    // persistentProjectState reflects .framer/* state and deprecated architecturalInvariants is empty
    assert(
        packet.persistentProjectState.availableStateFiles.items.includes('.framer/project.md') &&
            packet.persistentProjectState.availableStateFiles.items.includes('.framer/decisions.md') &&
            packet.architecturalInvariants.length === 0,
        `Expected zero hardcoded architecturalInvariants and valid persistentProjectState pointers, got architecturalInvariants=${JSON.stringify(packet.architecturalInvariants)}`
    );
    console.log(
        '[PASS] 2. Fresh-Session Sufficiency & Authority Model: Verified primary implementation body, dependency contracts, caller invocation sites, test assertions, persistent project state pointers, and zero hardcoded invariants.'
    );

    // 3. Level 1 File-Level Deduplication
    const sectionFiles: string[] = [
        ...packet.framerAnalysis.primaryModificationSurface.items.map((x) => x.filePath),
        ...(packet.framerAnalysis.structuralPeers?.items.map((x) => x.filePath) ?? []),
        ...packet.repositoryFacts.dependencyContracts.items.map((x) => x.filePath),
        ...packet.repositoryFacts.callerAndEntryTopology.items.map((x) => x.filePath),
        ...packet.repositoryFacts.structuralVerification.relatedTests.items.map((x) => x.testFile),
    ];
    const uniqueSectionFiles = new Set(sectionFiles);
    assert(
        sectionFiles.length === uniqueSectionFiles.size,
        `Level 1 File Deduplication failed: duplicate file across packet sections in [${sectionFiles.join(', ')}]`
    );
    console.log(
        `[PASS] 3. Level 1 File Deduplication: All ${sectionFiles.length} packet files appear in strictly one section.`
    );

    // 4. Level 2 Symbol-Level Deduplication
    const allSymbolIds: string[] = [
        ...packet.framerAnalysis.primaryModificationSurface.items.flatMap((t) =>
            t.candidateSymbols.map((s) => s.id)
        ),
        ...(packet.framerAnalysis.structuralPeers?.items.flatMap((c) =>
            c.relevantSymbols.map((s) => s.id)
        ) ?? []),
        ...packet.repositoryFacts.dependencyContracts.items.flatMap((d) =>
            d.providedSymbols.map((s) => s.id)
        ),
    ];
    assert(
        allSymbolIds.length === new Set(allSymbolIds).size,
        `Level 2 Symbol Deduplication failed: duplicate symbol IDs in [${allSymbolIds.join(', ')}]`
    );
    console.log(
        `[PASS] 4. Level 2 Symbol Deduplication: All ${allSymbolIds.length} surfaced symbols have unique canonical IDs.`
    );

    // 5. Level 3 & Level 4 Range and Relationship Deduplication
    const explainCaller = packet.repositoryFacts.callerAndEntryTopology.items.find(
        (c) => c.filePath === 'src/v2/explain/index.ts'
    );
    if (explainCaller) {
        assert(
            explainCaller.callSiteExcerpts.length === 1 &&
                explainCaller.callSiteExcerpts[0].startLine > 100 &&
                explainCaller.callSiteExcerpts[0].content.includes('contextEngine.generateContext'),
            `Expected src/v2/explain/index.ts caller range to contain only the body invocation site, got lines ${explainCaller.callSiteExcerpts.map((r) => `${r.startLine}-${r.endLine}`).join(', ')}`
        );
    }
    const mcpRanked = result.rankedFiles.find((f) => f.filePath === 'src/mcp/tools.ts');
    const mcpReferences = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp/tools.ts'), 'utf8')
        .split(/\r?\n/)
        .flatMap((line, index) => /\bContextEngine\b/.test(line) ? [index + 1] : []);
    assert(
        mcpReferences.length === 2 &&
            mcpRanked !== undefined &&
            mcpRanked.evidence.some(
                (e) => e.signal === 'reference_match' &&
                    e.description === `References symbol 'ContextEngine' (lines ${mcpReferences.join(', ')})`
            ),
        'Expected Level 4 relationship evidence on src/mcp/tools.ts to aggregate both ContextEngine references'
    );
    console.log(
        '[PASS] 5. Level 3 & 4 Range/Relationship Deduplication: Multi-line references aggregated; zero import-only or type-header caller chunks.'
    );

    // 6. Relevance & Exclusion of Unrelated Peripheral Files
    assert(
        !uniqueSectionFiles.has('src/cli/commands/explain.ts') &&
            !uniqueSectionFiles.has('src/cli/commands/mcp.ts') &&
            !uniqueSectionFiles.has('src/cli/commands/search.ts') &&
            !uniqueSectionFiles.has('src/v2/intelligence/index.ts') &&
            !uniqueSectionFiles.has('src/core/retrieval/fts5.ts'),
        `Expected unrelated CLI commands, V2 internals, and non-dependencies to be excluded from packet, got [${sectionFiles.join(', ')}]`
    );
    console.log(
        '[PASS] 6. Relevance Boundary: Unrelated CLI commands, V2 intelligence internals, and non-target dependencies excluded.'
    );

    // 7. Token Efficiency (Budget is a ceiling, not a target to fill)
    assert(
        telemetryBudget.totalTokens > 0 &&
            telemetryBudget.totalTokens ===
                telemetryBudget.stateTokens + telemetryBudget.codeTokens &&
            telemetryBudget.totalTokens < telemetryBudget.budgetTokens,
        `Expected packet to stay within budget without greedily filling the ceiling (${telemetryBudget.totalTokens}/${telemetryBudget.budgetTokens})`
    );
    console.log(
        `[PASS] 7. Token Efficiency: Packet used ${telemetryBudget.totalTokens}/${telemetryBudget.budgetTokens} tokens (budget treated as ceiling, not target).`
    );

    // 8. Determinism
    const engineRepeat = new ExplainEngine(REPO_ROOT);
    const resultRepeat = engineRepeat.explain(task);
    assert(
        JSON.stringify(result.implementationPacket) ===
            JSON.stringify(resultRepeat.implementationPacket),
        'ImplementationPacket is not deterministic across independent runs'
    );
    console.log(
        '[PASS] 8. Determinism: Independent runs produced byte-identical ImplementationPackets.'
    );

    // 9. End-to-End CLI Contract (Canonical Authority Namespaces)
    const cliHuman = execFileSync(process.execPath, [CLI_PATH, 'explain', task], {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
    });
    assert(cliHuman.includes('## IMPLEMENTATION PACKET'), 'Missing ## IMPLEMENTATION PACKET');
    assert(cliHuman.includes('### AUTHORITATIVE TASK'), 'Missing ### AUTHORITATIVE TASK');
    assert(cliHuman.includes('### PERSISTENT PROJECT STATE'), 'Missing ### PERSISTENT PROJECT STATE');
    assert(
        cliHuman.includes('### FRAMER ANALYSIS: PRIMARY MODIFICATION SURFACE'),
        'Missing ### FRAMER ANALYSIS: PRIMARY MODIFICATION SURFACE'
    );
    assert(
        cliHuman.includes('### REPOSITORY FACTS: DEPENDENCY CONTRACTS'),
        'Missing ### REPOSITORY FACTS: DEPENDENCY CONTRACTS'
    );
    assert(
        cliHuman.includes('### REPOSITORY FACTS: CALLERS & ENTRY TOPOLOGY'),
        'Missing ### REPOSITORY FACTS: CALLERS & ENTRY TOPOLOGY'
    );
    assert(
        cliHuman.includes('### REPOSITORY FACTS: STRUCTURAL VERIFICATION'),
        'Missing ### REPOSITORY FACTS: STRUCTURAL VERIFICATION'
    );
    assert(
        !/^## RELEVANT CODE$/m.test(cliHuman),
        'CLI output must not print duplicate ## RELEVANT CODE section outside ImplementationPacket'
    );

    const cliJson = execFileSync(process.execPath, [CLI_PATH, 'explain', task, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
    });
    const parsed = JSON.parse(cliJson);
    assert(
        parsed.implementationPacket &&
            parsed.contextPackage === undefined &&
            parsed.implementationPacket.framerAnalysis.primaryModificationSurface.items.length === 1 &&
            parsed.implementationPacket.framerAnalysis.primaryModificationSurface.items[0]
                .filePath === 'src/core/context/engine.ts',
        'CLI --json output must expose canonical implementationPacket without duplicate contextPackage'
    );
    console.log(
        '[PASS] 9. CLI Contract: `framer explain` renders the 5 canonical authority namespaces and `--json` exposes single canonical implementationPacket.'
    );

    // 10. Source Immutability
    const afterHashes = snapshotSrcHashes(REPO_ROOT);
    assert(
        JSON.stringify(beforeHashes) === JSON.stringify(afterHashes),
        'Source files in src/ were modified during Phase 4 analysis'
    );
    console.log('[PASS] 10. Source Immutability: Zero source files modified during analysis.');

    console.log('\n=== Framer V2 Phase 4 Validation Complete ===');
}

runV2Phase4Tests();
