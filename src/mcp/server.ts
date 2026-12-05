import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerMcpTools } from "./tools";
import { registerChatLedgerTools } from './chatledger-tools';
import type { LinkedContextScope } from '../core/context/linked-state';

export async function runMcpServer(repoRoot: string, chatledgerProject?: string, linkedContext = false, expected?: LinkedContextScope) {
    if (linkedContext && chatledgerProject !== undefined) {
        throw new Error('Choose either linked context or the project-only ChatLedger tool mode.');
    }
    const server = new Server(
        { name: "framer-mcp", version: "1.0.0" },
        { capabilities: { tools: {} } }
    );

    if (chatledgerProject !== undefined) registerChatLedgerTools(server, repoRoot, chatledgerProject);
    else registerMcpTools(server, repoRoot, linkedContext, expected);

    const transport = new StdioServerTransport();
    await server.connect(transport);
    
    // Diagnostic logging MUST use stderr to preserve stdout for JSON-RPC
    console.error("Framer MCP Server initialized on stdio");
}
