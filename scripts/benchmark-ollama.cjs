const path = require('node:path');
const { OllamaProvider } = require(path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'),
    'v2/inference/ollama.js'));

async function main() {
    const model = process.argv[2];
    if (!model || process.env.FRAMER_OLLAMA_NO_CLOUD !== '1') throw new Error('Supply an installed model and attest that the local server has cloud disabled.');
    const provider = new OllamaProvider({ port: Number(process.env.FRAMER_OLLAMA_PORT ?? 11434), cloudDisabledAttested: true });
    const cases = [
        { name: 'structured', prompt: 'Return only JSON object with key status and value ready.', expected: { status: 'ready' } },
        { name: 'reasoning', prompt: 'A task B depends on A. A has failed. Should B execute? Return only JSON with key execute and boolean value.', expected: { execute: false } },
        { name: 'retrieval', prompt: 'Source a.ts parses dates. Source b.ts enforces a write version. Source c.ts renders navigation. Which single source should you inspect for stale write handling? Return JSON with key path and the file name.', expected: { path: 'b.ts' } },
        { name: 'coding', prompt: 'In JavaScript, count > minimum rejects exact equality. The requirement accepts a count equal to the minimum. Replace > with the appropriate operator. Return only JSON with key operator and the operator as a string.', expected: { operator: '>=' } },
    ];
    for (const entry of cases) {
        const result = await provider.generate({ model, prompt: entry.prompt, format: 'json', maxOutputTokens: 128, timeoutMs: 120000 });
        let correct = false;
        if (result.outcome === 'complete') {
            const actual = JSON.parse(result.output);
            const [key] = Object.keys(entry.expected);
            correct = Object.keys(actual).length === 1 && actual[key] === entry.expected[key];
        }
        console.log(JSON.stringify({ case: entry.name, ...result, output: undefined, correct }));
        if (!correct) process.exitCode = 1;
    }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
