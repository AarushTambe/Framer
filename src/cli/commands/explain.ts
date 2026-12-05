// src/cli/commands/explain.ts
import fs from 'node:fs';
import path from 'node:path';
import { readChatLedgerSnapshotFile } from '../../core/state/chatledger';
import { fetchChatLedgerContext } from '../../core/state/chatledger-live';
import { buildImplementationHandoff } from '../../v2/explain/handoff';
import { buildModelContext } from '../../v2/explain/model-context';
import { OllamaProvider } from '../../v2/inference/ollama';
import { captureSources, createSourceManifest } from '../../v2/runtime/source-manifest';
import {
    AuthoritativeTaskInput,
    ExplainEngine,
    LineRangeSnippet,
} from '../../v2/explain/index';

function printCodeRanges(ranges: LineRangeSnippet[]) {
    for (const r of ranges) {
        console.log(`  // Lines ${r.startLine}-${r.endLine} (${r.reason})`);
        console.log(r.content);
        console.log('  ---');
    }
}

function inspectCompactState(repoRoot: string) {
    const root = fs.realpathSync(repoRoot);
    const directory = path.join(root,'.framer');
    const state = fs.lstatSync(directory,{throwIfNoEntry:false});
    if (!state) return '';
    if (!state.isDirectory() || fs.realpathSync(directory)!==directory) {
        throw new Error('Compact context requires an ordinary .framer directory inside the repository.');
    }
    return JSON.stringify(['project.md','decisions.md','tasks.md','config.json','index.db','index.db-wal','index.db-shm'].map(name=>{
        const file = path.join(directory,name);
        const stat = fs.lstatSync(file,{throwIfNoEntry:false});
        if (!stat) return null;
        if (!stat.isFile() || stat.nlink!==1 || fs.realpathSync(file)!==file ||
            (!name.startsWith('index.db') && stat.size>256*1024)) {
            throw new Error('Compact context requires ordinary, single-link .framer state files within the size limit.');
        }
        return name.startsWith('index.db') ? name : [name,stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs];
    }));
}

export async function runExplain(
    repoRoot: string,
    task: string,
    options?: {
        json?: boolean;
        handoff?: boolean;
        modelContext?: boolean;
        localModel?: string;
        contextBudget?: string;
        outputReserve?: string;
        exportContext?: string;
        chatledgerSnapshot?: string;
        chatledgerProject?: string;
        desiredBehavior?: string;
        requirement?: string[];
        constraint?: string[];
        nonGoal?: string[];
        acceptance?: string[];
    }
) {
    const compact = options?.modelContext || options?.localModel !== undefined;
    if (!compact && (options?.contextBudget || options?.outputReserve || options?.exportContext)) {
        throw new Error('Use --model-context or --local-model when selecting a context budget or export.');
    }
    const contextBudget = Number(options?.contextBudget ?? (options?.localModel === undefined ? 12000 : 4096));
    const outputReserve = Number(options?.outputReserve ?? (options?.localModel === undefined ? 1024 : 512));
    if (options?.localModel !== undefined && (!Number.isSafeInteger(contextBudget) || contextBudget > 4096 ||
        !Number.isSafeInteger(outputReserve) || outputReserve < 1 || outputReserve > 1024)) {
        throw new Error('Local inference supports at most 4096 context tokens and a 1–1024 token output reserve.');
    }
    const stateAtStart = compact ? inspectCompactState(repoRoot) : undefined;
    const engine = new ExplainEngine(repoRoot);
    const authoritativeSpec: AuthoritativeTaskInput | undefined =
        options?.desiredBehavior ||
        options?.requirement?.length ||
        options?.constraint?.length ||
        options?.nonGoal?.length ||
        options?.acceptance?.length
            ? {
                  desiredBehavior: options.desiredBehavior,
                  explicitRequirements: options.requirement,
                  explicitConstraints: options.constraint,
                  explicitNonGoals: options.nonGoal,
                  authoritativeAcceptanceCriteria: options.acceptance,
              }
            : undefined;

    const chatLedgerSnapshot = options?.chatledgerProject !== undefined
        ? await fetchChatLedgerContext(options.chatledgerProject)
        : options?.chatledgerSnapshot === undefined
            ? undefined
            : readChatLedgerSnapshotFile(options.chatledgerSnapshot);
    const result = engine.explain(task, { authoritativeSpec, chatLedgerSnapshot });

    if (compact) {
        if (inspectCompactState(repoRoot)!==stateAtStart) {
            throw new Error('Repository state changed while preparing model context. Retrieve context again.');
        }
        // Keep the digest field width fixed so binding reviewed source bytes does not change the wire budget.
        const context = buildModelContext(result, {maxInputTokens:contextBudget,reserveOutputTokens:outputReserve,
            sourceRevision:'0'.repeat(64)});
        const ranges = context.repositoryFacts.sourceRanges;
        const paths = [...new Set(ranges.map(range=>range.filePath))];
        const manifest = paths.length ? captureSources(repoRoot,paths) : createSourceManifest([]);
        const currentLines = new Map(manifest.files.map(file=>
            [file.path,Buffer.from(file.contentBase64,'base64').toString('utf8').split('\n')]));
        if (ranges.some(range=>currentLines.get(range.filePath)?.slice(range.startLine-1,range.endLine).join('\n')!==range.content)) {
            throw new Error('A source excerpt changed while preparing model context. Retrieve context again.');
        }
        if (options?.localModel !== undefined && paths.length===0 && result.rankedFiles.length>0) {
            throw new Error('No current source excerpt fits the local model context. Narrow the request or reduce the output reserve.');
        }
        context.provenance.sourceRevision=manifest.sha256;
        const prompt = JSON.stringify(context);
        if (options?.exportContext) {
            const output = path.resolve(options.exportContext);
            fs.writeFileSync(output,prompt,{flag:'wx',mode:0o600});
            console.error(`Saved model context to ${output} (${Buffer.byteLength(prompt)} bytes, ${ranges.length} source ranges, ${context.omitted.sourceRanges} omitted).`);
        }
        if (options?.localModel === undefined) {
            if (!options?.exportContext) process.stdout.write(prompt+'\n');
            return;
        }
        const provider = new OllamaProvider({
            port: Number(process.env.FRAMER_OLLAMA_PORT ?? 11434),
            cloudDisabledAttested: process.env.FRAMER_OLLAMA_NO_CLOUD === '1',
        });
        const controller = new AbortController();
        const cancel = () => controller.abort();
        process.once('SIGINT',cancel);
        try {
            const inference = await provider.generate({model:options.localModel,prompt,format:'text',
                maxOutputTokens:outputReserve,timeoutMs:120_000,signal:controller.signal});
            console.log(JSON.stringify(inference));
            if (inference.outcome !== 'complete') process.exitCode=1;
        } finally { process.removeListener('SIGINT',cancel); }
        return;
    }
    if (options?.handoff) {
        console.log(JSON.stringify(buildImplementationHandoff(result.implementationPacket), null, 2));
        return;
    }
    if (options?.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }

    const packet = result.implementationPacket;

    console.log('## FRAMER EXPLAIN\n');
    console.log(`## TASK\n${packet.authoritativeTask.rawTask}\n`);

    console.log('## TASK INTERPRETATION');
    console.log(`Concepts: ${result.interpretation.extractedTerms.join(', ') || '(none)'}`);
    if (result.interpretation.matchedSymbols.length > 0) {
        console.log(`Matched Symbols: ${result.interpretation.matchedSymbols.join(', ')}`);
    }
    if (result.interpretation.matchedPaths.length > 0) {
        console.log(`Matched Paths: ${result.interpretation.matchedPaths.join(', ')}`);
    }
    console.log('');

    console.log('## REPOSITORY AREAS');
    if (result.repositoryAreas.length === 0) {
        console.log('None identified.\n');
    } else {
        result.repositoryAreas.forEach((area) => console.log(`- ${area}`));
        console.log('');
    }

    console.log('## ARCHITECTURAL ENTRY POINTS');
    if (result.entryPoints.length === 0) {
        console.log('None identified.\n');
    } else {
        for (const ep of result.entryPoints) {
            console.log(`- ${ep.filePath} [${ep.kind}]: ${ep.reason}`);
        }
        console.log('');
    }

    console.log('## LIKELY IMPLEMENTATION SURFACE (MODIFICATION TARGETS)');
    if (packet.framerAnalysis.primaryModificationSurface.items.length === 0) {
        console.log('No primary modification targets exceeded confidence threshold.\n');
    } else {
        for (const target of packet.framerAnalysis.primaryModificationSurface.items) {
            console.log(`- ${target.filePath}`);
        }
        console.log('');
    }

    console.log('## RANKED RELEVANT FILES');
    const topFiles = result.rankedFiles.slice(0, 10);
    if (topFiles.length === 0) {
        console.log('No relevant files found.\n');
    } else {
        topFiles.forEach((file, idx) => {
            console.log(`${idx + 1}. ${file.filePath} (Score: ${file.score.toFixed(2)})`);
            console.log(`   Roles: ${file.roles.join(', ')}`);
            console.log('   Why:');
            for (const ev of file.evidence) {
                console.log(`     - [${ev.signal}] ${ev.description}`);
            }
            if (file.relevantSymbols.length > 0) {
                const symList = file.relevantSymbols
                    .map((s) => `${s.name} (${s.startLine}-${s.endLine})`)
                    .join(', ');
                console.log(`   Symbols: ${symList}`);
            }
            if (file.relevantRanges.length > 0) {
                const rangeList = file.relevantRanges
                    .map((r) => `${r.startLine}-${r.endLine}`)
                    .join(', ');
                console.log(`   Lines: ${rangeList}`);
            }
            console.log('');
        });
    }

    console.log('## DEPENDENCIES & REVERSE DEPENDENCIES');
    console.log(`Outgoing Local Dependencies: ${result.dependencies.length}`);
    for (const dep of result.dependencies) {
        console.log(
            `  ${dep.fromFile} -> ${dep.resolvedFile} (${dep.importedSymbols.join(', ') || '*'})`
        );
    }
    console.log(`Incoming Reverse Dependencies: ${result.reverseDependencies.length}`);
    for (const rev of result.reverseDependencies) {
        console.log(
            `  ${rev.fromFile} -> ${rev.resolvedFile} (${rev.importedSymbols.join(', ') || '*'})`
        );
    }
    console.log('');

    console.log('## RELATED TESTS');
    if (result.tests.length === 0) {
        console.log('No related tests identified.\n');
    } else {
        for (const t of result.tests) {
            console.log(
                `- ${t.testFile} (${t.relationship} via ${t.importedTargetFiles.join(', ') || 'naming'})`
            );
        }
        console.log('');
    }

    console.log('## IMPLEMENTATION PACKET\n');

    // 1. AUTHORITATIVE_TASK
    console.log('### AUTHORITATIVE TASK');
    console.log(`Task: ${packet.authoritativeTask.rawTask}`);
    console.log(`Completeness: ${packet.authoritativeTask.specificationCompleteness}`);
    if (packet.authoritativeTask.unspecifiedDimensions.length > 0) {
        console.log(
            `Unspecified Dimensions: ${packet.authoritativeTask.unspecifiedDimensions.join(', ')}`
        );
    }
    if (packet.authoritativeTask.desiredBehavior) {
        console.log(`Desired Behavior: ${packet.authoritativeTask.desiredBehavior}`);
    }
    if (packet.authoritativeTask.explicitRequirements?.length) {
        console.log(`Explicit Requirements: ${packet.authoritativeTask.explicitRequirements.join('; ')}`);
    }
    if (packet.authoritativeTask.explicitConstraints?.length) {
        console.log(`Explicit Constraints: ${packet.authoritativeTask.explicitConstraints.join('; ')}`);
    }
    if (packet.authoritativeTask.explicitNonGoals?.length) {
        console.log(`Explicit Non-Goals: ${packet.authoritativeTask.explicitNonGoals.join('; ')}`);
    }
    console.log(
        `Authoritative Acceptance Criteria [${packet.authoritativeTask.authoritativeAcceptanceCriteria.status}]: ${
            packet.authoritativeTask.authoritativeAcceptanceCriteria.items.join('; ') || 'None specified'
        }\n`
    );

    // 2. PERSISTENT_PROJECT_STATE
    console.log('### PERSISTENT PROJECT STATE');
    console.log(
        `Available State Files [${packet.persistentProjectState.availableStateFiles.status}]: ${
            packet.persistentProjectState.availableStateFiles.items.join(', ') || 'None'
        }`
    );
    console.log(
        `Relevant Decisions [${packet.persistentProjectState.relevantDecisions.status}]:`
    );
    if (packet.persistentProjectState.relevantDecisions.items.length === 0) {
        console.log(
            `  ${packet.persistentProjectState.relevantDecisions.note || 'None'}\n`
        );
    } else {
        for (const dec of packet.persistentProjectState.relevantDecisions.items) {
            console.log(`  - [${dec.idOrHeading}] ${dec.decisionText}`);
        }
        console.log('');
    }

    const chatLedger = packet.persistentProjectState.chatLedger;
    if (chatLedger) {
        console.log('#### ChatLedger snapshot');
        console.log(`Project: ${JSON.stringify(chatLedger.project.name)} (${chatLedger.project.id})`);
        console.log(`Captured: ${chatLedger.capturedAt}`);
        console.log(`Tasks [${chatLedger.tasks.status}]: ${chatLedger.tasks.items.length}`);
        for (const task of chatLedger.tasks.items) {
            console.log(`  - [${task.status}] ${JSON.stringify(task.title)} (${task.id})`);
        }
        console.log('');
    }

    // 3. FRAMER_ANALYSIS
    console.log('### FRAMER ANALYSIS: PRIMARY MODIFICATION SURFACE');
    if (packet.framerAnalysis.primaryModificationSurface.items.length === 0) {
        console.log('None.\n');
    } else {
        for (const pt of packet.framerAnalysis.primaryModificationSurface.items) {
            const syms = pt.candidateSymbols
                .map((s) => `${s.name} (${s.kind}, lines ${s.startLine}-${s.endLine})`)
                .join(', ');
            console.log(`#### ${pt.filePath} [Rank #${pt.confidenceRank}]`);
            if (syms) console.log(`  Candidate Symbols: ${syms}`);
            printCodeRanges(pt.orientationExcerpts);
        }
        console.log('');
    }

    if (
        packet.framerAnalysis.structuralPeers &&
        packet.framerAnalysis.structuralPeers.items.length > 0
    ) {
        console.log('### FRAMER ANALYSIS: STRUCTURAL PEERS');
        for (const peer of packet.framerAnalysis.structuralPeers.items) {
            const syms = peer.relevantSymbols
                .map((s) => `${s.name} (${s.kind}, lines ${s.startLine}-${s.endLine})`)
                .join(', ');
            console.log(`#### ${peer.filePath} (${peer.rationale})`);
            if (syms) console.log(`  Symbols: ${syms}`);
            printCodeRanges(peer.patternExcerpts);
        }
        console.log('');
    }

    console.log(
        `### FRAMER ANALYSIS: ARCHITECTURE DISCREPANCIES [${packet.framerAnalysis.architectureDiscrepancies.status}]`
    );
    if (packet.framerAnalysis.architectureDiscrepancies.items.length === 0) {
        console.log(
            `${packet.framerAnalysis.architectureDiscrepancies.note || 'No discrepancies detected.'}\n`
        );
    } else {
        for (const disc of packet.framerAnalysis.architectureDiscrepancies.items) {
            console.log(
                `- [${disc.authoritativeSource}] Rule: "${disc.authoritativeRule}" vs Observed: ${disc.observedFact}`
            );
        }
        console.log('');
    }

    // 4. REPOSITORY_FACTS
    console.log('### REPOSITORY FACTS: DEPENDENCY CONTRACTS');
    if (packet.repositoryFacts.dependencyContracts.items.length === 0) {
        console.log('None.\n');
    } else {
        for (const dep of packet.repositoryFacts.dependencyContracts.items) {
            const syms = dep.providedSymbols
                .map((s) => `${s.name} (${s.kind}, lines ${s.startLine}-${s.endLine})`)
                .join(', ');
            console.log(`#### ${dep.filePath} (Imported by: ${dep.importedBy.join(', ')})`);
            if (syms) console.log(`  Provided Symbols: ${syms}`);
            printCodeRanges(dep.contractExcerpts);
        }
        console.log('');
    }

    console.log('### REPOSITORY FACTS: CALLERS & ENTRY TOPOLOGY');
    if (packet.repositoryFacts.callerAndEntryTopology.items.length === 0) {
        console.log('None.\n');
    } else {
        for (const caller of packet.repositoryFacts.callerAndEntryTopology.items) {
            const tag = caller.isArchitecturalEntryPoint
                ? `ENTRY_POINT:${caller.entryPointKind ?? 'boundary'}`
                : 'REVERSE_DEPENDENCY';
            console.log(`#### ${caller.filePath} [${tag}]`);
            if (caller.enclosingCallerSymbols.length > 0) {
                console.log(
                    `  Enclosing Caller Symbols: ${caller.enclosingCallerSymbols.join(', ')}`
                );
            }
            printCodeRanges(caller.callSiteExcerpts);
        }
        console.log('');
    }

    console.log('### REPOSITORY FACTS: STRUCTURAL VERIFICATION');
    if (packet.repositoryFacts.structuralVerification.relatedTests.items.length === 0) {
        console.log('Related Tests: None.\n');
    } else {
        for (const test of packet.repositoryFacts.structuralVerification.relatedTests.items) {
            console.log(`#### ${test.testFile} [${test.relationship}]`);
            printCodeRanges(test.assertionExcerpts);
        }
        console.log('');
    }

    console.log('Verification Commands:');
    if (packet.repositoryFacts.structuralVerification.verificationCommands.items.length === 0) {
        console.log('  None.\n');
    } else {
        for (const cmd of packet.repositoryFacts.structuralVerification.verificationCommands.items) {
            console.log(`  - ${cmd}`);
        }
        console.log('');
    }

    // 5. DIAGNOSTIC_TELEMETRY
    const budget = packet.diagnosticTelemetry?.budgetInfo ?? packet.budgetInfo;
    console.log('## CONTEXT BUDGET');
    console.log(`State: ${budget.stateTokens} tokens`);
    console.log(`Code:  ${budget.codeTokens} tokens`);
    console.log(`Total: ${budget.totalTokens} / ${budget.budgetTokens} tokens`);
}
