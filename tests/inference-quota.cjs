const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { QuotaLedger } = require(path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'),
    'v2/inference/quota.js'));
const { chooseInference, allocateInference } = require(path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'),
    'v2/inference/routing.js'));

test('shared quota holds fail closed, replay safely and account for observed overage', () => {
    const db = new Database(':memory:');
    try {
        const ledger = new QuotaLedger(db);
        const group = { provider: 'fixture', account: 'primary', group: 'shared', start: 100, end: 200,
            limit: 12, observed: 2, pricing: 'verified-zero' };
        assert.equal(ledger.reserve('a', { ...group, pricing: 'unknown' }, 4, 110).reason, 'pricing');
        assert.equal(ledger.reserve('a', { ...group, observed: null }, 4, 110).reason, 'unknown-or-expired-window');
        assert.deepEqual(ledger.reserve('a', { ...group, cooldownUntil: 130 }, 4, 110), { status: 'queued', retryAt: 130 });
        assert.equal(ledger.reserve('a', group, 7, 110).status, 'reserved');
        assert.equal(ledger.reserve('extra', { ...group, end: 201 }, 7, 110).reason, 'overlapping-window');
        assert.equal(ledger.reserve('a', group, 7, 110).status, 'replay');
        assert.throws(() => ledger.reserve('a', group, 6, 110), /identity conflict/);
        assert.equal(ledger.reserve('b', group, 4, 110).status, 'queued');
        assert.deepEqual(ledger.settle('a', 3), { charged: 3, known: true });
        assert.equal(ledger.reserve('b', group, 4, 110).status, 'reserved');
        assert.deepEqual(ledger.settle('b', null), { charged: 4, known: false });
        assert.throws(() => ledger.settle('b', 4), /settlement conflict/);
        assert.equal(ledger.reserve('c', group, 3, 110).status, 'reserved');
        assert.deepEqual(ledger.settle('c', 9), { charged: 9, known: true });
        assert.equal(ledger.reserve('d', group, 1, 110).status, 'queued');
        assert.equal(ledger.reserve('d', { ...group, start: 200, end: 300 }, 1, 200).status, 'reserved');
    } finally { db.close(); }
});

test('routing prefers deterministic and local work, then measures eligible zero-spend public routes', () => {
    const request = { deterministicAvailable: false, data: 'public', format: 'json', taskClass: 'plan',
        requiredContextTokens: 1024, minimumSuccessRate: 0.8, minimumSamples: 5 };
    const local = { provider: 'ollama', model: 'fixture', boundary: 'local', availability: 'verified',
        price: 'verified-zero', format: 'json', taskClass: 'plan', successRate: 0.85, p95Ms: 40, samples: 5,
        contextTokens: 2048, approvedForPublicData: false, resource: 'available' };
    const external = { ...local, provider: 'remote', boundary: 'external', approvedForPublicData: true, successRate: 0.98 };
    assert.equal(chooseInference({ ...request, deterministicAvailable: true }, []).kind, 'deterministic');
    assert.equal(chooseInference(request, [external, local]).provider, 'ollama');
    assert.equal(chooseInference(request, [external]).provider, 'remote');
    assert.equal(chooseInference({ ...request, data: 'private' }, [external]).kind, 'unavailable');
    assert.equal(chooseInference(request, [{ ...external, price: 'unknown' }]).kind, 'unavailable');
    assert.equal(chooseInference(request, [{ ...local, samples: 1 }]).kind, 'unavailable');
    assert.equal(chooseInference(request, [{ ...local, resource: 'queued' }]).kind, 'queued');
});

test('batch quotas reserve every dimension atomically and cannot replay with a different shape', () => {
    const db = new Database(':memory:');
    try {
        const ledger = new QuotaLedger(db);
        const base = { provider: 'fixture', account: 'project', group: 'rpm', start: 100, end: 200,
            limit: 3, observed: 0, pricing: 'verified-zero' };
        const hits = { window: base, units: 1 };
        const tokens = { window: { ...base, group: 'tpm', limit: 5 }, units: 6 };
        assert.equal(ledger.reserveBatch('failed', [hits, tokens], 110).status, 'queued');
        assert.equal(ledger.reserve('all-remaining', base, 3, 110).status, 'reserved');
        ledger.settle('all-remaining', 0);
        const eligible = [{ ...tokens, units: 2 }, hits];
        const applied = ledger.reserveBatch('ok', eligible, 110);
        assert.equal(applied.status, 'reserved');
        assert.equal(ledger.reserveBatch('ok', eligible.slice().reverse(), 110).status, 'replay');
        assert.throws(() => ledger.reserveBatch('ok', [hits], 110), /identity conflict/);
        for (const row of applied.dimensions) ledger.settle(row.id, null);
        const replay = ledger.reserveBatch('ok', eligible, 110);
        assert.deepEqual(replay.dimensions, applied.dimensions.map((entry) => ({ ...entry, pending: false })));
        assert.equal(ledger.reserveBatch('next', [{ ...hits, units: 3 }, { ...tokens, units: 2 }], 110).status, 'queued');
    } finally { db.close(); }
});

const allocationRequest = (overrides = {}) => ({
    id: 'first-stage', scopeDigest: 'b'.repeat(64), deterministicAvailable: false, data: 'synthetic',
    format: 'json', taskClass: 'plan', requiredContextTokens: 6, minimumSuccessRate: 0.8, minimumSamples: 3,
    inputTokens: 5, outputTokens: 3, requiredCapabilities: ['structured-output'], ...overrides,
});
function allocationRoute(routeId, overrides = {}) {
    const quota = { provider: 'upstream', account: 'account', start: 100, end: 200,
        limit: 20, observed: 0, pricing: 'verified-zero' };
    return { routeId, model: routeId, provider: 'gateway', boundary: 'external', availability: 'verified',
        price: 'verified-zero', format: 'json', taskClass: 'plan', successRate: 0.9, p95Ms: 30, samples: 5,
        contextTokens: 20, maxOutputTokens: 8, capabilities: ['structured-output'],
        approvedForPublicData: false, approvedForSyntheticData: true, resource: 'available',
        quota: { requests: { ...quota, group: 'requests' }, tokens: { ...quota, group: 'tokens' } }, ...overrides };
}

test('inference allocation uses measured gates, including distinct synthetic approval and full context', () => {
    const db = new Database(':memory:');
    try {
        const ledger = new QuotaLedger(db);
        const candidate = allocationRoute('approved');
        for (const data of ['public', 'private']) {
            assert.equal(allocateInference(allocationRequest({data}), [candidate], ledger, 110).status,'unavailable');
        }
        for (const unqualified of [
            {approvedForSyntheticData:false},{price:'unknown'},{capabilities:[]},{successRate:0.5},
            {samples:2},{contextTokens:7},{maxOutputTokens:2},{resource:'unknown'},
            {quota:{...candidate.quota,tokens:{...candidate.quota.tokens,observed:null}}},
        ]) {
            assert.equal(allocateInference(allocationRequest(), [{...candidate,...unqualified}], ledger, 110).status,'unavailable');
        }
        assert.equal(allocateInference(allocationRequest({deterministicAvailable:true}), [candidate], ledger, 110).status,'deterministic');
        assert.equal(db.prepare('SELECT COUNT(*) AS total FROM inference_reservations_v1').get().total,0);
        const result=allocateInference(allocationRequest(), [candidate,allocationRoute('local',{boundary:'local',p95Ms:60})], ledger, 110);
        assert.equal(result.status,'reserved');
        assert.equal(result.routeId,'local');
        assert.equal(result.dimensions.length,2);
    } finally { db.close(); }
});

test('allocates one shared route pool, reserves verification atomically and keeps replay bound after restart', t => {
    const parent = fs.realpathSync(os.tmpdir());
    const fixture = fs.mkdtempSync(path.join(parent,'framer-inference-allocation-'));
    const ledgerPath = path.join(fixture,'quota.sqlite');
    let db = new Database(ledgerPath);
    t.after(()=>{
        if (db.open) db.close();
        assert.equal(path.dirname(fs.realpathSync(fixture)),parent);
        fs.rmSync(fixture,{recursive:true});
    });
    let ledger = new QuotaLedger(db);
    const first = allocationRoute('first');
    const alias = allocationRoute('alias');
    const request = allocationRequest({verification:{inputTokens:4,outputTokens:3}});
    const firstResult=allocateInference(request,[first],ledger,110);
    assert.equal(firstResult.status,'reserved');
    assert.deepEqual(db.prepare('SELECT reserved FROM inference_reservations_v1 ORDER BY reserved').all(),[
        {reserved:2},{reserved:15},
    ]);
    assert.deepEqual(allocateInference(allocationRequest({id:'next-stage'}),[alias],ledger,110),{status:'queued',retryAt:200});
    db.close();
    db = new Database(ledgerPath);
    ledger = new QuotaLedger(db);
    const replay=allocateInference(request,[alias],ledger,201);
    assert.equal(replay.status,'replay');
    assert.equal(replay.routeId,'first');
    assert.deepEqual(replay.dimensions,firstResult.dimensions.map(item=>({...item,pending:true})));
    assert.throws(()=>allocateInference({...request,scopeDigest:'c'.repeat(64)},[alias],ledger,201),/identity conflict/);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM inference_reservations_v1').get().total,2);
});

test('allocator advances to an eligible zero-cost route after cooldown without leaking partial holds', () => {
    const db = new Database(':memory:');
    try {
        const ledger = new QuotaLedger(db);
        const blocked = allocationRoute('blocked',{boundary:'local',p95Ms:5});
        const alternative = allocationRoute('alternate');
        blocked.quota.tokens.cooldownUntil=135;
        alternative.quota.requests = {...alternative.quota.requests,account:'alternative'};
        const {tokens,...remainingQuota}=alternative.quota;
        alternative.quota={...remainingQuota,
            inputTokens:{...tokens,account:'alternative',group:'input'},
            outputTokens:{...tokens,account:'alternative',group:'output'}};
        assert.deepEqual(allocateInference(allocationRequest(),[blocked],ledger,110),{status:'queued',retryAt:135});
        assert.equal(db.prepare('SELECT COUNT(*) AS total FROM inference_reservations_v1').get().total,0);
        const result=allocateInference(allocationRequest(),[blocked,alternative],ledger,110);
        assert.equal(result.status,'reserved');
        assert.equal(result.routeId,'alternate');
        assert.equal(result.dimensions.length,3);
        assert.deepEqual(db.prepare('SELECT reserved FROM inference_reservations_v1 ORDER BY reserved').all(),[
            {reserved:1},{reserved:3},{reserved:5},
        ]);
    } finally { db.close(); }
});

test('a stale candidate choice cannot replace the route bound by an earlier reservation', () => {
    const db = new Database(':memory:');
    try {
        const ledger = new QuotaLedger(db);
        const requestDigest = 'a'.repeat(64);
        const id = 'contested-stage';
        const primary = { window:allocationRoute('first').quota.requests, units:1 };
        const other = { window:{...primary.window,account:'different'}, units:1 };
        const winner=ledger.reserveBatch(id,[primary],110,{requestDigest,routeId:'first'});
        const stale=ledger.reserveBatch(id,[other],110,{requestDigest,routeId:'other'});
        assert.deepEqual(stale,{status:'replay',routeId:'first',
            dimensions:winner.dimensions.map(receipt=>({...receipt,pending:true}))});
        assert.equal(db.prepare('SELECT COUNT(*) AS total FROM inference_reservations_v1').get().total,1);
        assert.throws(()=>ledger.reserveBatch(id,[primary],110),/identity conflict/);
    } finally { db.close(); }
});
