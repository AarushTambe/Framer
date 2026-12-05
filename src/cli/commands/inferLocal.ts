import { OllamaProvider } from '../../v2/inference/ollama';

export async function inferLocal(model: string, options: { json?: boolean; maxOutput: string; timeout: string }) {
    const provider = new OllamaProvider({
        port: Number(process.env.FRAMER_OLLAMA_PORT ?? 11434),
        cloudDisabledAttested: process.env.FRAMER_OLLAMA_NO_CLOUD === '1',
    });
    if (process.stdin.isTTY) throw new Error('Pipe a prompt to standard input.');
    let bytes = 0;
    const prompt: Buffer[] = [];
    for await (const part of process.stdin) {
        const chunk = Buffer.from(part);
        bytes += chunk.length;
        if (bytes > 8192) throw new Error('Local prompt exceeds 8 KiB.');
        prompt.push(chunk);
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    try {
        const result = await provider.generate({
            model,
            prompt: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(prompt)),
            format: options.json ? 'json' : 'text',
            maxOutputTokens: Number(options.maxOutput),
            timeoutMs: Number(options.timeout),
            signal: controller.signal,
        });
        console.log(JSON.stringify(result));
        if (result.outcome !== 'complete') process.exitCode = 1;
    } finally {
        process.removeListener('SIGINT', cancel);
    }
}
