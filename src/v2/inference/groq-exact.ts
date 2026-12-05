import type { IncomingMessage, IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import { checkServerIdentity, rootCertificates } from 'node:tls';
import { InferenceError } from './contracts';

export const groqSyntheticRoute = Object.freeze({
    gate: 'groq-gpt-oss-120b-v1',
    platform: 'groq',
    model: 'openai/gpt-oss-120b',
    dataPolicy: 'synthetic-only',
    serviceTier: 'on_demand',
    maxOutputTokens: 128,
    maxAttempts: 1,
} as const);

const hostname = 'api.groq.com';
const marker = 'FRAMER_GROQ_OK';
const requestBody = JSON.stringify({
    model: groqSyntheticRoute.model,
    messages: [{ role: 'user', content: 'Reply with exactly ' + marker + '.' }],
    max_completion_tokens: groqSyntheticRoute.maxOutputTokens,
    service_tier: groqSyntheticRoute.serviceTier,
    reasoning_effort: 'low',
    include_reasoning: false,
    stream: false,
    tool_choice: 'none',
});

function protocolError(message: string): never {
    throw new InferenceError('protocol', message);
}

function record(value: unknown): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        protocolError('Groq returned an unexpected qualification record.');
    }
    return value as Record<string, unknown>;
}

function count(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function reportedToolUse(value: unknown) {
    return value != null && (!Array.isArray(value) || value.length !== 0);
}

function countHeader(value: string | string[] | undefined): number | null {
    return typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : null;
}

function resetSeconds(value: string | string[] | undefined): number | null {
    if (typeof value !== 'string') return null;
    const match = value.match(/^(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6}(?:\.\d{1,9})?)s)?$/);
    if (!match || !value) return null;
    return Math.ceil(Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0));
}

function reportedQuota(headers: IncomingHttpHeaders) {
    return {
        requestsPerDay: countHeader(headers['x-ratelimit-limit-requests']),
        remainingRequestsPerDay: countHeader(headers['x-ratelimit-remaining-requests']),
        requestsResetInSeconds: resetSeconds(headers['x-ratelimit-reset-requests']),
        tokensPerMinute: countHeader(headers['x-ratelimit-limit-tokens']),
        remainingTokensPerMinute: countHeader(headers['x-ratelimit-remaining-tokens']),
        tokensResetInSeconds: resetSeconds(headers['x-ratelimit-reset-tokens']),
        source: 'provider-headers' as const,
    };
}

async function readJson(response: IncomingMessage) {
    const type = response.headers['content-type'];
    const encoding = response.headers['content-encoding'];
    if (typeof type !== 'string' || !/^application\/json(?:\s*;|$)/i.test(type) || (encoding && encoding !== 'identity')) {
        response.destroy();
        protocolError('Groq returned an unsupported qualification content type.');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 64 * 1024) {
            response.destroy();
            protocolError('Groq qualification response exceeded 64 KiB.');
        }
        chunks.push(bytes);
    }
    try {
        return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))));
    } catch {
        protocolError('Groq returned invalid qualification JSON.');
    }
}

/** Qualification only. The operator attests that this dedicated key is from a Free-tier organization. */
export async function qualifyGroqExact(options: {
    apiKey: string;
    freeTierAttested: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
}) {
    const { apiKey, freeTierAttested, timeoutMs = 20_000, signal: caller } = options;
    if (freeTierAttested !== true || typeof apiKey !== 'string' || !/^gsk_[A-Za-z0-9_-]{16,240}$/.test(apiKey) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
        throw new InferenceError('invalid', 'Privately supply the dedicated Groq key and explicitly attest its organization is Free tier.');
    }
    const started = performance.now();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    // A private agent with explicit bundled roots avoids shared proxy and TLS settings.
    const agent = new https.Agent({ ca: [...rootCertificates], keepAlive: false, maxSockets: 1, maxCachedSessions: 0 });
    try {
        signal.throwIfAborted();
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            const request = https.request({
                hostname, port: 443, servername: hostname, method: 'POST', path: '/openai/v1/chat/completions',
                agent, signal, rejectUnauthorized: true, checkServerIdentity, minVersion: 'TLSv1.2',
                headers: {
                    Authorization: 'Bearer ' + apiKey,
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(requestBody),
                },
            }, resolve);
            request.once('error', reject);
            request.end(requestBody);
        });
        const status = response.statusCode ?? 0;
        const quota = reportedQuota(response.headers);
        const evidence = {
            policy: groqSyntheticRoute.gate, platform: groqSyntheticRoute.platform,
            model: groqSyntheticRoute.model, httpStatus: status, quota,
            retryAfterSeconds: status === 429 ? countHeader(response.headers['retry-after']) : null,
        };
        const elapsed = () => Math.round(performance.now() - started);
        if (status !== 200) {
            response.destroy();
            const outcome = status === 429 ? 'rate-limited' : status === 504 ? 'timeout' : 'unavailable';
            return { ...evidence, outcome, elapsedMs: elapsed(), upstreamReportedModel: null,
                usage: { inputTokens: null, outputTokens: null } } as const;
        }
        const payload = await readJson(response);
        if (payload.model !== groqSyntheticRoute.model ||
            (payload.service_tier != null && payload.service_tier !== groqSyntheticRoute.serviceTier) ||
            !Array.isArray(payload.choices) || payload.choices.length !== 1) {
            protocolError('Groq did not report the pinned model, allowed tier and a single completion.');
        }
        const { message, finish_reason: finishReason } = record(payload.choices[0]);
        const completion = record(message);
        if (completion.role !== 'assistant' || reportedToolUse(completion.tool_calls) || completion.function_call != null ||
            reportedToolUse(completion.executed_tools) || typeof completion.content !== 'string' ||
            (finishReason !== 'stop' && finishReason !== 'length')) {
            protocolError('Groq did not report a terminal tool-free text completion.');
        }
        const usage = payload.usage == null ? {} : record(payload.usage);
        const inputTokens = count(usage.prompt_tokens);
        const outputTokens = count(usage.completion_tokens);
        if (outputTokens !== null && outputTokens > groqSyntheticRoute.maxOutputTokens) {
            protocolError('Groq reported usage beyond the requested output limit.');
        }
        const outcome = finishReason === 'length' ? 'truncated' : completion.content.trim() === marker ? 'passed' : 'quality-mismatch';
        return { ...evidence, outcome, elapsedMs: elapsed(), upstreamReportedModel: groqSyntheticRoute.model,
            usage: { inputTokens, outputTokens } } as const;
    } catch (error) {
        if (caller?.aborted) throw new InferenceError('cancelled', 'Groq qualification was cancelled.');
        if (timeout.aborted) throw new InferenceError('timeout', 'Groq qualification timed out.');
        if (error instanceof InferenceError) throw error;
        throw new InferenceError('unavailable', 'The pinned Groq qualification connection failed.');
    } finally {
        agent.destroy();
    }
}
