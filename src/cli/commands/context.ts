import { searchPublicCode } from '../../core/retrieval/fts5';
import { readContextFile } from '../../v2/runtime/source-manifest';
import { ContextEngine, type ContextRequest } from '../../core/context/engine';
import { createLinkedStateReader } from '../../core/context/linked-state';

interface ContextOptions {
    budgetTokens?: string;
    reserveOutputTokens?: string;
    modelProfile?: string;
    promptOverheadTokens?: string;
    toolOverheadTokens?: string;
    linkedChatledgerContext?: boolean;
    json?: boolean;
}

function tokens(value?: string) {
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new Error('Token options must be nonnegative integers.');
    return Number(value);
}

export async function runContext(repoRoot: string, task: string, options: ContextOptions = {}) {
    const retriever = { search: (query: string) => searchPublicCode(repoRoot, query) };
    const engine = new ContextEngine(repoRoot, retriever);
    
    const request: Readonly<ContextRequest> = {
        budgetTokens: tokens(options.budgetTokens),
        reserveOutputTokens: tokens(options.reserveOutputTokens),
        modelProfile: options.modelProfile,
        promptOverheadTokens: tokens(options.promptOverheadTokens),
        toolOverheadTokens: tokens(options.toolOverheadTokens),
    };
    const linkedState = options.linkedChatledgerContext ? await createLinkedStateReader(repoRoot)() : undefined;
    const contextPackage = engine.generateContext(task, request, linkedState, relative => readContextFile(repoRoot, relative));
    if (options.json) {
        console.log(JSON.stringify(contextPackage));
        return;
    }

    console.log("## FRAMER CONTEXT");
    console.log(`## TASK: ${contextPackage.task}\n`);
    console.log("## STATE");
    console.log(contextPackage.stateContent || "No state files found.\n");
    
    console.log("## RELEVANT CODE");
    if (contextPackage.chunks.length === 0) {
        console.log("No relevant code chunks found within budget.");
    } else {
        const grouped = contextPackage.chunks.reduce((acc, chunk) => {
            if (!acc[chunk.path]) acc[chunk.path] = [];
            acc[chunk.path].push(chunk);
            return acc;
        }, {} as Record<string, typeof contextPackage.chunks>);

        for (const [filePath, chunks] of Object.entries(grouped)) {
            console.log(`### ${filePath}`);
            for (const chunk of chunks) {
                console.log(`// Lines ${chunk.startLine} - ${chunk.endLine}`);
                console.log(chunk.content);
                console.log('---');
            }
        }
    }

    console.log("\n## TOKEN BUDGET");
    console.log(`State: ${contextPackage.budgetInfo.stateTokens} tokens`);
    console.log(`Code:  ${contextPackage.budgetInfo.codeTokens} tokens`);
    const info = contextPackage.budgetInfo;
    console.log(`Estimated serialized package: ${info.estimatedInputTokens} input + ${info.reservedOutputTokens} reserved output / ${info.budgetTokens} tokens`);
    console.log(`Estimated remaining capacity: ${info.estimatedRemainingTokens} tokens (${info.modelProfile} profile)`);
}
