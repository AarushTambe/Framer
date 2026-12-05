// src/v2/explain/index.ts
import fs from 'fs';
import path from 'path';
import { ContextEngine, ContextPackage } from '../../core/context/engine';
import { validateSafePath } from '../../core/repository/paths';
import { FTS5Retriever } from '../../core/retrieval/fts5';
import { Retriever, SearchResult } from '../../core/retrieval/interface';
import {
    inspectPersistentProjectState,
    ProjectDecisionRecord,
} from '../../core/state/index';
import { ChatLedgerSnapshot, parseChatLedgerSnapshot } from '../../core/state/chatledger';
import { RepositoryIntelligenceService } from '../intelligence/index';
import {
    EntryPointRecord,
    ImportEdge,
    RelatedTestRecord,
    SymbolKind,
    SymbolRecord,
    toPosixPath,
} from '../providers/interface';

export type SurfaceRole =
    | 'ARCHITECTURAL_ENTRY_POINT'
    | 'LIKELY_MODIFICATION_TARGET'
    | 'RELEVANT_CONTEXT'
    | 'DEPENDENCY'
    | 'REVERSE_DEPENDENCY'
    | 'TEST_TARGET';

export type EvidenceSignal =
    | 'lexical_match'
    | 'path_match'
    | 'symbol_match'
    | 'reference_match'
    | 'dependency'
    | 'reverse_dependency'
    | 'architectural_entry'
    | 'related_test'
    | 'structural_peer';

export interface EvidenceRecord {
    signal: EvidenceSignal;
    description: string;
    weight: number;
}

export interface LineRange {
    startLine: number;
    endLine: number;
    reason: string;
}

export interface LineRangeSnippet extends LineRange {
    content: string;
}

export interface FileSurfaceEntry {
    filePath: string;
    roles: SurfaceRole[];
    score: number;
    evidence: EvidenceRecord[];
    relevantSymbols: SymbolRecord[];
    relevantRanges: LineRange[];
    dependencies: string[];
    reverseDependencies: string[];
    relatedTests: string[];
}

export interface TaskInterpretation {
    rawTask: string;
    extractedTerms: string[];
    matchedPaths: string[];
    matchedSymbols: string[];
    detectedAreas: string[];
}

export type ResolutionStatus =
    | 'POPULATED'
    | 'EMPTY_FOUND'
    | 'NOT_APPLICABLE'
    | 'UNDETERMINED';

export interface FieldResolution<T> {
    status: ResolutionStatus;
    items: T[];
    note?: string;
}

export type UnspecifiedDimension =
    | 'desiredBehavior'
    | 'explicitRequirements'
    | 'explicitConstraints'
    | 'explicitNonGoals'
    | 'authoritativeAcceptanceCriteria';

export interface AuthoritativeTaskInput {
    desiredBehavior?: string;
    explicitRequirements?: string[];
    explicitConstraints?: string[];
    explicitNonGoals?: string[];
    authoritativeAcceptanceCriteria?: string[];
}

export interface ExistingCapabilityFact {
    symbolId: string;
    name: string;
    kind: SymbolKind;
    filePath: string;
    startLine: number;
    endLine: number;
    exported: boolean;
}

export interface DependencyContractFact {
    filePath: string;
    importedBy: string[];
    importedSymbols: string[];
    providedSymbols: SymbolRecord[];
    contractExcerpts: LineRangeSnippet[];
}

export interface CallerTopologyFact {
    filePath: string;
    isArchitecturalEntryPoint: boolean;
    entryPointKind?: EntryPointRecord['kind'];
    importedTargetFiles: string[];
    importedSymbols: string[];
    enclosingCallerSymbols: string[];
    callSiteExcerpts: LineRangeSnippet[];
}

export interface RelatedTestFact {
    testFile: string;
    relationship: 'direct_import' | 'transitive_import' | 'naming_convention';
    importedTargetFiles: string[];
    assertionExcerpts: LineRangeSnippet[];
}

export interface PrimaryModificationSurfaceEntry {
    filePath: string;
    confidenceRank: number;
    evidence: EvidenceRecord[];
    candidateSymbols: SymbolRecord[];
    orientationExcerpts: LineRangeSnippet[];
}

export interface ArchitectureDiscrepancyRecord {
    authoritativeRule: string;
    authoritativeSource: '.framer/decisions.md' | 'authoritativeTask';
    observedFact: string;
    affectedFiles: string[];
}

export interface StructuralPeerEntry {
    filePath: string;
    rationale: string;
    relevantSymbols: SymbolRecord[];
    patternExcerpts: LineRangeSnippet[];
}

export interface InspectionLocationPointer {
    filePath: string;
    startLine: number;
    endLine: number;
    symbolId?: string;
    reason: string;
}

export interface ImplementationPacket {
    // ------------------------------------------------------------------------
    // A. AUTHORITATIVE_TASK (User/Architect requirements only)
    // ------------------------------------------------------------------------
    authoritativeTask: {
        rawTask: string;
        specificationCompleteness: 'TASK_ONLY' | 'ARCHITECT_SPECIFIED';
        unspecifiedDimensions: UnspecifiedDimension[];
        desiredBehavior?: string;
        explicitRequirements?: string[];
        explicitConstraints?: string[];
        explicitNonGoals?: string[];
        authoritativeAcceptanceCriteria: FieldResolution<string>;
    };

    // ------------------------------------------------------------------------
    // B. PERSISTENT_PROJECT_STATE (Authoritative project decisions/state)
    // ------------------------------------------------------------------------
    persistentProjectState: {
        availableStateFiles: FieldResolution<string>;
        relevantDecisions: FieldResolution<ProjectDecisionRecord>;
        relevantConstraints?: FieldResolution<string>;
        relevantTaskState?: FieldResolution<string>;
        chatLedger?: ChatLedgerSnapshot;
    };

    // ------------------------------------------------------------------------
    // C. REPOSITORY_FACTS (Observed current codebase state)
    // ------------------------------------------------------------------------
    repositoryFacts: {
        existingCapabilities: FieldResolution<ExistingCapabilityFact>;
        dependencyContracts: FieldResolution<DependencyContractFact>;
        callerAndEntryTopology: FieldResolution<CallerTopologyFact>;
        structuralVerification: {
            relatedTests: FieldResolution<RelatedTestFact>;
            verificationCommands: FieldResolution<string>;
        };
    };

    // ------------------------------------------------------------------------
    // D. FRAMER_ANALYSIS (Non-authoritative guidance & conflict visibility)
    // ------------------------------------------------------------------------
    framerAnalysis: {
        primaryModificationSurface: FieldResolution<PrimaryModificationSurfaceEntry>;
        architectureDiscrepancies: FieldResolution<ArchitectureDiscrepancyRecord>;
        taskClassification?: {
            inferredCategory:
                | 'BEHAVIOR_MODIFICATION'
                | 'NEW_CAPABILITY_OR_COMMAND'
                | 'CONTRACT_OR_INTERFACE_UPDATE'
                | 'GENERAL_INVESTIGATION';
            extractedTerms: string[];
            matchedRepositoryAreas: string[];
        };
        structuralPeers?: FieldResolution<StructuralPeerEntry>;
        recommendedInspectionOrder?: FieldResolution<InspectionLocationPointer>;
    };

    // ------------------------------------------------------------------------
    // E. DIAGNOSTIC_TELEMETRY (Optional Framer internals)
    // ------------------------------------------------------------------------
    diagnosticTelemetry?: {
        budgetInfo?: ContextPackage['budgetInfo'];
        rankedFiles?: FileSurfaceEntry[];
        rawInterpretation?: TaskInterpretation;
    };

    // ------------------------------------------------------------------------
    // Deprecated Backward-Compatible V2 Phase 3/4 Projections (Non-Canonical)
    // ------------------------------------------------------------------------
    /** @deprecated Use authoritativeTask.rawTask */
    task: string;
    /** @deprecated Use persistentProjectState */
    projectState: string;
    /** @deprecated Use framerAnalysis and repositoryFacts */
    targetSurface: {
        primaryTargets: {
            filePath: string;
            role: 'LIKELY_MODIFICATION_TARGET';
            symbolsToModifyOrExtend: SymbolRecord[];
            codeRanges: LineRangeSnippet[];
        }[];
        relevantContext?: {
            filePath: string;
            role: 'RELEVANT_CONTEXT';
            relevantSymbols: SymbolRecord[];
            codeRanges: LineRangeSnippet[];
        }[];
        dependencies: {
            filePath: string;
            role: 'DEPENDENCY';
            providedSymbols: SymbolRecord[];
            codeRanges: LineRangeSnippet[];
        }[];
        callersAndEntryPoints: {
            filePath: string;
            role: 'REVERSE_DEPENDENCY' | 'ARCHITECTURAL_ENTRY_POINT';
            invocationSites: LineRangeSnippet[];
        }[];
        testTargets: {
            filePath: string;
            role: 'TEST_TARGET';
            relationship: 'direct_import' | 'transitive_import' | 'naming_convention';
            assertionRanges: LineRangeSnippet[];
        }[];
    };
    /**
     * @deprecated Always empty (`[]`). Authoritative architectural rules live in
     * `persistentProjectState.relevantDecisions` (.framer/decisions.md); observed code
     * facts live in `repositoryFacts`; conflicts live in `framerAnalysis.architectureDiscrepancies`.
     */
    architecturalInvariants: string[];
    /** @deprecated Use diagnosticTelemetry.budgetInfo */
    budgetInfo: ContextPackage['budgetInfo'];
}

export interface ExplainResult {
    task: string;
    interpretation: TaskInterpretation;
    repositoryAreas: string[];
    entryPoints: EntryPointRecord[];
    rankedFiles: FileSurfaceEntry[];
    likelyModificationTargets: string[];
    dependencies: ImportEdge[];
    reverseDependencies: ImportEdge[];
    tests: RelatedTestRecord[];
    implementationPacket: ImplementationPacket;
}

const STOP_WORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'he',
    'in', 'is', 'it', 'its', 'of', 'on', 'that', 'the', 'to', 'was', 'were',
    'will', 'with', 'add', 'create', 'implement', 'make', 'new', 'update',
    'modify', 'change', 'support', 'feature', 'request', 'task', 'should',
    'can', 'into', 'when', 'where', 'which', 'what', 'how', 'all', 'need',
    'needed', 'called', 'using', 'used', 'use', 'file', 'files', 'code',
    'section', 'sections', 'relevant', 'analyzes', 'identifies', 'identify',
    'analyze', 'explain', 'describe', 'overview', 'work', 'works',
    'framer', 'src', 'ts', 'tsx', 'js', 'jsx', 'v1', 'v2'
]);

/**
 * Only callable symbol kinds in Framer's existing SymbolKind union may be
 * selected as enclosing caller scopes (excludes variable, class, interface, type, enum).
 */
const CALLABLE_SYMBOL_KINDS = new Set<SymbolKind>(['function', 'method']);

const RANGE_MERGE_GAP_LINES = 3;
const COMPACT_CALLER_OR_TEST_MAX_LINES = 35;

function splitIdentifierTokens(identifier: string): string[] {
    return identifier
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_\-./\\]+/g, ' ')
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length >= 2);
}

class SurfaceScopedRetriever implements Retriever {
    constructor(private chunks: SearchResult[]) {}

    search(_query: string, limit: number = 1000): SearchResult[] {
        return this.chunks.slice(0, limit);
    }
}

interface CandidateChunk extends SearchResult {
    reason: string;
}

interface PacketSelectionPlan {
    primaryFiles: FileSurfaceEntry[];
    relevantContextFiles: FileSurfaceEntry[];
    dependencyFiles: FileSurfaceEntry[];
    callerAndEntryFiles: FileSurfaceEntry[];
    testFiles: FileSurfaceEntry[];
    chunks: CandidateChunk[];
}

export interface ExplainOptions {
    authoritativeSpec?: AuthoritativeTaskInput;
    chatLedgerSnapshot?: unknown;
}

export class ExplainEngine {
    private intelligence: RepositoryIntelligenceService;
    private lexicalRetriever: FTS5Retriever;

    constructor(
        private repoRoot: string,
        options?: {
            intelligence?: RepositoryIntelligenceService;
            lexicalRetriever?: FTS5Retriever;
        }
    ) {
        this.intelligence = options?.intelligence ?? new RepositoryIntelligenceService(repoRoot);
        this.lexicalRetriever = options?.lexicalRetriever ?? new FTS5Retriever(repoRoot);
    }

    public explain(task: string, options?: ExplainOptions): ExplainResult {
        const chatLedger = options?.chatLedgerSnapshot === undefined
            ? undefined
            : parseChatLedgerSnapshot(options.chatLedgerSnapshot);
        const trackedFiles = this.intelligence.getTrackedFiles();
        const trackedFileSet = new Set(trackedFiles);
        const quotedPaths = [...task.matchAll(/(["'`])([^\r\n]+?)\1/g)].map(match=>match[2]).filter(part=>/[/\\]/.test(part));
        const references = [...(task.match(/[\p{L}\p{N}_$./\\-]+/gu) ?? []),...quotedPaths].map((part) =>
            toPosixPath(part).replace(/^\.\//, '').replace(/\.+$/, '')
        );
        const referenceSet = new Set(references);
        const exactPaths = new Set(trackedFiles.filter((file) => referenceSet.has(file)));
        if(process.platform==='win32') {
            const foldedPaths=new Map<string,string|null>();
            for(const file of trackedFiles) {
                const key=file.toLowerCase();
                foldedPaths.set(key,foldedPaths.has(key)?null:file);
            }
            for(const reference of references) {
                const file=foldedPaths.get(reference.toLowerCase());
                if(file) exactPaths.add(file);
            }
        }
        const qualifiedNames = new Set(references.filter((part) =>
            !trackedFileSet.has(part) && /^[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+$/u.test(part)
        ));
        const qualifiedMatches = new Map<string, SymbolRecord[]>();
        if (qualifiedNames.size > 0) {
            for (const file of trackedFiles) {
                const matches = this.intelligence.getSymbolsInFile(file).filter((symbol) =>
                    qualifiedNames.has(symbol.id.slice(file.length + 1))
                );
                if (matches.length > 0) qualifiedMatches.set(file, matches);
            }
        }
        const anchors = new Set([...exactPaths, ...qualifiedMatches.keys()]);
        const focused = anchors.size > 0;

        const isTestFile = (p: string): boolean =>
            p.startsWith('tests/') ||
            p.startsWith('test/') ||
            p.includes('.test.') ||
            p.includes('.spec.');

        // 1. Task Interpretation
        const interpretation = this.interpretTask(task, [...exactPaths]);
        const termSet = new Set(interpretation.extractedTerms);
        const rawLower = task.toLowerCase();
        const explicitlyTargetsCli =
            termSet.has('cli') ||
            termSet.has('command') ||
            termSet.has('commands') ||
            rawLower.includes('framer ');
        const explicitlyTargetsMcp =
            termSet.has('mcp') || termSet.has('tool') || termSet.has('tools');

        interface MutableSurface {
            filePath: string;
            roles: Set<SurfaceRole>;
            evidenceMap: Map<string, EvidenceRecord>;
            symbolsMap: Map<string, SymbolRecord>;
            ranges: LineRange[];
            primaryScore: number;
            definedSymbolMatches: number;
            enclosingCallerSymbols: Set<string>;
        }

        const surfaceMap = new Map<string, MutableSurface>();
        const getOrCreateSurface = (filePath: string): MutableSurface => {
            const posix = toPosixPath(filePath);
            let entry = surfaceMap.get(posix);
            if (!entry) {
                entry = {
                    filePath: posix,
                    roles: new Set<SurfaceRole>(),
                    evidenceMap: new Map<string, EvidenceRecord>(),
                    symbolsMap: new Map<string, SymbolRecord>(),
                    ranges: [],
                    primaryScore: 0,
                    definedSymbolMatches: 0,
                    enclosingCallerSymbols: new Set<string>(),
                };
                surfaceMap.set(posix, entry);
            }
            return entry;
        };

        const addEvidence = (
            filePath: string,
            record: EvidenceRecord,
            isPrimary: boolean = false,
            dedupeKey?: string
        ) => {
            const entry = getOrCreateSurface(filePath);
            const key = dedupeKey ?? `${record.signal}:${record.description}`;
            if (!entry.evidenceMap.has(key)) {
                entry.evidenceMap.set(key, record);
                if (isPrimary) {
                    entry.primaryScore += record.weight;
                }
            }
        };

        // 2. Candidate Discovery via V1 FTS5Retriever (full task + per-term queries)
        const fullTaskHits = focused ? [] : this.lexicalRetriever.search(task, 20);
        for (const hit of fullTaskHits) {
            const normPath = toPosixPath(hit.path);
            if (!trackedFileSet.has(normPath)) continue;
            addEvidence(
                normPath,
                {
                    signal: 'lexical_match',
                    description: `Matched full task query in FTS5 index (lines ${hit.startLine}-${hit.endLine})`,
                    weight: 4,
                },
                true
            );
            getOrCreateSurface(normPath).ranges.push({
                startLine: hit.startLine,
                endLine: Math.min(hit.endLine, hit.startLine + 60),
                reason: 'FTS5 full-task lexical match',
            });
        }

        const termHitCounts = new Map<string, { terms: Set<string>; line: number }>();
        for (const term of focused ? [] : interpretation.extractedTerms) {
            if (term.length < 3) continue;
            const hits = this.lexicalRetriever.search(term, 15);
            for (const hit of hits) {
                const normPath = toPosixPath(hit.path);
                if (!trackedFileSet.has(normPath)) continue;
                let info = termHitCounts.get(normPath);
                if (!info) {
                    info = { terms: new Set<string>(), line: hit.startLine };
                    termHitCounts.set(normPath, info);
                }
                info.terms.add(term);
            }
        }

        for (const [filePath, info] of termHitCounts.entries()) {
            const matchedList = Array.from(info.terms).sort();
            const weight = Math.min(6, matchedList.length * 1.5);
            addEvidence(
                filePath,
                {
                    signal: 'lexical_match',
                    description: `FTS5 lexical match for task concept(s): ${matchedList.join(', ')}`,
                    weight,
                },
                true
            );
        }

        // 3. Candidate Discovery via Phase 2 Path & Symbol Matching
        for (const relPath of focused ? [...anchors].sort() : trackedFiles) {
            const pathTokens = splitIdentifierTokens(relPath);
            const matchedPathTokens = pathTokens.filter((t) => termSet.has(t));
            const uniquePathMatches = Array.from(new Set(matchedPathTokens)).sort();

            if (exactPaths.has(relPath)) {
                addEvidence(relPath, {
                    signal: 'path_match',
                    description: 'Explicitly named repository-relative path',
                    weight: 15,
                }, true);
                if (isTestFile(relPath)) getOrCreateSurface(relPath).roles.add('RELEVANT_CONTEXT');
            } else if (!focused && uniquePathMatches.length > 0) {
                if (!interpretation.matchedPaths.includes(relPath)) {
                    interpretation.matchedPaths.push(relPath);
                }
                addEvidence(
                    relPath,
                    {
                        signal: 'path_match',
                        description: `File path matches task concept(s): ${uniquePathMatches.join(', ')}`,
                        weight: uniquePathMatches.length * 2.5,
                    },
                    true
                );
            }

            const fileSymbols = this.intelligence.getSymbolsInFile(relPath);
            const explicitSymbols = qualifiedMatches.get(relPath) ?? [];
            const explicitIds = new Set(explicitSymbols.map((sym) => sym.id));
            const selectedSymbols = focused
                ? fileSymbols.filter((sym) => explicitIds.has(sym.id) ||
                    (exactPaths.has(relPath) && referenceSet.has(sym.name)))
                : fileSymbols;
            // A named member is more precise than the entire enclosing class.
            const namedContainers = focused
                ? new Set(selectedSymbols.map((sym) => sym.parentSymbolId))
                : undefined;
            for (const sym of selectedSymbols) {
                if (namedContainers?.has(sym.id)) continue;
                const symLower = sym.name.toLowerCase();
                const symTokens = splitIdentifierTokens(sym.name);
                const exactMatch = focused || termSet.has(symLower);
                const overlappingTokens = symTokens.filter((t) => termSet.has(t) && t.length >= 3);

                if (exactMatch || overlappingTokens.length > 0) {
                    if (!interpretation.matchedSymbols.includes(sym.name)) {
                        interpretation.matchedSymbols.push(sym.name);
                    }
                    const surf = getOrCreateSurface(relPath);
                    surf.symbolsMap.set(sym.id, sym);
                    surf.definedSymbolMatches += 1;
                    surf.ranges.push({
                        startLine: sym.startLine,
                        endLine: sym.endLine,
                        reason: `Symbol definition ${sym.name} (${sym.kind})`,
                    });

                    const kindBonus =
                        sym.kind === 'class' || sym.kind === 'interface' || sym.kind === 'method'
                            ? 1.0
                            : 0;

                    addEvidence(
                        relPath,
                        {
                            signal: 'symbol_match',
                            description: exactMatch
                                ? `Defines symbol '${sym.name}' (${sym.kind}, lines ${sym.startLine}-${sym.endLine}) matching task term`
                                : `Defines symbol '${sym.name}' (${sym.kind}, lines ${sym.startLine}-${sym.endLine}) overlapping task concept(s): ${Array.from(new Set(overlappingTokens)).join(', ')}`,
                            weight: (explicitIds.has(sym.id) ? 15 : exactMatch ? 5 : overlappingTokens.length * 2) + kindBonus,
                        },
                        true
                    );
                }
            }
        }

        // Structural analogue / Entry point discovery when task explicitly targets CLI or MCP
        if (!focused && explicitlyTargetsCli) {
            if (trackedFiles.includes('src/cli/index.ts')) {
                const entrySurf = getOrCreateSurface('src/cli/index.ts');
                entrySurf.roles.add('ARCHITECTURAL_ENTRY_POINT');
                entrySurf.roles.add('LIKELY_MODIFICATION_TARGET');
                addEvidence(
                    'src/cli/index.ts',
                    {
                        signal: 'architectural_entry',
                        description: 'Primary CLI entrypoint where commands are registered',
                        weight: 5,
                    },
                    true,
                    'architectural_entry:src/cli/index.ts'
                );
            }
            if (trackedFiles.includes('src/cli/commands/context.ts')) {
                const peerSurf = getOrCreateSurface('src/cli/commands/context.ts');
                peerSurf.roles.add('RELEVANT_CONTEXT');
                addEvidence(
                    'src/cli/commands/context.ts',
                    {
                        signal: 'structural_peer',
                        description:
                            'Existing CLI command handler demonstrating command-to-engine wiring pattern',
                        weight: 3,
                    },
                    true
                );
            }
        }

        if (!focused && explicitlyTargetsMcp) {
            for (const mcpFile of ['src/mcp/tools.ts', 'src/mcp/server.ts']) {
                if (trackedFiles.includes(mcpFile)) {
                    const mcpSurf = getOrCreateSurface(mcpFile);
                    mcpSurf.roles.add('ARCHITECTURAL_ENTRY_POINT');
                    addEvidence(
                        mcpFile,
                        {
                            signal: 'architectural_entry',
                            description: 'MCP server/tool registration entrypoint matching task domain',
                            weight: 4.5,
                        },
                        true,
                        `architectural_entry:${mcpFile}`
                    );
                }
            }
        }

        // 4. Select Primary Non-Test Seed Candidates without arbitrary culling
        const allNonTestCandidates = Array.from(surfaceMap.values())
            .filter((s) => !isTestFile(s.filePath) && s.primaryScore > 0)
            .sort((a, b) => {
                if (b.primaryScore !== a.primaryScore) return b.primaryScore - a.primaryScore;
                return a.filePath.localeCompare(b.filePath);
            });

        const candidateMap = new Map<string, MutableSurface>();
        for (const c of allNonTestCandidates) {
            candidateMap.set(c.filePath, c);
        }

        const isDelegatingWrapper = (cand: MutableSurface): boolean => {
            const isCliLayer = cand.filePath.startsWith('src/cli/');
            const isMcpLayer = cand.filePath.startsWith('src/mcp/');

            if (isCliLayer && explicitlyTargetsCli) return false;
            if (isMcpLayer && explicitlyTargetsMcp) return false;
            if (anchors.has(cand.filePath)) return false;

            for (const sym of cand.symbolsMap.values()) {
                if (termSet.has(sym.name.toLowerCase())) {
                    return false;
                }
            }

            const outgoing = this.intelligence.getImportsOfFile(cand.filePath);
            for (const imp of outgoing) {
                if (imp.isExternal || !imp.resolvedFile) continue;
                const importedTarget = candidateMap.get(imp.resolvedFile);
                if (
                    importedTarget &&
                    importedTarget.primaryScore >= 4.0 &&
                    (importedTarget.definedSymbolMatches > cand.definedSymbolMatches ||
                        isCliLayer ||
                        isMcpLayer)
                ) {
                    return true;
                }
            }
            return false;
        };

        const eligibleSeeds = allNonTestCandidates.filter(
            (s) => s.primaryScore >= 4.0 && !isDelegatingWrapper(s)
        );
        const singleConcept = new Map<string, {concept:string;moduleMatch:boolean;definitions:number}>();
        const strongestConceptMatch = new Map<string, {moduleMatch:boolean;definitions:number}>();
        const compareConceptMatch = (left:{moduleMatch:boolean;definitions:number}, right:{moduleMatch:boolean;definitions:number}) =>
            Number(left.moduleMatch)-Number(right.moduleMatch) || left.definitions-right.definitions;
        if (!focused) {
            for (const seed of eligibleSeeds) {
                const symbols = [...seed.symbolsMap.values()];
                if (symbols.length === 0 || symbols.some((sym) => termSet.has(sym.name.toLowerCase()))) continue;
                const knownTerms = new Set([
                    ...splitIdentifierTokens(seed.filePath),
                    ...symbols.flatMap((sym) => splitIdentifierTokens(sym.name)),
                    ...(termHitCounts.get(seed.filePath)?.terms ?? []),
                ].filter((term) => termSet.has(term)));
                if (knownTerms.size !== 1) continue;
                const [concept] = knownTerms;
                const moduleMatch = seed.filePath.split('/').some(part=>part.replace(/\.[^.]+$/,'').toLowerCase()===concept);
                const match = {concept,moduleMatch,definitions:seed.definedSymbolMatches};
                singleConcept.set(seed.filePath, match);
                const strongest=strongestConceptMatch.get(concept);
                if (!strongest || compareConceptMatch(match,strongest)>0) strongestConceptMatch.set(concept,match);
            }
        }
        // A weaker match on the same lone concept supplies context for the
        // stronger definition rather than starting another graph traversal.
        const highConfidenceSeeds = eligibleSeeds.filter((seed) => {
            const match = singleConcept.get(seed.filePath);
            return !match || compareConceptMatch(match,strongestConceptMatch.get(match.concept)!)===0;
        });
        const preliminarySeeds =
            highConfidenceSeeds.length > 0
                ? highConfidenceSeeds
                : allNonTestCandidates.slice(0, 2);

        const allDependencies: ImportEdge[] = [];
        const allReverseDependencies: ImportEdge[] = [];
        const allTestsMap = new Map<string, RelatedTestRecord>();
        const allEntryPointsMap = new Map<string, EntryPointRecord>();

        for (const ep of this.intelligence.findArchitecturalEntryPoints()) {
            const surf = surfaceMap.get(ep.filePath);
            if (surf && surf.primaryScore >= 4.0 && !isDelegatingWrapper(surf)) {
                allEntryPointsMap.set(ep.filePath, ep);
                surf.roles.add('ARCHITECTURAL_ENTRY_POINT');
            }
        }

        // 5. Structural Expansion via Phase 2 RepositoryIntelligenceService
        for (const seed of preliminarySeeds) {
            const isPrimaryTarget = seed.primaryScore >= 4.0 && !isDelegatingWrapper(seed);
            if (isPrimaryTarget) {
                seed.roles.add('LIKELY_MODIFICATION_TARGET');
            } else {
                seed.roles.add('RELEVANT_CONTEXT');
            }

            if (seed.symbolsMap.size === 0) {
                for (const sym of this.intelligence.getSymbolsInFile(seed.filePath)) {
                    if (sym.exported) {
                        seed.symbolsMap.set(sym.id, sym);
                    }
                }
            }

            // 5a. Outgoing Imports (Dependencies)
            const imports = this.intelligence.getImportsOfFile(seed.filePath);
            for (const imp of imports) {
                if (imp.isExternal || !imp.resolvedFile) continue;

                if (
                    seed.filePath === 'src/cli/index.ts' &&
                    imp.resolvedFile.startsWith('src/cli/commands/')
                ) {
                    const targetSurf = surfaceMap.get(imp.resolvedFile);
                    if (!targetSurf || targetSurf.primaryScore === 0) {
                        continue;
                    }
                }

                allDependencies.push(imp);

                const depSurf = getOrCreateSurface(imp.resolvedFile);
                depSurf.roles.add('DEPENDENCY');
                addEvidence(
                    imp.resolvedFile,
                    {
                        signal: 'dependency',
                        description: `Imported by candidate ${seed.filePath} (${imp.importedSymbols.join(', ') || imp.rawSpecifier})`,
                        weight: 2.0,
                    },
                    false,
                    `dependency:${seed.filePath}->${imp.resolvedFile}`
                );

                const depSymbols = this.intelligence.getSymbolsInFile(imp.resolvedFile);
                for (const depSym of depSymbols) {
                    if (imp.importedSymbols.includes(depSym.name)) {
                        depSurf.symbolsMap.set(depSym.id, depSym);
                        depSurf.ranges.push({
                            startLine: depSym.startLine,
                            endLine: depSym.endLine,
                            reason: `Imported symbol ${depSym.name} used by ${seed.filePath}`,
                        });
                    }
                }
            }

            // 5b. Incoming Importers (Reverse Dependencies)
            const importers = this.intelligence.getImportersOfFile(seed.filePath);
            for (const imp of importers) {
                allReverseDependencies.push(imp);
                const revSurf = getOrCreateSurface(imp.fromFile);

                if (isTestFile(imp.fromFile)) {
                    revSurf.roles.add('TEST_TARGET');
                    addEvidence(
                        imp.fromFile,
                        {
                            signal: 'related_test',
                            description: `Test file directly importing candidate ${seed.filePath}`,
                            weight: 2.0,
                        },
                        false,
                        `related_test:${imp.fromFile}->${seed.filePath}`
                    );
                } else {
                    revSurf.roles.add('REVERSE_DEPENDENCY');
                    addEvidence(
                        imp.fromFile,
                        {
                            signal: 'reverse_dependency',
                            description: `Imports candidate ${seed.filePath} (${imp.importedSymbols.join(', ') || imp.rawSpecifier})`,
                            weight: 2.0,
                        },
                        false,
                        `reverse_dependency:${imp.fromFile}->${seed.filePath}`
                    );
                }
            }

            // 5c. Cross-File Symbol References
            const seedSymbols = Array.from(seed.symbolsMap.values());
            const perFileSymbolUsages = new Map<
                string,
                { sym: SymbolRecord; allLines: number[]; bodyLines: number[] }[]
            >();

            for (const sym of seedSymbols) {
                const refs = this.intelligence.findSymbolReferences(sym.id);
                const refsByFile = new Map<string, number[]>();

                for (const ref of refs) {
                    if (ref.isDefinition || ref.referencingFile === seed.filePath) continue;
                    let lines = refsByFile.get(ref.referencingFile);
                    if (!lines) {
                        lines = [];
                        refsByFile.set(ref.referencingFile, lines);
                    }
                    if (!lines.includes(ref.line)) {
                        lines.push(ref.line);
                    }

                    // 1. Load canonical symbols for ref.referencingFile
                    const callerFileSymbols = this.intelligence.getSymbolsInFile(
                        ref.referencingFile
                    );
                    // 2. Filter strictly to callable scopes ('function' | 'method'),
                    //    excluding variable, class, interface, type, and enum symbols.
                    const callableSymbols = callerFileSymbols.filter((s) =>
                        CALLABLE_SYMBOL_KINDS.has(s.kind)
                    );
                    // 3. Find callable symbols whose [startLine, endLine] contains ref.line
                    const enclosingCallableSyms = callableSymbols.filter(
                        (s) => ref.line >= s.startLine && ref.line <= s.endLine
                    );

                    if (enclosingCallableSyms.length > 0) {
                        // 4. Select the most specific callable scope by smallest enclosing line range
                        enclosingCallableSyms.sort((a, b) => {
                            const spanDiff =
                                a.endLine - a.startLine - (b.endLine - b.startLine);
                            if (spanDiff !== 0) return spanDiff;
                            if (b.startLine !== a.startLine) return b.startLine - a.startLine;
                            return a.id.localeCompare(b.id);
                        });
                        getOrCreateSurface(ref.referencingFile).enclosingCallerSymbols.add(
                            enclosingCallableSyms[0].id
                        );
                    } else if (
                        ref.referencingSymbolId &&
                        callableSymbols.some((s) => s.id === ref.referencingSymbolId)
                    ) {
                        // 5. Fallback to ref.referencingSymbolId ONLY if it resolves to a canonical callable symbol
                        getOrCreateSurface(ref.referencingFile).enclosingCallerSymbols.add(
                            ref.referencingSymbolId
                        );
                    }
                }

                for (const [refFile, lines] of refsByFile.entries()) {
                    lines.sort((a, b) => a - b);
                    const refSurf = getOrCreateSurface(refFile);
                    if (isTestFile(refFile)) {
                        refSurf.roles.add('TEST_TARGET');
                    } else {
                        refSurf.roles.add('REVERSE_DEPENDENCY');
                    }

                    const refFileImports = this.intelligence.getImportsOfFile(refFile);
                    const importLines = new Set<number>(refFileImports.map((imp) => imp.line));
                    const maxImportLine =
                        refFileImports.length > 0
                            ? Math.max(...refFileImports.map((imp) => imp.line))
                            : 0;

                    const bodyLines = lines.filter(
                        (ln) => !importLines.has(ln) && ln > maxImportLine
                    );

                    let fileUsageList = perFileSymbolUsages.get(refFile);
                    if (!fileUsageList) {
                        fileUsageList = [];
                        perFileSymbolUsages.set(refFile, fileUsageList);
                    }
                    fileUsageList.push({ sym, allLines: lines, bodyLines });

                    const lineLabel =
                        lines.length === 1 ? `line ${lines[0]}` : `lines ${lines.join(', ')}`;

                    addEvidence(
                        refFile,
                        {
                            signal: 'reference_match',
                            description: `References symbol '${sym.name}' (${lineLabel})`,
                            weight: 1.5,
                        },
                        false,
                        `reference_match:${refFile}->${sym.id}`
                    );
                }
            }

            for (const [refFile, usageEntries] of perFileSymbolUsages.entries()) {
                const refSurf = getOrCreateSurface(refFile);
                const executableBodyUsages = usageEntries.filter(
                    (u) =>
                        u.bodyLines.length > 0 &&
                        u.sym.kind !== 'interface' &&
                        u.sym.kind !== 'type'
                );
                const activeBodyUsages =
                    executableBodyUsages.length > 0
                        ? executableBodyUsages
                        : usageEntries.filter((u) => u.bodyLines.length > 0);

                if (activeBodyUsages.length > 0) {
                    for (const u of activeBodyUsages) {
                        for (const usageLine of u.bodyLines) {
                            refSurf.ranges.push({
                                startLine: Math.max(1, usageLine - 5),
                                endLine: usageLine + 12,
                                reason: `Invokes/references ${u.sym.name} (line ${usageLine})`,
                            });
                        }
                    }
                } else if (refSurf.ranges.length === 0 && usageEntries.length > 0) {
                    const firstEntry = usageEntries[0];
                    const fallbackLine = firstEntry.allLines[0];
                    refSurf.ranges.push({
                        startLine: Math.max(1, fallbackLine - 2),
                        endLine: fallbackLine + 8,
                        reason: `References ${firstEntry.sym.name} (line ${fallbackLine})`,
                    });
                }
            }

            // 5d. Related Tests
            if (isPrimaryTarget) {
                const relatedTests = this.intelligence.findRelatedTests(seed.filePath);
                for (const testRec of relatedTests) {
                    const existingTest = allTestsMap.get(testRec.testFile);
                    if (!existingTest || testRec.relationship === 'direct_import') {
                        allTestsMap.set(testRec.testFile, testRec);
                    }
                    const testSurf = getOrCreateSurface(testRec.testFile);
                    testSurf.roles.add('TEST_TARGET');
                    addEvidence(
                        testRec.testFile,
                        {
                            signal: 'related_test',
                            description: `Related test (${testRec.relationship}) for ${seed.filePath}`,
                            weight: testRec.relationship === 'direct_import' ? 2.0 : 1.0,
                        },
                        false,
                        `related_test:${testRec.testFile}->${seed.filePath}`
                    );
                }
            }

            // 5e. Architectural Entry Points
            if (isPrimaryTarget) {
                const connectedEntries = this.intelligence.findArchitecturalEntryPoints(
                    seed.filePath
                );
                for (const ep of connectedEntries) {
                    if (focused && ep.filePath !== seed.filePath &&
                        !importers.some((edge) => edge.fromFile === ep.filePath)) continue;
                    allEntryPointsMap.set(ep.filePath, ep);
                    const epSurf = getOrCreateSurface(ep.filePath);
                    epSurf.roles.add('ARCHITECTURAL_ENTRY_POINT');
                    addEvidence(
                        ep.filePath,
                        {
                            signal: 'architectural_entry',
                            description: `${ep.reason} (connected to ${seed.filePath})`,
                            weight: 1.5,
                        },
                        false,
                        `architectural_entry:${ep.filePath}`
                    );
                }
            }
        }

        // 6. Finalize Deterministic Ranking & Surface Entries
        interface ScoredSurfaceEntry {
            entry: FileSurfaceEntry;
            primaryScore: number;
            definedSymbolMatches: number;
            roleTier: number;
        }

        const scoredEntries: ScoredSurfaceEntry[] = [];
        const enclosingCallerMap = new Map<string, string[]>();

        for (const surf of surfaceMap.values()) {
            enclosingCallerMap.set(
                surf.filePath,
                Array.from(surf.enclosingCallerSymbols).sort()
            );

            if (surf.roles.size === 0) {
                surf.roles.add(isTestFile(surf.filePath) ? 'TEST_TARGET' : 'RELEVANT_CONTEXT');
            }

            const evidence = Array.from(surf.evidenceMap.values()).sort((a, b) => {
                if (b.weight !== a.weight) return b.weight - a.weight;
                return a.description.localeCompare(b.description);
            });

            const secondaryScore = evidence
                .filter(
                    (e) =>
                        e.signal !== 'lexical_match' &&
                        e.signal !== 'path_match' &&
                        e.signal !== 'symbol_match' &&
                        e.signal !== 'structural_peer'
                )
                .reduce((sum, ev) => sum + ev.weight, 0);

            const effectiveTotal = surf.primaryScore + Math.min(6.0, secondaryScore);
            const score = Math.round(effectiveTotal * 100) / 100;

            const fileSymbols = Array.from(surf.symbolsMap.values()).sort((a, b) => {
                if (a.startLine !== b.startLine) return a.startLine - b.startLine;
                return a.id.localeCompare(b.id);
            });

            const shouldIncludeSymbolDefinitions =
                surf.roles.has('LIKELY_MODIFICATION_TARGET') ||
                surf.roles.has('RELEVANT_CONTEXT') ||
                surf.roles.has('DEPENDENCY');

            if (
                fileSymbols.length === 0 &&
                shouldIncludeSymbolDefinitions &&
                !isTestFile(surf.filePath)
            ) {
                for (const s of this.intelligence.getSymbolsInFile(surf.filePath)) {
                    if (s.exported) fileSymbols.push(s);
                }
            }

            const ranges = this.consolidateRanges(
                surf.filePath,
                surf.ranges,
                fileSymbols,
                isTestFile(surf.filePath),
                shouldIncludeSymbolDefinitions
            );

            const fileDeps = this.intelligence
                .getImportsOfFile(surf.filePath)
                .filter((i) => !i.isExternal && i.resolvedFile !== null)
                .map((i) => i.resolvedFile!)
                .filter((v, idx, arr) => arr.indexOf(v) === idx)
                .sort();

            const fileRevDeps = this.intelligence
                .getImportersOfFile(surf.filePath)
                .map((i) => i.fromFile)
                .filter((v, idx, arr) => arr.indexOf(v) === idx)
                .sort();

            const fileTests = this.intelligence
                .findRelatedTests(surf.filePath)
                .map((t) => t.testFile)
                .sort();

            const roleOrder: SurfaceRole[] = [
                'LIKELY_MODIFICATION_TARGET',
                'RELEVANT_CONTEXT',
                'DEPENDENCY',
                'REVERSE_DEPENDENCY',
                'ARCHITECTURAL_ENTRY_POINT',
                'TEST_TARGET',
            ];
            const orderedRoles = roleOrder.filter((r) => surf.roles.has(r));

            let roleTier = 5;
            if (surf.roles.has('LIKELY_MODIFICATION_TARGET')) {
                roleTier = 1;
            } else if (surf.roles.has('RELEVANT_CONTEXT')) {
                roleTier = 2;
            } else if (surf.roles.has('DEPENDENCY') || surf.roles.has('REVERSE_DEPENDENCY')) {
                roleTier = 3;
            } else if (surf.roles.has('ARCHITECTURAL_ENTRY_POINT')) {
                roleTier = 4;
            } else if (surf.roles.has('TEST_TARGET')) {
                roleTier = 5;
            }

            scoredEntries.push({
                entry: {
                    filePath: surf.filePath,
                    roles: orderedRoles,
                    score,
                    evidence,
                    relevantSymbols: fileSymbols,
                    relevantRanges: ranges,
                    dependencies: fileDeps,
                    reverseDependencies: fileRevDeps,
                    relatedTests: fileTests,
                },
                primaryScore: surf.primaryScore,
                definedSymbolMatches: surf.definedSymbolMatches,
                roleTier,
            });
        }

        scoredEntries.sort((a, b) => {
            if (a.roleTier !== b.roleTier) return a.roleTier - b.roleTier;
            if (b.primaryScore !== a.primaryScore) return b.primaryScore - a.primaryScore;
            if (b.definedSymbolMatches !== a.definedSymbolMatches) {
                return b.definedSymbolMatches - a.definedSymbolMatches;
            }
            if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score;
            return a.entry.filePath.localeCompare(b.entry.filePath);
        });

        const rankedFiles = scoredEntries.map((s) => s.entry);

        const likelyModificationTargets = rankedFiles
            .filter((f) => f.roles.includes('LIKELY_MODIFICATION_TARGET'))
            .map((f) => f.filePath);

        const repositoryAreas = Array.from(
            new Set(
                rankedFiles
                    .filter((f) => !isTestFile(f.filePath) && f.score >= 2.0)
                    .map((f) => {
                        const parts = f.filePath.split('/');
                        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
                    })
            )
        ).sort();

        interpretation.detectedAreas = repositoryAreas;
        interpretation.matchedPaths.sort();
        interpretation.matchedSymbols.sort();

        const dedupedDependencies = this.dedupeImportEdges(allDependencies);
        const dedupedReverseDependencies = this.dedupeImportEdges(allReverseDependencies);

        // 7. Single-Pass Role-Prioritized Selection, Internal V1 ContextEngine Budgeting,
        // and Canonical ImplementationPacket Assembly
        const selectionPlan = this.buildSurfaceSelectionPlan(rankedFiles, allTestsMap, exactPaths);
        const scopedRetriever = new SurfaceScopedRetriever(selectionPlan.chunks);
        const contextEngine = new ContextEngine(this.repoRoot, scopedRetriever);
        const internalContextPackage = contextEngine.generateContext(task);

        const implementationPacket = this.buildImplementationPacket(
            task,
            interpretation,
            repositoryAreas,
            rankedFiles,
            selectionPlan,
            internalContextPackage,
            allTestsMap,
            allEntryPointsMap,
            dedupedDependencies,
            dedupedReverseDependencies,
            enclosingCallerMap,
            options?.authoritativeSpec
        );
        if (chatLedger) implementationPacket.persistentProjectState.chatLedger = chatLedger;

        return {
            task,
            interpretation,
            repositoryAreas,
            entryPoints: Array.from(allEntryPointsMap.values()).sort((a, b) =>
                a.filePath.localeCompare(b.filePath)
            ),
            rankedFiles,
            likelyModificationTargets,
            dependencies: dedupedDependencies,
            reverseDependencies: dedupedReverseDependencies,
            tests: Array.from(allTestsMap.values()).sort((a, b) =>
                a.testFile.localeCompare(b.testFile)
            ),
            implementationPacket,
        };
    }

    private interpretTask(task: string, matchedPaths: string[]): TaskInterpretation {
        const rawTokens = task
            .replace(/[^\p{L}\p{N}_\-./\\]/gu, ' ')
            .split(/\s+/)
            .filter(Boolean);

        const terms = new Set<string>();
        for (const tok of rawTokens) {
            const lower = tok.toLowerCase();
            if (!STOP_WORDS.has(lower) && lower.length >= 2) {
                terms.add(lower);
            }
            for (const sub of splitIdentifierTokens(tok)) {
                if (!STOP_WORDS.has(sub) && sub.length >= 2) {
                    terms.add(sub);
                }
            }
        }

        if (terms.size === 0) {
            for (const tok of rawTokens) {
                if (tok.length >= 2) terms.add(tok.toLowerCase());
            }
        }

        return {
            rawTask: task,
            extractedTerms: Array.from(terms).sort(),
            matchedPaths,
            matchedSymbols: [],
            detectedAreas: [],
        };
    }

    private consolidateRanges(
        filePath: string,
        explicitRanges: LineRange[],
        symbols: SymbolRecord[],
        isTest: boolean,
        includeSymbolDefinitions: boolean
    ): LineRange[] {
        const safeAbs = validateSafePath(this.repoRoot, filePath);
        if (!fs.existsSync(safeAbs)) return [];
        const totalLines = fs.readFileSync(safeAbs, 'utf-8').split('\n').length;

        let filteredExplicit = [...explicitRanges];
        if (!includeSymbolDefinitions || isTest) {
            const bodyInvocationRanges = filteredExplicit.filter((r) =>
                r.reason.startsWith('Invokes/references')
            );
            if (bodyInvocationRanges.length > 0) {
                filteredExplicit = bodyInvocationRanges;
            }
        }

        const candidates: LineRange[] = [...filteredExplicit];

        if (!isTest && includeSymbolDefinitions) {
            for (const sym of symbols) {
                candidates.push({
                    startLine: sym.startLine,
                    endLine: sym.endLine,
                    reason: `${sym.kind} ${sym.name}`,
                });
            }
        }

        if (candidates.length === 0) {
            return [
                {
                    startLine: 1,
                    endLine: Math.min(totalLines, isTest ? 30 : 45),
                    reason: 'Module overview & exports',
                },
            ];
        }

        const sorted = candidates
            .map((r) => ({
                startLine: Math.max(1, r.startLine),
                endLine: Math.min(totalLines, Math.max(r.startLine, r.endLine)),
                reason: r.reason,
            }))
            .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

        const merged: LineRange[] = [];
        for (const curr of sorted) {
            const prev = merged[merged.length - 1];
            if (prev && curr.startLine <= prev.endLine + RANGE_MERGE_GAP_LINES) {
                prev.endLine = Math.max(prev.endLine, curr.endLine);
                if (!prev.reason.includes(curr.reason)) {
                    prev.reason = `${prev.reason}; ${curr.reason}`;
                }
            } else {
                merged.push({ ...curr });
            }
        }

        return merged;
    }

    private buildSurfaceSelectionPlan(
        rankedFiles: FileSurfaceEntry[],
        testsMap: Map<string, RelatedTestRecord>,
        explicitPaths: ReadonlySet<string>
    ): PacketSelectionPlan {
        const assignedFiles = new Set<string>();

        const primaryFiles: FileSurfaceEntry[] = [];
        for (const f of rankedFiles) {
            if (f.roles.includes('LIKELY_MODIFICATION_TARGET')) {
                primaryFiles.push(f);
                assignedFiles.add(f.filePath);
            }
        }

        const relevantContextFiles: FileSurfaceEntry[] = [];
        for (const f of rankedFiles) {
            if (assignedFiles.has(f.filePath)) continue;
            if (
                f.roles.includes('RELEVANT_CONTEXT') &&
                (explicitPaths.has(f.filePath) || f.evidence.some((e) => e.signal === 'structural_peer'))
            ) {
                relevantContextFiles.push(f);
                assignedFiles.add(f.filePath);
            }
        }

        const dependencyFiles: FileSurfaceEntry[] = [];
        for (const f of rankedFiles) {
            if (assignedFiles.has(f.filePath)) continue;
            if (f.roles.includes('DEPENDENCY')) {
                dependencyFiles.push(f);
                assignedFiles.add(f.filePath);
            }
        }

        const callerAndEntryFiles: FileSurfaceEntry[] = [];
        for (const f of rankedFiles) {
            if (assignedFiles.has(f.filePath)) continue;
            if (f.roles.includes('TEST_TARGET')) continue;

            const hasCallerOrEntryRole =
                f.roles.includes('REVERSE_DEPENDENCY') ||
                f.roles.includes('ARCHITECTURAL_ENTRY_POINT');
            if (!hasCallerOrEntryRole) continue;

            const hasDirectStructuralSignal = f.evidence.some(
                (e) =>
                    e.signal === 'reverse_dependency' ||
                    e.signal === 'reference_match' ||
                    e.signal === 'architectural_entry'
            );
            if (hasDirectStructuralSignal) {
                callerAndEntryFiles.push(f);
                assignedFiles.add(f.filePath);
            }
        }

        const directTestFiles: FileSurfaceEntry[] = [];
        for (const f of rankedFiles) {
            if (assignedFiles.has(f.filePath)) continue;
            if (!f.roles.includes('TEST_TARGET')) continue;
            const rec = testsMap.get(f.filePath);
            if (rec?.relationship === 'direct_import') {
                directTestFiles.push(f);
                assignedFiles.add(f.filePath);
            }
        }

        const orderedSelection = [
            ...primaryFiles,
            ...relevantContextFiles,
            ...dependencyFiles,
            ...callerAndEntryFiles,
            ...directTestFiles,
        ];

        const chunks: CandidateChunk[] = [];
        const seenChunkKeys = new Set<string>();

        for (const fileEntry of orderedSelection) {
            const safeAbs = validateSafePath(this.repoRoot, fileEntry.filePath);
            if (!fs.existsSync(safeAbs)) continue;
            const lines = fs.readFileSync(safeAbs, 'utf-8').split('\n');

            const isCallerOrTestOnly =
                callerAndEntryFiles.includes(fileEntry) || directTestFiles.includes(fileEntry);

            for (const range of fileEntry.relevantRanges) {
                const start = Math.max(1, range.startLine);
                const end = isCallerOrTestOnly
                    ? Math.min(
                          lines.length,
                          range.endLine,
                          start + COMPACT_CALLER_OR_TEST_MAX_LINES - 1
                      )
                    : Math.min(lines.length, range.endLine);

                const key = `${fileEntry.filePath}:${start}-${end}`;
                if (seenChunkKeys.has(key)) continue;
                seenChunkKeys.add(key);

                const snippet = lines.slice(start - 1, end).join('\n');
                if (!snippet.trim()) continue;

                chunks.push({
                    path: fileEntry.filePath,
                    startLine: start,
                    endLine: end,
                    content: snippet,
                    score: fileEntry.score,
                    reason: range.reason,
                });
            }
        }

        return {
            primaryFiles,
            relevantContextFiles,
            dependencyFiles,
            callerAndEntryFiles,
            testFiles: directTestFiles,
            chunks,
        };
    }

    private buildImplementationPacket(
        task: string,
        interpretation: TaskInterpretation,
        repositoryAreas: string[],
        rankedFiles: FileSurfaceEntry[],
        plan: PacketSelectionPlan,
        contextPackage: ContextPackage,
        testsMap: Map<string, RelatedTestRecord>,
        entryPointsMap: Map<string, EntryPointRecord>,
        dependencies: ImportEdge[],
        reverseDependencies: ImportEdge[],
        enclosingCallerMap: Map<string, string[]>,
        authoritativeSpec?: AuthoritativeTaskInput
    ): ImplementationPacket {
        const budgetedByFile = new Map<string, LineRangeSnippet[]>();
        const reasonLookup = new Map<string, string>();
        for (const c of plan.chunks) {
            reasonLookup.set(`${c.path}:${c.startLine}-${c.endLine}`, c.reason);
        }

        for (const chunk of contextPackage.chunks) {
            let list = budgetedByFile.get(chunk.path);
            if (!list) {
                list = [];
                budgetedByFile.set(chunk.path, list);
            }
            list.push({
                startLine: chunk.startLine,
                endLine: chunk.endLine,
                reason:
                    reasonLookup.get(`${chunk.path}:${chunk.startLine}-${chunk.endLine}`) ??
                    'Relevant implementation range',
                content: chunk.content,
            });
        }

        const dedupeSymbols = (symbols: SymbolRecord[]): SymbolRecord[] => {
            const seen = new Set<string>();
            const out: SymbolRecord[] = [];
            for (const s of symbols) {
                if (!seen.has(s.id)) {
                    seen.add(s.id);
                    out.push(s);
                }
            }
            return out;
        };

        const primaryTargets = plan.primaryFiles
            .map((f) => ({
                filePath: f.filePath,
                role: 'LIKELY_MODIFICATION_TARGET' as const,
                symbolsToModifyOrExtend: dedupeSymbols(f.relevantSymbols),
                codeRanges: budgetedByFile.get(f.filePath) ?? [],
            }))
            .filter((t) => t.codeRanges.length > 0 || t.symbolsToModifyOrExtend.length > 0);

        const relevantContext = plan.relevantContextFiles
            .map((f) => ({
                filePath: f.filePath,
                role: 'RELEVANT_CONTEXT' as const,
                relevantSymbols: dedupeSymbols(f.relevantSymbols),
                codeRanges: budgetedByFile.get(f.filePath) ?? [],
            }))
            .filter((c) => c.codeRanges.length > 0 || c.relevantSymbols.length > 0);

        const packetDependencies = plan.dependencyFiles
            .map((f) => ({
                filePath: f.filePath,
                role: 'DEPENDENCY' as const,
                providedSymbols: dedupeSymbols(f.relevantSymbols),
                codeRanges: budgetedByFile.get(f.filePath) ?? [],
            }))
            .filter((d) => d.codeRanges.length > 0 || d.providedSymbols.length > 0);

        const callersAndEntryPoints = plan.callerAndEntryFiles
            .map((f) => ({
                filePath: f.filePath,
                role: (f.roles.includes('ARCHITECTURAL_ENTRY_POINT') &&
                !f.roles.includes('REVERSE_DEPENDENCY')
                    ? 'ARCHITECTURAL_ENTRY_POINT'
                    : 'REVERSE_DEPENDENCY') as 'REVERSE_DEPENDENCY' | 'ARCHITECTURAL_ENTRY_POINT',
                invocationSites: budgetedByFile.get(f.filePath) ?? [],
            }))
            .filter((c) => c.invocationSites.length > 0);

        const testTargets = plan.testFiles
            .map((f) => {
                const rec = testsMap.get(f.filePath);
                return {
                    filePath: f.filePath,
                    role: 'TEST_TARGET' as const,
                    relationship: rec?.relationship ?? ('direct_import' as const),
                    assertionRanges: budgetedByFile.get(f.filePath) ?? [],
                };
            })
            .filter((t) => t.assertionRanges.length > 0);

        const targetSurface: ImplementationPacket['targetSurface'] = {
            primaryTargets,
            dependencies: packetDependencies,
            callersAndEntryPoints,
            testTargets,
        };

        if (relevantContext.length > 0) {
            targetSurface.relevantContext = relevantContext;
        }

        // --------------------------------------------------------------------
        // A. AUTHORITATIVE_TASK Assembly (Zero Hallucination)
        // --------------------------------------------------------------------
        const unspecifiedDimensions: UnspecifiedDimension[] = [];
        if (!authoritativeSpec?.desiredBehavior) {
            unspecifiedDimensions.push('desiredBehavior');
        }
        if (!authoritativeSpec?.explicitRequirements?.length) {
            unspecifiedDimensions.push('explicitRequirements');
        }
        if (!authoritativeSpec?.explicitConstraints?.length) {
            unspecifiedDimensions.push('explicitConstraints');
        }
        if (!authoritativeSpec?.explicitNonGoals?.length) {
            unspecifiedDimensions.push('explicitNonGoals');
        }
        if (!authoritativeSpec?.authoritativeAcceptanceCriteria?.length) {
            unspecifiedDimensions.push('authoritativeAcceptanceCriteria');
        }

        const hasAnyArchitectSpec = unspecifiedDimensions.length < 5;
        const authoritativeCriteriaItems =
            authoritativeSpec?.authoritativeAcceptanceCriteria ?? [];

        const authoritativeTask: ImplementationPacket['authoritativeTask'] = {
            rawTask: task,
            specificationCompleteness: hasAnyArchitectSpec ? 'ARCHITECT_SPECIFIED' : 'TASK_ONLY',
            unspecifiedDimensions,
            ...(authoritativeSpec?.desiredBehavior
                ? { desiredBehavior: authoritativeSpec.desiredBehavior }
                : {}),
            ...(authoritativeSpec?.explicitRequirements?.length
                ? { explicitRequirements: [...authoritativeSpec.explicitRequirements] }
                : {}),
            ...(authoritativeSpec?.explicitConstraints?.length
                ? { explicitConstraints: [...authoritativeSpec.explicitConstraints] }
                : {}),
            ...(authoritativeSpec?.explicitNonGoals?.length
                ? { explicitNonGoals: [...authoritativeSpec.explicitNonGoals] }
                : {}),
            authoritativeAcceptanceCriteria: {
                status: authoritativeCriteriaItems.length > 0 ? 'POPULATED' : 'EMPTY_FOUND',
                items: [...authoritativeCriteriaItems],
                ...(authoritativeCriteriaItems.length === 0
                    ? {
                          note: 'No authoritative acceptance criteria were supplied by the user/architect.',
                      }
                    : {}),
            },
        };

        // --------------------------------------------------------------------
        // B. PERSISTENT_PROJECT_STATE Assembly
        // --------------------------------------------------------------------
        const stateInspection = inspectPersistentProjectState(this.repoRoot);
        const persistentProjectState: ImplementationPacket['persistentProjectState'] = {
            availableStateFiles: {
                status: stateInspection.availableStateFiles.length > 0 ? 'POPULATED' : 'EMPTY_FOUND',
                items: stateInspection.availableStateFiles,
                ...(stateInspection.availableStateFiles.length === 0
                    ? { note: 'No .framer state files found on disk.' }
                    : {}),
            },
            relevantDecisions: {
                status: stateInspection.decisions.length > 0 ? 'POPULATED' : 'EMPTY_FOUND',
                items: stateInspection.decisions,
                ...(stateInspection.decisions.length === 0
                    ? { note: 'No authored architectural decisions found in .framer/decisions.md.' }
                    : {}),
            },
            ...(stateInspection.projectConstraints.length > 0
                ? {
                      relevantConstraints: {
                          status: 'POPULATED' as const,
                          items: stateInspection.projectConstraints,
                      },
                  }
                : {}),
            ...(stateInspection.activeTasks.length > 0
                ? {
                      relevantTaskState: {
                          status: 'POPULATED' as const,
                          items: stateInspection.activeTasks,
                      },
                  }
                : {}),
        };

        // --------------------------------------------------------------------
        // C. REPOSITORY_FACTS Assembly (Observed Current Implementation State)
        // --------------------------------------------------------------------
        const hasAnyMatchedCandidate = primaryTargets.length > 0 || relevantContext.length > 0;

        const capabilityMap = new Map<string, ExistingCapabilityFact>();
        for (const pt of primaryTargets) {
            for (const sym of pt.symbolsToModifyOrExtend) {
                capabilityMap.set(sym.id, {
                    symbolId: sym.id,
                    name: sym.name,
                    kind: sym.kind,
                    filePath: sym.filePath,
                    startLine: sym.startLine,
                    endLine: sym.endLine,
                    exported: sym.exported,
                });
            }
        }
        for (const dep of packetDependencies) {
            for (const sym of dep.providedSymbols) {
                if (!capabilityMap.has(sym.id)) {
                    capabilityMap.set(sym.id, {
                        symbolId: sym.id,
                        name: sym.name,
                        kind: sym.kind,
                        filePath: sym.filePath,
                        startLine: sym.startLine,
                        endLine: sym.endLine,
                        exported: sym.exported,
                    });
                }
            }
        }
        const existingCapabilitiesList = Array.from(capabilityMap.values()).sort((a, b) =>
            a.symbolId.localeCompare(b.symbolId)
        );

        const dependencyContractsList: DependencyContractFact[] = packetDependencies.map((d) => {
            const matchingEdges = dependencies.filter((e) => e.resolvedFile === d.filePath);
            const importedBy = Array.from(new Set(matchingEdges.map((e) => e.fromFile))).sort();
            const importedSymbols = Array.from(
                new Set(matchingEdges.flatMap((e) => e.importedSymbols))
            ).sort();
            return {
                filePath: d.filePath,
                importedBy,
                importedSymbols,
                providedSymbols: d.providedSymbols,
                contractExcerpts: d.codeRanges,
            };
        });

        const callerTopologyList: CallerTopologyFact[] = callersAndEntryPoints.map((c) => {
            const matchingRevEdges = reverseDependencies.filter((e) => e.fromFile === c.filePath);
            const importedTargetFiles = Array.from(
                new Set(
                    matchingRevEdges
                        .map((e) => e.resolvedFile)
                        .filter((v): v is string => Boolean(v))
                )
            ).sort();
            const importedSymbols = Array.from(
                new Set(matchingRevEdges.flatMap((e) => e.importedSymbols))
            ).sort();
            const ep = entryPointsMap.get(c.filePath);
            return {
                filePath: c.filePath,
                isArchitecturalEntryPoint: ep !== undefined || c.role === 'ARCHITECTURAL_ENTRY_POINT',
                ...(ep ? { entryPointKind: ep.kind } : {}),
                importedTargetFiles,
                importedSymbols,
                enclosingCallerSymbols: enclosingCallerMap.get(c.filePath) ?? [],
                callSiteExcerpts: c.invocationSites,
            };
        });

        const relatedTestsFacts: RelatedTestFact[] = testTargets.map((t) => {
            const rec = testsMap.get(t.filePath);
            return {
                testFile: t.filePath,
                relationship: t.relationship,
                importedTargetFiles: rec?.importedTargetFiles ?? [],
                assertionExcerpts: t.assertionRanges,
            };
        });

        const verificationCommandsList = this.deriveVerificationCommands(relatedTestsFacts);

        const resolveRepoFactStatus = <T>(items: T[]): FieldResolution<T> => {
            if (items.length > 0) {
                return { status: 'POPULATED', items };
            }
            if (!hasAnyMatchedCandidate) {
                return {
                    status: 'NOT_APPLICABLE',
                    items: [],
                    note: 'No existing candidate surface matched in the repository.',
                };
            }
            return {
                status: 'EMPTY_FOUND',
                items: [],
            };
        };

        const repositoryFacts: ImplementationPacket['repositoryFacts'] = {
            existingCapabilities: resolveRepoFactStatus(existingCapabilitiesList),
            dependencyContracts: resolveRepoFactStatus(dependencyContractsList),
            callerAndEntryTopology: resolveRepoFactStatus(callerTopologyList),
            structuralVerification: {
                relatedTests: resolveRepoFactStatus(relatedTestsFacts),
                verificationCommands: {
                    status: verificationCommandsList.length > 0 ? 'POPULATED' : 'EMPTY_FOUND',
                    items: verificationCommandsList,
                },
            },
        };

        // --------------------------------------------------------------------
        // D. FRAMER_ANALYSIS Assembly (Non-Authoritative Guidance & Discrepancies)
        // --------------------------------------------------------------------
        const primarySurfaceItems: PrimaryModificationSurfaceEntry[] = primaryTargets.map(
            (pt, idx) => {
                const rankedEntry = rankedFiles.find((r) => r.filePath === pt.filePath);
                return {
                    filePath: pt.filePath,
                    confidenceRank: idx + 1,
                    evidence: rankedEntry?.evidence ?? [],
                    candidateSymbols: pt.symbolsToModifyOrExtend,
                    orientationExcerpts: pt.codeRanges,
                };
            }
        );

        const discrepancies = this.detectArchitectureDiscrepancies(
            stateInspection.decisions,
            authoritativeSpec?.explicitConstraints ?? [],
            plan.primaryFiles.map((f) => f.filePath)
        );

        const hasAuthoritativeRules =
            stateInspection.decisions.length > 0 ||
            Boolean(authoritativeSpec?.explicitConstraints?.length);

        const structuralPeerItems: StructuralPeerEntry[] = relevantContext.map((rc) => {
            const rankedEntry = rankedFiles.find((r) => r.filePath === rc.filePath);
            const peerEv = rankedEntry?.evidence.find((e) => e.signal === 'structural_peer');
            return {
                filePath: rc.filePath,
                rationale: peerEv?.description ?? 'Structural peer demonstrating subsystem pattern',
                relevantSymbols: rc.relevantSymbols,
                patternExcerpts: rc.codeRanges,
            };
        });

        const inspectionPointers: InspectionLocationPointer[] = [];
        for (const f of plan.primaryFiles) {
            for (const r of f.relevantRanges) {
                inspectionPointers.push({
                    filePath: f.filePath,
                    startLine: r.startLine,
                    endLine: r.endLine,
                    reason: r.reason,
                });
            }
        }

        const framerAnalysis: ImplementationPacket['framerAnalysis'] = {
            primaryModificationSurface: {
                status: primarySurfaceItems.length > 0 ? 'POPULATED' : 'EMPTY_FOUND',
                items: primarySurfaceItems,
            },
            architectureDiscrepancies: {
                status: !hasAuthoritativeRules
                    ? 'NOT_APPLICABLE'
                    : discrepancies.length > 0
                      ? 'POPULATED'
                      : 'EMPTY_FOUND',
                items: discrepancies,
                ...(!hasAuthoritativeRules
                    ? {
                          note: 'No authoritative architectural decisions or explicit constraints were specified to evaluate against.',
                      }
                    : {}),
            },
            taskClassification: {
                inferredCategory: this.inferTaskCategory(task),
                extractedTerms: interpretation.extractedTerms,
                matchedRepositoryAreas: repositoryAreas,
            },
            structuralPeers: {
                status: structuralPeerItems.length > 0 ? 'POPULATED' : 'NOT_APPLICABLE',
                items: structuralPeerItems,
            },
            recommendedInspectionOrder: {
                status: inspectionPointers.length > 0 ? 'POPULATED' : 'EMPTY_FOUND',
                items: inspectionPointers,
            },
        };

        // --------------------------------------------------------------------
        // E. DIAGNOSTIC_TELEMETRY Assembly
        // --------------------------------------------------------------------
        const diagnosticTelemetry: ImplementationPacket['diagnosticTelemetry'] = {
            budgetInfo: contextPackage.budgetInfo,
            rankedFiles,
            rawInterpretation: interpretation,
        };

        return {
            authoritativeTask,
            persistentProjectState,
            repositoryFacts,
            framerAnalysis,
            diagnosticTelemetry,
            task,
            projectState: contextPackage.stateContent,
            targetSurface,
            architecturalInvariants: [],
            budgetInfo: contextPackage.budgetInfo,
        };
    }

    private inferTaskCategory(
        task: string
    ): NonNullable<ImplementationPacket['framerAnalysis']['taskClassification']>['inferredCategory'] {
        const lower = task.toLowerCase();
        if (/\b(add|create|new|introduce)\b/.test(lower)) {
            return 'NEW_CAPABILITY_OR_COMMAND';
        }
        if (/\b(interface|contract|schema|type|signature)\b/.test(lower)) {
            return 'CONTRACT_OR_INTERFACE_UPDATE';
        }
        if (/\b(change|modify|update|fix|refactor|replace)\b/.test(lower)) {
            return 'BEHAVIOR_MODIFICATION';
        }
        return 'GENERAL_INVESTIGATION';
    }

    private deriveVerificationCommands(relatedTests: RelatedTestFact[]): string[] {
        const commands: string[] = [];
        const pkgPath = path.join(this.repoRoot, 'package.json');
        if (fs.existsSync(pkgPath)) {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
                if (pkg?.scripts?.build) {
                    commands.push('npm run build');
                }
            } catch {
                // Ignore malformed package.json
            }
        }
        for (const t of relatedTests) {
            if (t.relationship === 'direct_import') {
                commands.push(`npx tsx ${t.testFile}`);
            }
        }
        return commands;
    }

    private detectArchitectureDiscrepancies(
        decisions: ProjectDecisionRecord[],
        explicitConstraints: string[],
        candidateFiles: string[]
    ): ArchitectureDiscrepancyRecord[] {
        const discrepancies: ArchitectureDiscrepancyRecord[] = [];
        const rules: { text: string; source: '.framer/decisions.md' | 'authoritativeTask' }[] = [
            ...decisions.map((d) => ({
                text: d.decisionText,
                source: '.framer/decisions.md' as const,
            })),
            ...explicitConstraints.map((c) => ({
                text: c,
                source: 'authoritativeTask' as const,
            })),
        ];

        if (rules.length === 0) return [];

        const filesToCheck =
            candidateFiles.length > 0 ? candidateFiles : this.intelligence.getTrackedFiles();

        for (const rule of rules) {
            const lowerRule = rule.text.toLowerCase();
            const forbidsSqliteOrDb =
                (lowerRule.includes('must not') ||
                    lowerRule.includes('never') ||
                    lowerRule.includes('decoupled from')) &&
                (lowerRule.includes('sqlite') ||
                    lowerRule.includes('better-sqlite3') ||
                    lowerRule.includes('indexer/db') ||
                    lowerRule.includes('db.ts'));

            const forbidsProviderLeak =
                (lowerRule.includes('must not') || lowerRule.includes('never')) &&
                (lowerRule.includes('ts-morph') || lowerRule.includes('tree-sitter'));

            const forbidsStdout =
                (lowerRule.includes('must not') || lowerRule.includes('never')) &&
                lowerRule.includes('stdout');

            for (const filePath of filesToCheck) {
                const fileName = path.basename(filePath, path.extname(filePath)).toLowerCase();
                const ruleMentionsFileOrEngine =
                    lowerRule.includes(filePath.toLowerCase()) ||
                    lowerRule.includes(fileName) ||
                    (filePath.includes('context/engine') && lowerRule.includes('contextengine')) ||
                    (filePath.includes('mcp/') && lowerRule.includes('mcp')) ||
                    (filePath.includes('v2/intelligence') && lowerRule.includes('intelligence'));

                if (!ruleMentionsFileOrEngine) continue;

                const imports = this.intelligence.getImportsOfFile(filePath);

                if (forbidsSqliteOrDb) {
                    const violatingImport = imports.find(
                        (imp) =>
                            imp.rawSpecifier === 'better-sqlite3' ||
                            imp.rawSpecifier.includes('indexer/db') ||
                            imp.resolvedFile === 'src/core/indexer/db.ts'
                    );
                    if (violatingImport) {
                        discrepancies.push({
                            authoritativeRule: rule.text,
                            authoritativeSource: rule.source,
                            observedFact: `${filePath} currently imports '${violatingImport.rawSpecifier}' at line ${violatingImport.line}`,
                            affectedFiles: [filePath],
                        });
                    }
                }

                if (forbidsProviderLeak) {
                    const violatingProvider = imports.find(
                        (imp) =>
                            imp.rawSpecifier === 'ts-morph' || imp.rawSpecifier === 'tree-sitter'
                    );
                    if (violatingProvider) {
                        discrepancies.push({
                            authoritativeRule: rule.text,
                            authoritativeSource: rule.source,
                            observedFact: `${filePath} currently imports '${violatingProvider.rawSpecifier}' at line ${violatingProvider.line}`,
                            affectedFiles: [filePath],
                        });
                    }
                }

                if (forbidsStdout && filePath.startsWith('src/mcp/')) {
                    const safeAbs = validateSafePath(this.repoRoot, filePath);
                    if (fs.existsSync(safeAbs)) {
                        const rawContent = fs.readFileSync(safeAbs, 'utf-8');
                        if (/\bconsole\.log\s*\(/.test(rawContent)) {
                            discrepancies.push({
                                authoritativeRule: rule.text,
                                authoritativeSource: rule.source,
                                observedFact: `${filePath} currently invokes console.log() which writes to stdout`,
                                affectedFiles: [filePath],
                            });
                        }
                    }
                }
            }
        }

        return discrepancies;
    }

    private dedupeImportEdges(edges: ImportEdge[]): ImportEdge[] {
        const map = new Map<string, ImportEdge>();
        for (const e of edges) {
            const key = `${e.fromFile}->${e.resolvedFile ?? e.rawSpecifier}:${e.importedSymbols.join(',')}`;
            if (!map.has(key)) {
                map.set(key, e);
            }
        }
        return Array.from(map.values()).sort((a, b) => {
            if (a.fromFile !== b.fromFile) return a.fromFile.localeCompare(b.fromFile);
            if (a.line !== b.line) return a.line - b.line;
            return a.rawSpecifier.localeCompare(b.rawSpecifier);
        });
    }
}
