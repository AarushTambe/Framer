const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { discoverFreeLlmApi } = require(path.join(build, 'v2/inference/freellmapi-discovery.js'));

const token = 'fixture-private-discovery-key';
const grouped = { object: 'model', id: 'gpt-oss-120b', owned_by: 'freellmapi', available: true,
    execution_status: 'ready', supported_parameters: ['stream', 'tools', token], context_window: 65536, name: token,
    price: 0, remaining_tokens: 39000000 };
const single = { object: 'model', id: 'qwen/other:free', owned_by: 'openrouter', available: true,
    execution_status: 'exhausted', context_length: 4096 };
const cloudflare = { ...single, id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', owned_by: 'cloudflare' };
const alias = { object: 'model', id: 'auto:private chain', owned_by: 'freellmapi', available: true };
const list = { object: 'list', data: [grouped, alias, single, cloudflare, { ...single, available: false }] };

async function serverFor(t, handle) {
    const calls = [];
    const server = http.createServer(async (req, res) => {
        const parts = [];
        for await (const part of req) parts.push(part);
        const body = Buffer.concat(parts).toString('utf8');
        calls.push({ method: req.method, url: req.url, body, authorized: req.headers.authorization === 'Bearer ' + token });
        const send = (value, status = 200) =>
            res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
        handle({ res, send, body });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        return new Promise(resolve => server.close(resolve));
    });
    return { calls, options: { token, port: server.address().port, timeoutMs: 1500 } };
}

test('lists only enabled model inventory and does not attest exact routes or budgets', async t => {
    const { calls, options } = await serverFor(t, ({ send }) => send(list));
    const result = await discoverFreeLlmApi(options);
    assert.deepEqual(calls, [{ method: 'GET', url: '/v1/models?available=true', body: '', authorized: true }]);
    assert.deepEqual(result, {
        schemaVersion: 1, source: 'freellmapi-local-metadata',
        models: [
            { id: grouped.id, reportedOwner: 'freellmapi', contextWindow: 65536, reportedStatus: 'ready',
                advertisedParameters: ['stream', 'tools'], platformHints: [],
                exactRoute: null, cost: 'unknown', quota: 'unknown', dispatchEligible: false },
            { id: single.id, reportedOwner: 'openrouter', contextWindow: 4096, reportedStatus: 'exhausted',
                advertisedParameters: [], platformHints: [],
                exactRoute: null, cost: 'unknown', quota: 'unknown', dispatchEligible: false },
            { id: cloudflare.id, reportedOwner: 'cloudflare', contextWindow: 4096, reportedStatus: 'exhausted',
                advertisedParameters: [], platformHints: [],
                exactRoute: null, cost: 'unknown', quota: 'unknown', dispatchEligible: false },
        ],
        providerMetadata: 'not-requested', configuredProviders: [],
    });
    assert.equal(JSON.stringify(result).includes(token), false);
});

test('optionally reads fixed configured-provider metadata and handles a disabled MCP endpoint', async t => {
    let enabled = true;
    const { calls, options } = await serverFor(t, ({ send, body }) => {
        if (!body) { send(list); return; }
        if (!enabled) { send({ error: token }, 403); return; }
        const { id, params } = JSON.parse(body);
        const structuredContent = params.name === 'provider_list' ?
            { result: [{ platform: 'groq', total_keys: 2, credential: token }] } :
            { count: 2, models: [
                { id: grouped.id, available: true, platforms: ['groq', 'openrouter'] },
                { id: cloudflare.id, available: true, platforms: ['cloudflare'] },
            ] };
        send({ jsonrpc: '2.0', id, result: { structuredContent, content: [{ type: 'text', text: token }] } });
    });
    const result = await discoverFreeLlmApi({ ...options, includeProviderMetadata: true });
    assert.equal(result.providerMetadata, 'reported');
    assert.deepEqual(result.configuredProviders, [{ platform: 'groq', enabledKeys: 2 }]);
    assert.deepEqual(result.models[0].platformHints, ['groq', 'openrouter']);
    assert.deepEqual(result.models.find(model => model.id === cloudflare.id).platformHints, ['cloudflare']);
    assert.equal(result.models[0].exactRoute, null);
    assert.equal(JSON.stringify(result).includes(token), false);
    assert.deepEqual(calls.slice(1).map(call => [call.method, call.url, call.authorized, JSON.parse(call.body)]), [
        ['POST', '/mcp', true, { jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'provider_list', arguments: {} } }],
        ['POST', '/mcp', true, { jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'list_models', arguments: { available_only: true } } }],
    ]);
    enabled = false;
    const absent = await discoverFreeLlmApi({ ...options, includeProviderMetadata: true });
    assert.equal(absent.providerMetadata, 'unavailable');
    assert.deepEqual(absent.configuredProviders, []);
    assert.equal(calls.length, 5);
});

test('fails closed on redirects, malformed or oversized replies, and cancellation', async t => {
    let mode;
    const { calls, options } = await serverFor(t, ({ send, res }) => {
        if (mode === 'redirect') { res.writeHead(302, { Location: '/unapproved' }).end(); return; }
        if (mode === 'hang') return;
        if (mode === 'oversized') { send('a'.repeat(1024 * 1024 + 1)); return; }
        if (mode === 'duplicate') { send({ ...list, data: [single, single] }); return; }
        send({ ...list, data: [{ ...single, id: token }] });
    });
    await assert.rejects(discoverFreeLlmApi({ ...options, token: 'bad' }), { code: 'invalid' });
    assert.equal(calls.length, 0);
    mode = 'redirect';
    await assert.rejects(discoverFreeLlmApi(options), { code: 'unavailable' });
    assert.equal(calls.length, 1);
    for (const value of ['oversized', 'duplicate', 'reflected-token']) {
        mode = value;
        await assert.rejects(discoverFreeLlmApi(options), error =>
            error.code === 'protocol' && !error.message.includes(token));
    }
    mode = 'hang';
    await assert.rejects(discoverFreeLlmApi({ ...options, timeoutMs: 30 }), { code: 'timeout' });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(discoverFreeLlmApi({ ...options, signal: controller.signal }), { code: 'cancelled' });
});
