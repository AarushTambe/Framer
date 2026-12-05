const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { QuotaLedger } = require(path.join(build, 'v2/inference/quota.js'));
const { dispatchQualification } = require(path.join(build, 'v2/inference/qualification-dispatch.js'));
const { reviewProviderInventory } = require(path.join(build, 'v2/inference/provider-inventory.js'));

const inventory = { schemaVersion: 1, source: 'freellmapi-local-metadata', providerMetadata: 'not-requested',
    configuredProviders: [], models: [{ id: 'gpt-oss-120b', reportedOwner: 'freellmapi', reportedStatus: 'ready',
        platformHints: [], exactRoute: null, cost: 'unknown', quota: 'unknown', dispatchEligible: false }] };

test('re-imports gateway models as advisory inventory and refuses promoted rows', () => {
    assert.deepEqual(reviewProviderInventory(inventory), { entries: [
        { id: 'gpt-oss-120b', reportedOwner: 'freellmapi', reportedStatus: 'ready', platformHints: [] },
    ], modelCount: 1, providerMetadata: 'not-requested', configuredProviderCount: 0 });
    for (const change of [{ dispatchEligible: true }, { cost: 'verified-zero' }, { exactRoute: 'groq' }, { quota: 39_000_000 }]) {
        assert.throws(() => reviewProviderInventory({ ...inventory, models: [{ ...inventory.models[0], ...change }] }), /Invalid/);
    }
    assert.throws(() => reviewProviderInventory({ ...inventory, models: inventory.models.concat(inventory.models) }), /Invalid/);
});

const request = { id: 'qualification', scopeDigest: 'f'.repeat(64), deterministicAvailable: false, data: 'synthetic',
    format: 'text', taskClass: 'synthetic-qualification', requiredContextTokens: 10, minimumSuccessRate: 1, minimumSamples: 1,
    requiredCapabilities: ['synthetic-text'], inputTokens: 8, outputTokens: 8, verification: { inputTokens: 8, outputTokens: 8 } };

function candidate(routeId, p95Ms = 1, observed = 0) {
    const now = Date.now();
    const window = { provider: 'fixture', account: routeId, start: now - 1000, end: now + 60_000,
        observed, pricing: 'verified-zero' };
    return { routeId, provider: 'fixture', model: routeId, boundary: 'external', availability: 'verified',
        price: 'verified-zero', format: 'text', taskClass: request.taskClass, successRate: 1, p95Ms, samples: 1,
        contextTokens: 256, approvedForPublicData: false, approvedForSyntheticData: true, resource: 'available',
        capabilities: ['synthetic-text'], maxOutputTokens: 8,
        quota: { requests: { ...window, group: 'requests', limit: 2 }, tokens: { ...window, group: 'tokens', limit: 32 } } };
}

test('dispatches one exact allocation, preserves a verification hold, and makes replay inert', async t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const ledger = new QuotaLedger(db);
    let calls = 0;
    const first = { candidate: candidate('first'), envelope: { inputTokens:8, outputTokens:8 }, run: async () => {
        calls++;
        return { platform: 'fixture', model: 'first', outcome: 'passed', usage: { inputTokens: 2, outputTokens: 1 } };
    } };
    assert.equal((await dispatchQualification(request, [first], ledger)).status, 'dispatched');
    assert.equal((await dispatchQualification(request, [first], ledger)).status, 'replay');
    assert.equal(calls, 1);
    assert.deepEqual(db.prepare('SELECT reserved, charged FROM inference_reservations_v1 ORDER BY reserved').all(),
        [{ reserved: 2, charged: null }, { reserved: 32, charged: null }]);
});

test('rejects private scope and unknown quota, and never falls back after an invalid outbound receipt', async t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const ledger = new QuotaLedger(db);
    let attempts = 0;
    const first = { candidate: candidate('first'), envelope: { inputTokens:8, outputTokens:8 }, run: async () => {
        attempts++;
        return { platform: 'another-provider', model: 'first', outcome: 'passed', usage: { inputTokens: 2, outputTokens: 1 } };
    } };
    const alternative = { ...first, candidate: candidate('second', 5), run: async () => assert.fail('Unexpected fallback') };
    await assert.rejects(dispatchQualification({ ...request, data: 'private' }, [first], ledger), /only synthetic/);
    for (const reduced of [{ inputTokens:7 }, { outputTokens:7 }]) {
        assert.equal((await dispatchQualification({ ...request,...reduced }, [first], ledger)).status, 'unavailable');
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM inference_reservations_v1').get().total,0);
    assert.equal((await dispatchQualification(request, [{ ...first, candidate: candidate('unknown', 1, null) }], ledger)).status,
        'unavailable');
    await assert.rejects(dispatchQualification(request, [first, alternative], ledger), /unexpected route or usage/);
    assert.equal((await dispatchQualification(request, [alternative], ledger)).status, 'replay');
    assert.equal(attempts, 1);
});
