import http from 'node:http';
import { InferenceError } from './contracts';

const maxRows = 1000;
const maxBytes = 1024 * 1024;
const modelId = /^(?:@cf\/)?[A-Za-z0-9][A-Za-z0-9_.:/+@-]{0,295}$/;
const platformId = /^[a-z][a-z0-9_-]{0,63}$/;
const advertisedParameters = [
    'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop', 'stream',
    'top_k', 'min_p', 'seed', 'presence_penalty', 'frequency_penalty', 'repetition_penalty',
    'logit_bias', 'logprobs', 'top_logprobs', 'response_format', 'reasoning_effort',
    'tools', 'tool_choice', 'parallel_tool_calls',
] as const;

interface DiscoveryOptions {
    token: string;
    port?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    includeProviderMetadata?: boolean;
}

function protocolError(): never {
    throw new InferenceError('protocol', 'FreeLLMAPI returned invalid or oversized discovery metadata.');
}

function record(value: unknown): Record<string,unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) protocolError();
    return value as Record<string,unknown>;
}

function rows(value: unknown) {
    if (!Array.isArray(value) || value.length > maxRows) protocolError();
    return value.map(record);
}

function publicId(value: unknown, pattern: RegExp, token: string) {
    if (typeof value !== 'string' || !pattern.test(value) || value.includes(token)) protocolError();
    return value;
}

function count(value: unknown) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) protocolError();
    return value;
}

function readModels(payload: Record<string,unknown>, token: string) {
    if (payload.object !== 'list') protocolError();
    const seen = new Set<string>();
    return rows(payload.data).flatMap(row => {
        if (row.object !== 'model' || typeof row.available !== 'boolean') protocolError();
        // Virtual routing entries (including named chains and Claude aliases)
        // omit execution_status in the gateway's OpenAI-compatible listing.
        if (!row.available || (row.owned_by === 'freellmapi' && row.execution_status === undefined)) return [];
        const id = publicId(row.id, modelId, token);
        if (seen.has(id)) protocolError();
        seen.add(id);
        const reportedOwner = publicId(row.owned_by, platformId, token);
        const context = row.context_window ?? row.context_length;
        const contextWindow = context === null || context === undefined ? null : count(context);
        const parameters = row.supported_parameters;
        if (parameters !== undefined && (!Array.isArray(parameters) || parameters.length > 64)) protocolError();
        const executionStatus = row.execution_status;
        if (executionStatus !== undefined && executionStatus !== 'ready' && executionStatus !== 'exhausted' &&
            executionStatus !== 'needsKey') protocolError();
        return [{
            id, reportedOwner, contextWindow, reportedStatus: executionStatus ?? 'unknown',
            advertisedParameters: advertisedParameters.filter(parameter => parameters?.includes(parameter)),
            platformHints: [] as string[],
            exactRoute: null, cost: 'unknown' as const, quota: 'unknown' as const, dispatchEligible: false as const,
        }];
    });
}

async function readJson(response: http.IncomingMessage) {
    const contentType = response.headers['content-type'];
    if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType) ||
        (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
        response.destroy();
        protocolError();
    }
    const parts: Buffer[] = [];
    let total = 0;
    for await (const part of response) {
        const bytes = Buffer.from(part);
        total += bytes.length;
        if (total > maxBytes) {
            response.destroy();
            protocolError();
        }
        parts.push(bytes);
    }
    try {
        return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, total))));
    } catch {
        protocolError();
    }
}

/** Inventory from the local gateway. Reported readiness and groups confer no dispatch eligibility. */
export async function discoverFreeLlmApi(options: DiscoveryOptions) {
    const { token, port = 3001, timeoutMs = 5000, signal: caller, includeProviderMetadata = false } = options;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_.-]{16,256}$/.test(token) ||
        !Number.isSafeInteger(port) || port < 1 || port > 65_535 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000 ||
        typeof includeProviderMetadata !== 'boolean') {
        throw new InferenceError('invalid', 'Configure the FreeLLMAPI token privately and use bounded local discovery.');
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;

    function request(path: '/v1/models?available=true' | '/mcp', body?: string) {
        return new Promise<http.IncomingMessage>((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', agent: false, signal,
                headers: {
                    Authorization: 'Bearer ' + token, Accept: 'application/json',
                    ...(body === undefined ? {} : {
                        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
                    }),
                },
            }, resolve);
            req.once('error', reject);
            req.end(body);
        });
    }

    async function getLocalMcpMetadata(name: 'provider_list' | 'list_models', id: number) {
        const response = await request('/mcp', JSON.stringify({
            jsonrpc: '2.0', id, method: 'tools/call',
            params: { name, arguments: name === 'list_models' ? { available_only: true } : {} },
        }));
        if (response.statusCode !== 200) {
            response.destroy();
            if (response.statusCode === 401 || response.statusCode === 403 || response.statusCode === 404) return null;
            throw new InferenceError('unavailable', 'The optional FreeLLMAPI local metadata endpoint was unavailable.');
        }
        const payload = await readJson(response);
        if (payload.jsonrpc !== '2.0' || payload.id !== id || payload.error !== undefined) protocolError();
        const result = record(payload.result);
        if (result.isError === true) protocolError();
        return record(result.structuredContent);
    }

    try {
        const response = await request('/v1/models?available=true');
        if (response.statusCode !== 200) {
            response.destroy();
            throw new InferenceError('unavailable', 'The authenticated FreeLLMAPI model catalogue was unavailable.');
        }
        const models = readModels(await readJson(response), token);
        const base = { schemaVersion: 1 as const, source: 'freellmapi-local-metadata' as const, models };
        if (!includeProviderMetadata) return { ...base, providerMetadata: 'not-requested' as const, configuredProviders: [] };
        const providers = await getLocalMcpMetadata('provider_list', 1);
        if (!providers) return { ...base, providerMetadata: 'unavailable' as const, configuredProviders: [] };
        const memberships = await getLocalMcpMetadata('list_models', 2);
        if (!memberships) return { ...base, providerMetadata: 'unavailable' as const, configuredProviders: [] };

        const byId = new Map(models.map(model => [model.id, model]));
        const memberIds = new Set<string>();
        for (const row of rows(memberships.models)) {
            const id = publicId(row.id, modelId, token);
            if (memberIds.has(id) || !Array.isArray(row.platforms) || row.platforms.length > 64) protocolError();
            memberIds.add(id);
            const model = byId.get(id);
            // A concurrent settings change can leave a model in only one list.
            if (model && row.available === true) {
                model.platformHints = [...new Set(row.platforms.map(platform => publicId(platform, platformId, token)))];
            }
        }
        const seen = new Set<string>();
        const configuredProviders = rows(providers.result).map(row => {
            const platform = publicId(row.platform, platformId, token);
            const enabledKeys = count(row.total_keys);
            if (enabledKeys === 0 || seen.has(platform)) protocolError();
            seen.add(platform);
            return { platform, enabledKeys };
        });
        return { ...base, providerMetadata: 'reported' as const, configuredProviders };
    } catch (error) {
        if (caller?.aborted) throw new InferenceError('cancelled', 'FreeLLMAPI discovery was cancelled.');
        if (timeout.aborted) throw new InferenceError('timeout', 'FreeLLMAPI discovery timed out.');
        if (error instanceof InferenceError) throw error;
        throw new InferenceError('unavailable', 'The local FreeLLMAPI discovery connection failed.');
    }
}
