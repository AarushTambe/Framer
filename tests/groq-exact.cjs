const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { checkServerIdentity, rootCertificates } = require('node:tls');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { groqSyntheticRoute, qualifyGroqExact } = require(path.join(build, 'v2/inference/groq-exact.js'));

const apiKey = 'gsk_fixture-credential-private';
const options = { apiKey, freeTierAttested: true };
const model = 'openai/gpt-oss-120b';
const assistant = { role: 'assistant', content: 'FRAMER_GROQ_OK', tool_calls: [], reasoning: apiKey };
const good = {
    model, service_tier: 'on_demand', choices: [{ finish_reason: 'stop', message: assistant }],
    usage: { prompt_tokens: 20, completion_tokens: 70, total_tokens: 90 },
};
const privateError = new Error('Provider detail: ' + apiKey);

function transport(t, respond) {
    const calls = [];
    t.mock.method(https, 'request', (requestOptions, receive) => {
        const request = new EventEmitter();
        request.end = body => {
            calls.push({ options: requestOptions, body: JSON.parse(body) });
            const send = (statusCode, payload, headers = {}) => {
                const content = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
                const response = Readable.from([content]);
                response.statusCode = statusCode;
                response.headers = { 'content-type': 'application/json', ...headers };
                receive(response);
            };
            respond(send, request, requestOptions.signal);
        };
        return request;
    });
    return calls;
}

test('pins the official TLS authority and sends exactly one bounded synthetic tool-free request', async t => {
    const calls = transport(t, send => send(200, good, {
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': '728',
        'x-ratelimit-reset-requests': '2m59.56s',
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '7920',
        'x-ratelimit-reset-tokens': '7.66s',
    }));
    const result = await qualifyGroqExact(options);
    assert.equal(calls.length, 1);
    const sent = calls[0];
    assert.equal(sent.options.hostname, 'api.groq.com');
    assert.equal(sent.options.servername, 'api.groq.com');
    assert.equal(sent.options.port, 443);
    assert.equal(sent.options.method, 'POST');
    assert.equal(sent.options.path, '/openai/v1/chat/completions');
    assert.equal(sent.options.rejectUnauthorized, true);
    assert.equal(sent.options.checkServerIdentity, checkServerIdentity);
    assert.deepEqual(sent.options.agent.options.ca, [...rootCertificates]);
    assert.equal(sent.options.headers.Authorization, 'Bearer ' + apiKey);
    assert.deepEqual(sent.body, {
        model, messages: [{ role: 'user', content: 'Reply with exactly FRAMER_GROQ_OK.' }],
        max_completion_tokens: groqSyntheticRoute.maxOutputTokens, service_tier: 'on_demand',
        reasoning_effort: 'low', include_reasoning: false, stream: false, tool_choice: 'none',
    });
    assert.equal(result.outcome, 'passed');
    assert.equal(result.upstreamReportedModel, model);
    assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 70 });
    assert.deepEqual(result.quota, {
        requestsPerDay: 1000, remainingRequestsPerDay: 728, requestsResetInSeconds: 180,
        tokensPerMinute: 8000, remainingTokensPerMinute: 7920, tokensResetInSeconds: 8, source: 'provider-headers',
    });
    assert.equal(JSON.stringify(result).includes(apiKey), false);
});

test('refuses invalid key, missing Free-tier attestation, and pre-cancellation before contacting a provider', async t => {
    const calls = transport(t, () => assert.fail('Unexpected provider contact'));
    await assert.rejects(qualifyGroqExact({ ...options, apiKey: 'other-provider-secret' }), { code: 'invalid' });
    await assert.rejects(qualifyGroqExact({ ...options, freeTierAttested: false }), { code: 'invalid' });
    await assert.rejects(qualifyGroqExact({ ...options, timeoutMs: 31_000 }), { code: 'invalid' });
    const controller = new AbortController();
    controller.abort(privateError);
    await assert.rejects(qualifyGroqExact({ ...options, signal: controller.signal }), { code: 'cancelled' });
    assert.equal(calls.length, 0);
});

test('never follows a redirect or retries a rate-limit response and discards upstream error content', async t => {
    let status = 307;
    const calls = transport(t, send => send(status, { detail: apiKey }, {
        location: 'https://unapproved.example', 'retry-after': '30',
        'x-ratelimit-remaining-tokens': apiKey,
    }));
    const redirected = await qualifyGroqExact(options);
    assert.equal(redirected.outcome, 'unavailable');
    assert.equal(redirected.httpStatus, 307);
    assert.equal(calls.length, 1);
    status = 429;
    const limited = await qualifyGroqExact(options);
    assert.equal(limited.outcome, 'rate-limited');
    assert.equal(limited.retryAfterSeconds, 30);
    assert.equal(limited.quota.remainingTokensPerMinute, null);
    assert.equal(JSON.stringify(limited).includes(apiKey), false);
    assert.equal(calls.length, 2);
});

test('rejects mismatched model or tier, tool activity, excess usage and malformed responses', async t => {
    let payload;
    const calls = transport(t, send => send(200, payload));
    const tool = { ...assistant, executed_tools: [{ output: apiKey }] };
    const malformed = [
        { ...good, model: apiKey },
        { ...good, service_tier: 'performance' },
        { ...good, choices: [{ finish_reason: 'stop', message: tool }] },
        { ...good, usage: { completion_tokens: groqSyntheticRoute.maxOutputTokens + 1 } },
        Buffer.alloc(64 * 1024 + 1),
        Buffer.from('{not JSON'),
    ];
    for (const value of malformed) {
        payload = value;
        await assert.rejects(qualifyGroqExact(options), error =>
            error.code === 'protocol' && !error.message.includes(apiKey));
    }
    assert.equal(calls.length, malformed.length);
    payload = { ...good, choices: [{ finish_reason: 'length', message: { ...assistant, content: '' } }] };
    assert.equal((await qualifyGroqExact(options)).outcome, 'truncated');
    payload = { ...good, choices: [{ finish_reason: 'stop', message: { ...assistant, content: apiKey } }] };
    const wrong = await qualifyGroqExact(options);
    assert.equal(wrong.outcome, 'quality-mismatch');
    assert.equal(JSON.stringify(wrong).includes(apiKey), false);
});

test('surfaces timeout, cancellation and socket errors without exposing request credentials', async t => {
    let socketError = false;
    const calls = transport(t, (_send, request, signal) => {
        if (socketError) {
            queueMicrotask(() => request.emit('error', privateError));
            return;
        }
        signal.addEventListener('abort', () => request.emit('error', privateError), { once: true });
    });
    const controller = new AbortController();
    const pending = qualifyGroqExact({ ...options, signal: controller.signal });
    controller.abort(privateError);
    await assert.rejects(pending, error => error.code === 'cancelled' && !error.message.includes(apiKey));
    const keepAlive = setInterval(() => {}, 1000);
    try {
        await assert.rejects(qualifyGroqExact({ ...options, timeoutMs: 20 }), error =>
            error.code === 'timeout' && !error.message.includes(apiKey));
    } finally {
        clearInterval(keepAlive);
    }
    socketError = true;
    await assert.rejects(qualifyGroqExact(options), error =>
        error.code === 'unavailable' && !error.message.includes(apiKey));
    assert.equal(calls.length, 3);
});
