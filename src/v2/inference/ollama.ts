import http from 'node:http';
import { InferenceError, InferenceProvider, InferenceRequest, InferenceResult, ModelCapability } from './contracts';

function object(value: unknown): Record<string, unknown> {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new InferenceError('protocol', 'Ollama returned an unexpected record.');
}

function decode(text: string): Record<string, unknown> {
    try {
        return object(JSON.parse(text));
    } catch {
        throw new InferenceError('protocol', 'Ollama returned invalid JSON.');
    }
}

async function* readText(response: http.IncomingMessage) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    for await (const chunk of response) {
        bytes += chunk.byteLength;
        if (bytes > 1024 * 1024) throw new InferenceError('protocol', 'Ollama response exceeded one MiB.');
        yield decoder.decode(chunk, { stream: true });
    }
    yield decoder.decode();
}

function tokenCount(value: unknown) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export class OllamaProvider implements InferenceProvider {
    private busy = false;
    private readonly keepAliveSeconds: number;

    constructor(private readonly config: { port: number; cloudDisabledAttested: boolean; keepAliveSeconds?: number }) {
        const keepAlive = config.keepAliveSeconds ?? 0;
        if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535 || !config.cloudDisabledAttested ||
            !Number.isInteger(keepAlive) || keepAlive < 0 || keepAlive > 900) {
            throw new InferenceError('invalid', 'Configure a direct local Ollama port, bounded keep-alive (0–900s), and confirm cloud features are disabled.');
        }
        this.keepAliveSeconds = keepAlive;
    }

    private async request(path: '/api/tags' | '/api/generate', signal: AbortSignal, body?: object) {
        const serialized = body ? JSON.stringify(body) : '';
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1', port: this.config.port, path, agent: false, signal,
                method: body ? 'POST' : 'GET',
                headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(serialized) } : {},
            }, resolve);
            req.once('error', reject);
            req.end(serialized);
        });
        if (response.statusCode !== 200) {
            response.destroy();
            throw new InferenceError('unavailable', 'Ollama did not accept the local request.');
        }
        return response;
    }

    private normalize(error: unknown, timeout: AbortSignal, caller?: AbortSignal): never {
        if (caller?.aborted) throw new InferenceError('cancelled', 'Local inference was cancelled.');
        if (timeout.aborted) throw new InferenceError('timeout', 'Local inference timed out.');
        if (error instanceof InferenceError) throw error;
        throw new InferenceError('unavailable', 'Local Ollama connection or response failed.');
    }

    async discover(caller?: AbortSignal): Promise<ModelCapability[]> {
        const timeout = AbortSignal.timeout(3000);
        try {
            const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
            const response = await this.request('/api/tags', signal);
            let text = '';
            for await (const part of readText(response)) text += part;
            const { models } = decode(text);
            if (!Array.isArray(models)) throw new InferenceError('protocol', 'Ollama did not return a model list.');
            return models.map(object).flatMap(({ name, digest, size, remote_model, remote_host }): ModelCapability[] => {
                if (typeof name !== 'string' || !/^[a-z\d_./:-]{1,150}$/i.test(name) || /(?:cloud|remote)/i.test(name) ||
                    remote_model || remote_host || typeof size !== 'number' || size <= 0 ||
                    typeof digest !== 'string' || !/^[a-f\d]{64}$/.test(digest)) return [];
                return [{ provider: 'ollama', model: name, digest, availability: 'configured', dataBoundary: 'local',
                    formats: ['text', 'json'] }];
            });
        } catch (error) {
            return this.normalize(error, timeout, caller);
        }
    }

    async generate(input: InferenceRequest): Promise<InferenceResult> {
        const contextTokens = input.contextTokens === undefined ? 4096 : input.contextTokens;
        const expanded = contextTokens === 16384;
        if ((contextTokens !== 4096 && !expanded) ||
            (input.expectedModelDigest !== undefined && (typeof input.expectedModelDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedModelDigest))) ||
            !input.prompt.trim() || Buffer.byteLength(input.prompt) > (expanded ? 12000 : 8192) || !['text', 'json'].includes(input.format) ||
            !Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 1 || input.maxOutputTokens > (expanded ? 2048 : 1024) ||
            !Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 120_000) {
            throw new InferenceError('invalid', 'Inference request exceeds the supported input, output or time bounds.');
        }
        if (this.busy) throw new InferenceError('busy', 'A local inference request is already running.');
        this.busy = true;
        const started = performance.now();
        const timeout = AbortSignal.timeout(input.timeoutMs);
        const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
        try {
            const model = (await this.discover(signal)).find((candidate) => candidate.model === input.model);
            if (!model) throw new InferenceError('unavailable', 'The requested model is not available as a local installed model.');
            if(input.expectedModelDigest!==undefined && model.digest!==input.expectedModelDigest) {
                throw new InferenceError('unavailable','The discovered local model differs from its pinned digest.');
            }
            const response = await this.request('/api/generate', signal, {
                model: model.model, prompt: input.prompt, stream: true, keep_alive: this.keepAliveSeconds,
                ...(input.format === 'json' ? { format: input.jsonSchema ?? 'json' } : {}),
                options: { num_predict: input.maxOutputTokens, num_ctx: contextTokens, temperature: 0 },
            });
            let pending = '';
            let output = '';
            let final: Record<string, unknown> | undefined;
            function consume(raw: string) {
                if (!raw.trim()) return;
                const event = decode(raw);
                if (final || event.error || event.model !== model?.model || typeof event.response !== 'string' ||
                    typeof event.done !== 'boolean') throw new InferenceError('protocol', 'Invalid Ollama stream event.');
                output += event.response;
                if (input.format === 'text' && event.response) input.onText?.(event.response);
                if (event.done) final = event;
            }
            for await (const part of readText(response)) {
                const lines = (pending + part).split('\n');
                pending = lines.pop() ?? '';
                lines.forEach(consume);
            }
            consume(pending);
            if (!final) throw new InferenceError('protocol', 'Ollama stream ended before completion.');
            const outcome = final.done_reason === 'stop' ? 'complete' : final.done_reason === 'length' ? 'truncated' : 'unknown';
            if (input.format === 'json' && outcome === 'complete') decode(output);
            return {
                capability: { ...model, availability: 'verified' }, output, outcome,
                usage: { inputTokens: tokenCount(final.prompt_eval_count), outputTokens: tokenCount(final.eval_count), source: 'provider' },
                elapsedMs: Math.round(performance.now() - started),
            };
        } catch (error) {
            return this.normalize(error, timeout, input.signal);
        } finally {
            this.busy = false;
        }
    }
}
