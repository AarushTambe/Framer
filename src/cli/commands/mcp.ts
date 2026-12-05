import { runMcpServer } from '../../mcp/server';

export function runMcp(repoRoot: string, chatledgerProject?: string, linkedContext = false) {
    return runMcpServer(repoRoot, chatledgerProject, linkedContext).catch((err) => {
        console.error("Framer MCP Server crashed:", err);
        process.exit(1);
    });
}
