import { Retriever, SearchResult } from '../retrieval/interface';
import { getConfig } from '../config';
import { getProjectState } from '../state/index';

const maxBudget = 131072;
const profiles = Object.freeze({
    balanced: Object.freeze({bytesPerToken: 4, promptOverheadTokens: 32, toolOverheadTokens: 64}),
    conservative: Object.freeze({bytesPerToken: 3, promptOverheadTokens: 32, toolOverheadTokens: 64}),
});

export interface ContextRequest {
    budgetTokens?: number;
    reserveOutputTokens?: number;
    modelProfile?: string;
    promptOverheadTokens?: number;
    toolOverheadTokens?: number;
}

export interface ContextPackage {
    task: string;
    stateContent: string;
    chunks: SearchResult[];
    budgetInfo: {
        budgetTokens: number;
        stateTokens: number;
        codeTokens: number;
        totalTokens: number;
        modelProfile: string;
        bytesPerToken: number;
        promptOverheadTokens: number;
        toolOverheadTokens: number;
        reservedOutputTokens: number;
        estimatedInputTokens: number;
        estimatedTotalTokens: number;
        estimatedRemainingTokens: number;
        providerUsage: 'not_measured';
        stateTruncated: boolean;
        omittedChunks: number;
        retrieval: 'full_query' | 'identifier_fallback';
    };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

function integer(value: unknown, label: string, minimum: number, maximum = maxBudget) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new Error(label + ' must be an integer from ' + minimum + ' to ' + maximum + '.');
    }
    return value;
}

function fitState(text: string, bytes: number) {
    if (jsonBytes(text) - 2 <= bytes) return text;
    const marker = '\n[State truncated]';
    if (jsonBytes(marker) - 2 > bytes) return '';
    let low = 0;
    let high = text.length;
    const prefix = (length: number) => text.slice(0,length).replace(/[\uD800-\uDBFF]$/, '');
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (jsonBytes(prefix(middle) + marker) - 2 <= bytes) low = middle;
        else high = middle - 1;
    }
    return prefix(low) + marker;
}

export class ContextEngine {
    constructor(private readonly repoRoot: string, private readonly retriever: Retriever) {}

    generateContext(task: string, request: Readonly<ContextRequest> = {}, linkedState?: string, readMetadata?: (relative: string) => string | undefined): ContextPackage {
        if (typeof task !== 'string' || !task.trim() || Buffer.byteLength(task) > 4096) {
            throw new Error('Provide a nonempty task of at most 4096 UTF-8 bytes.');
        }
        const config = getConfig(this.repoRoot, readMetadata);
        const budgetTokens = integer(request.budgetTokens === undefined ? (config.tokenBudget || 12000) : request.budgetTokens,
            'Context budget', 1);
        const modelProfile = request.modelProfile === undefined ? 'balanced' : request.modelProfile;
        if (typeof modelProfile !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(modelProfile)) {
            throw new Error('Provide a valid context model profile name.');
        }
        const registered = config.tokenProfiles;
        const profile = Object.hasOwn(profiles, modelProfile) ? profiles[modelProfile as keyof typeof profiles]
            : registered && Object.hasOwn(registered, modelProfile) ? registered[modelProfile] : undefined;
        if (!profile) throw new Error('Unknown context model profile: ' + modelProfile + '.');
        const bytesPerToken = integer(profile.bytesPerToken, 'Profile bytes per token', 1, 8);
        const promptOverheadTokens = integer(request.promptOverheadTokens === undefined ? profile.promptOverheadTokens :
            request.promptOverheadTokens, 'Prompt overhead', 0);
        const toolOverheadTokens = integer(request.toolOverheadTokens === undefined ? profile.toolOverheadTokens :
            request.toolOverheadTokens, 'Tool overhead', 0);
        const reservedOutputTokens = integer(request.reserveOutputTokens === undefined ? 0 : request.reserveOutputTokens,
            'Reserved output', 0);
        const overhead = promptOverheadTokens + toolOverheadTokens;
        const inputCapacity = (budgetTokens - overhead - reservedOutputTokens) * bytesPerToken;
        // Reserve space for names and worst-case counters before allocating state or code.
        const result: ContextPackage = {
            task, stateContent: '', chunks: [],
            budgetInfo: {
                budgetTokens, stateTokens: budgetTokens, codeTokens: budgetTokens, totalTokens: budgetTokens,
                modelProfile, bytesPerToken, promptOverheadTokens, toolOverheadTokens, reservedOutputTokens,
                estimatedInputTokens: budgetTokens, estimatedTotalTokens: budgetTokens,
                estimatedRemainingTokens: budgetTokens, providerUsage: 'not_measured',
                stateTruncated: false, omittedChunks: 1000, retrieval: 'identifier_fallback',
            },
        };
        const contentCapacity = inputCapacity - jsonBytes(result);
        if (contentCapacity < 0) {
            throw new Error('Budget cannot fit the task, response metadata, prompt and tool overhead, and output reservation.');
        }

        const state = [linkedState, getProjectState(this.repoRoot, readMetadata)].filter(Boolean).join('\n\n');
        result.stateContent = fitState(state, contentCapacity);
        const stateBytes = jsonBytes(result.stateContent) - 2;
        let remaining = contentCapacity - stateBytes;
        let codeBytes = 0;
        let retrieval: ContextPackage['budgetInfo']['retrieval'] = 'full_query';
        let candidates: SearchResult[] = [];
        if (remaining > 0) {
            candidates = this.retriever.search(task, 1000);
            if (!candidates.length) {
                const identifiers = [...new Set(task.match(/[a-zA-Z_]\w*/g) ?? [])]
                    .filter(word => /[a-z0-9][A-Z]|_/.test(word)).slice(0, 3);
                for (const identifier of identifiers) {
                    candidates = this.retriever.search(identifier, 1000);
                    if (candidates.length) {
                        const declaration = new RegExp('\\b(?:function|class|interface|type|const|let|enum|def)\\s+' + identifier + '\\b');
                        candidates = [...candidates].sort((left, right) =>
                            Number(declaration.test(right.content)) - Number(declaration.test(left.content)));
                        retrieval = 'identifier_fallback';
                        break;
                    }
                }
            }
        }
        for (const chunk of candidates) {
            const bytes = jsonBytes(chunk) + Number(result.chunks.length > 0);
            if (bytes > remaining) continue;
            result.chunks.push(chunk);
            remaining -= bytes;
            codeBytes += bytes;
        }

        const info = result.budgetInfo;
        info.stateTokens = Math.ceil(stateBytes / bytesPerToken);
        info.codeTokens = Math.ceil(codeBytes / bytesPerToken);
        info.totalTokens = info.stateTokens + info.codeTokens;
        info.stateTruncated = result.stateContent !== state;
        info.omittedChunks = candidates.length - result.chunks.length;
        info.retrieval = retrieval;
        // Remaining capacity uses the reserved envelope's upper bound, including all metadata digits.
        info.estimatedRemainingTokens = Math.floor(remaining / bytesPerToken);
        // These two fields contribute digits to the serialized envelope.
        for (;;) {
            const measured = Math.ceil(jsonBytes(result) / bytesPerToken) + overhead;
            if (measured === info.estimatedInputTokens && info.estimatedTotalTokens === measured + reservedOutputTokens) break;
            info.estimatedInputTokens = measured;
            info.estimatedTotalTokens = measured + reservedOutputTokens;
        }
        return result;
    }
}
