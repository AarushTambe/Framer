import path from 'node:path';
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readPublicSource, searchPublicCode } from '../core/retrieval/fts5';
import { ContextEngine, type ContextRequest } from '../core/context/engine';
import { getProjectState } from '../core/state/index';
import { readContextFile } from '../v2/runtime/source-manifest';
import { createLinkedStateReader, type LinkedContextScope } from '../core/context/linked-state';

function requiredText(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
        throw new Error('Supply a nonempty string of at most 4096 characters.');
    }
    return value;
}

export function registerMcpTools(server: Server, repoRoot: string, linkedContext = false, expected?: LinkedContextScope) {
    const linkedState = linkedContext ? createLinkedStateReader(repoRoot, expected) : undefined;
    const readMetadata = (relative: string) => readContextFile(repoRoot, relative);
    const retriever = { search: (query: string) => searchPublicCode(repoRoot, query) };
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: [
                {
                    name: "get_project_state",
                    description: "Returns tracked project documentation and fresh ChatLedger context when linked context is enabled.",
                    inputSchema: { type: "object", properties: {} }
                },
                {
                    name: "search_codebase",
                    description: "Locally searches the codebase using FTS5",
                    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
                },
                {
                    name: "get_file",
                    description: "Reads one bounded public source file with an optional line range.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            path: { type: "string" },
                            start_line: { type: "number" },
                            end_line: { type: "number" }
                        },
                        required: ["path"]
                    }
                },
                {
                    name: "generate_context",
                    description: "Builds repository context, including linked ChatLedger knowledge, within an estimated total budget. Provider usage is measured separately.",
                    inputSchema: {
                        type: "object", required: ["task"],
                        properties: {
                            task: { type: "string" },
                            budget_tokens: { type: "integer", minimum: 1, maximum: 131072 },
                            reserve_output_tokens: { type: "integer", minimum: 0, maximum: 131072 },
                            model_profile: { type: "string", description: "balanced, conservative, or a workspace tokenProfiles name" },
                            prompt_overhead_tokens: { type: "integer", minimum: 0, maximum: 131072 },
                            tool_overhead_tokens: { type: "integer", minimum: 0, maximum: 131072 },
                        }
                    }
                }
            ]
        };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        try {
            if (name === "get_project_state") {
                const text = [await linkedState?.(), getProjectState(repoRoot, readMetadata)].filter(Boolean).join('\n\n');
                return { content: [{ type: "text", text }] };
            }

            if (name === "search_codebase") {
                const results = retriever.search(requiredText(args?.query));
                return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
            }

            if (name === "get_file") {
                const requested = args?.path;
                if (typeof requested !== 'string' || !requested || requested.includes('\0')) throw new Error('Select one public source path.');
                const relative = path.isAbsolute(requested)
                    ? path.relative(path.resolve(repoRoot), requested).split(path.sep).join('/') : requested.split(path.sep).join('/');
                const {start_line:start,end_line:end} = args ?? {};
                if ((start!==undefined || end!==undefined) &&
                    (typeof start!=='number' || typeof end!=='number' || !Number.isSafeInteger(start) ||
                        !Number.isSafeInteger(end) || start<1 || end<start)) throw new Error('Select an ordered positive line range.');
                let content: string;
                try {
                    content = readPublicSource(repoRoot, relative);
                } catch {
                    throw new Error('The requested public UTF-8 source file is unavailable.');
                }
                if (typeof start==='number' && typeof end==='number') {
                    content = content.split('\n').slice(start-1,end).join('\n');
                }
                return { content: [{ type: "text", text: content }] };
            }

            if (name === "generate_context") {
                const engine = new ContextEngine(repoRoot, retriever);
                const request: Readonly<ContextRequest> = {
                    budgetTokens: args?.budget_tokens as number | undefined,
                    reserveOutputTokens: args?.reserve_output_tokens as number | undefined,
                    modelProfile: args?.model_profile as string | undefined,
                    promptOverheadTokens: args?.prompt_overhead_tokens as number | undefined,
                    toolOverheadTokens: args?.tool_overhead_tokens as number | undefined,
                };
                const ctx = engine.generateContext(requiredText(args?.task), request, await linkedState?.(), readMetadata);
                return { content: [{ type: "text", text: JSON.stringify(ctx) }] };
            }

            throw new Error(`Tool not found: ${name}`);
        } catch (err: any) {
            // MCP handles errors gracefully by returning them in the response payload
            return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
        }
    });
}
