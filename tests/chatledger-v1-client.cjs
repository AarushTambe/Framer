const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const client = require(path.join(build, 'core/state/chatledger-live.js'));
const projectId = 'aaaaaaaa-1111-4111-8111-111111111111';
const taskId = 'bbbbbbbb-2222-4222-8222-222222222222';
const otherId = 'cccccccc-3333-4333-8333-333333333333';
const origin = 'http://127.0.0.1:4000';
const fixtureToken = 'a'.repeat(43);
const recordedAt = '2026-12-03T01:02:03.456Z';
const digest = 'e'.repeat(64);
const reviewRevision = 'f'.repeat(64);
const reviewAlgorithm = 'review-context:v2';
const project = { id: projectId, name: 'Fixture', updatedAt: recordedAt };
const task = {
    id: taskId, parentTaskId: null, title: 'Verify API', description: null, acceptanceCriteria: 'All checks pass',
    status: 'Blocked', priority: 'high', version: 2, updatedAt: recordedAt,
};
const context = {
    schemaVersion: 1, source: 'chatledger', provenance: 'canonical', capturedAt: recordedAt, project, task,
    graph: { revision: digest, partial: true, reviewContextRevision: reviewRevision,
        reviewContextAlgorithm: reviewAlgorithm }, parentTask: null, subtasks: [],
    dependencies: { prerequisites: [{ id: otherId, title: 'Prerequisite', status: 'Open', version: 1 }], dependents: [] },
    logicalNodes: [{
        id: otherId, name: 'Source', nodeType: 'file', lifecycleState: 'present', relativePath: 'src/index.ts',
        relationship: 'target', provenance: 'declared',
    }],
    repositoryLinks: [{
        id: otherId, repositoryId: otherId, selectionId: digest, nodeId: 'file:src/index.ts', evidenceNote: 'Source',
        sourceRevision: digest, createdAt: recordedAt, provenance: 'observed',
    }],
    decisions: [{ id: otherId, title: 'Use v1', rationale: null, details: null, taskId: null, updatedAt: recordedAt }],
    recentEvidence: [{
        runId: otherId, mode: 'managed-local-verified', outcome: 'completed', checkpointRevision: digest,
        artifactSha256: digest, sourceSha256: 'b'.repeat(64), candidateSha256: digest,
        testSha256: digest, createdAt: recordedAt,
    }],
    recentActivity: [{ eventType: 'task.updated', occurredAt: recordedAt, payload: { previousVersion: 1 } }],
    blockers: [
        { kind: 'task_status', taskId, message: 'Task canonical status is Blocked.' },
        { kind: 'unfinished_prerequisite', taskId: otherId, message: 'Prerequisite is Open.' },
    ],
    omissions: {
        textTruncated: false, subtasksTruncated: false, prerequisitesTruncated: true, dependentsTruncated: false,
        logicalNodesTruncated: false, repositoryLinksTruncated: false, decisionsTruncated: false,
        evidenceTruncated: false, activityTruncated: false,
    },
};
const capabilities = {
    schemaVersion: 1, apiVersion: 'v1', service: 'chatledger-api', baseUrl: origin + '/framer/v1',
    revisionAlgorithm: 'full-v2', reviewContextAlgorithm: reviewAlgorithm,
    features: {
        projects: true, hierarchy: true, tasks: true, decisions: true, repositoryObservations: true,
        taskRepositoryLinks: true, reconciliation: true, boundedContext: true, graphCheckpoints: true,
        runEvidence: true, reviewContextFreshness: true, activity: true, controlUi: true,
    },
    limits: {
        projectContextBytes: 16384, taskContextBytes: 16384, graphBytes: 131072, graphNodes: 80, graphTasks: 40,
        graphDependencies: 160, checkpointBytes: 131072, reconciliationLimitMax: 50, activityLimitMax: 50,
        controlPageLimitMax: 50,
    },
    deferred: ['ADR-011 run lineage (migration 010)', 'ADR-012 Option B generation counter'],
};

function fixture(t, responses = []) {
    const previous = {
        CHATLEDGER_ORIGIN: process.env.CHATLEDGER_ORIGIN,
        CHATLEDGER_LOCAL_TOKEN: process.env.CHATLEDGER_LOCAL_TOKEN,
    };
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    process.env.CHATLEDGER_ORIGIN = origin;
    process.env.CHATLEDGER_LOCAL_TOKEN = fixtureToken;
    const requests = [];
    t.mock.method(http, 'request', (options, receive) => {
        const request = new EventEmitter();
        request.end = body => {
            requests.push(options);
            const next = responses.shift();
            assert.ok(next, 'Unexpected fixture request');
            assert.equal(body, next.expectedBody);
            assert.equal(options.method, next.expectedBody===undefined?'GET':'POST');
            assert.equal(options.hostname, '127.0.0.1');
            assert.equal(options.headers.Authorization, 'Bearer ' + fixtureToken);
            assert.ok(options.signal instanceof AbortSignal);
            if (next.error) {
                request.emit('error', next.error);
                return;
            }
            const response = Readable.from(next.chunks ?? [Buffer.from(JSON.stringify(next.body))]);
            response.statusCode = next.status ?? 200;
            response.headers = next.headers ?? {};
            receive(response);
        };
        return request;
    });
    return requests;
}

test('validates loopback configuration and capability compatibility without exposing service input', async t => {
    const requests = fixture(t, [
        { body: capabilities },
        { body: { ...capabilities, revisionAlgorithm: fixtureToken } },
        { body: { ...capabilities, features: { ...capabilities.features, tasks: 'true' } } },
        { body: { ...capabilities, baseUrl: 'https://example.invalid/framer/v1' } },
        { body: { schemaVersion: 1, ready: true, missingMigrations: [] } },
    ]);
    delete process.env.CHATLEDGER_ORIGIN;
    assert.equal(client.configuredChatLedgerOrigin(), 'http://127.0.0.1:3002');
    process.env.CHATLEDGER_ORIGIN = origin;
    assert.deepEqual(await client.readChatLedgerCapabilities(), capabilities);
    await assert.rejects(client.readChatLedgerCapabilities(), error => {
        assert.match(error.message, /require API v1 and the full-v2/);
        assert.doesNotMatch(error.message, new RegExp(fixtureToken));
        return true;
    });
    for (let check = 0; check < 2; check++) {
        await assert.rejects(client.readChatLedgerCapabilities(), /invalid v1 read response/);
    }
    await client.assertChatLedgerReady();
    for (const invalid of ['http://localhost:3002', 'https://127.0.0.1:3002', origin + '/', origin + '\n']) {
        process.env.CHATLEDGER_ORIGIN = invalid;
        await assert.rejects(client.listChatLedgerProjects(), /IPv4 loopback origin/);
    }
    assert.equal(requests.length, 5);
    assert.ok(requests.every(request => request.port === 4000));
});

test('retries ambiguous and unavailable delivery with the exact envelope and stops on stale', async t => {
    const {deliverNativeProjectEvidence}=require(path.join(build,'v2/runtime/native-project.js'));
    const binding={schemaVersion:2,origin,projectId,taskId,graphRevision:digest,reviewContextRevision:reviewRevision,
        reviewContextAlgorithm:reviewAlgorithm};
    const evidence={runId:otherId,outcome:'completed',checkpointRevision:digest,artifactSha256:'1'.repeat(64),
        sourceSha256:'2'.repeat(64),candidateSha256:'3'.repeat(64),testSha256:'4'.repeat(64),reviewContextRevision:reviewRevision,
        reviewContextAlgorithm:reviewAlgorithm};
    const payload={...evidence,mode:'managed-local-verified'};
    const expectedBody=JSON.stringify(payload);
    const readiness={body:{schemaVersion:1,ready:true,missingMigrations:[]}};
    const requests=fixture(t,[readiness,{body:capabilities},
        {expectedBody,status:503,body:{error:'Busy'}},
        {expectedBody,error:Object.assign(new Error('Socket closed'),{code:'ECONNRESET'})},
        {expectedBody,body:{...payload,createdAt:recordedAt}},
        readiness,{body:capabilities},{expectedBody,status:409,body:{code:'STALE_GRAPH_CHECKPOINT'}},
        readiness,{body:capabilities},{expectedBody,status:409,body:{code:'STALE_REVIEW_CONTEXT'}},
        readiness,{body:capabilities},{expectedBody,status:409,body:{code:'UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM'}},
        readiness,{body:{...capabilities,features:{...capabilities.features,reviewContextFreshness:false}}},
    ]);
    assert.deepEqual(await deliverNativeProjectEvidence(binding,evidence),{...payload,createdAt:recordedAt});
    await assert.rejects(deliverNativeProjectEvidence(binding,evidence),{disposition:'stale'});
    await assert.rejects(deliverNativeProjectEvidence(binding,evidence),{disposition:'stale'});
    await assert.rejects(deliverNativeProjectEvidence(binding,evidence),{disposition:'incompatible'});
    await assert.rejects(deliverNativeProjectEvidence(binding,evidence),{disposition:'incompatible'});
    await assert.rejects(deliverNativeProjectEvidence(binding,{...evidence,reviewContextRevision:digest}),{disposition:'scope'});
    assert.equal(requests.filter(request=>request.method==='POST').length,6);
});

test('fails closed on canonical omissions and seals the exact current review algorithm', t => {
    fixture(t);
    const {prepareBoundNativeProject,sealNativeProjectPublication,verifyNativeProjectPublication}=
        require(path.join(build,'v2/runtime/native-project.js'));
    const ready={
        ...context,task:{...context.task,status:'Open'},blockers:[],
        omissions:{...context.omissions,prerequisitesTruncated:false},
        decisions:[{...context.decisions[0],status:'accepted'}],
    };
    assert.throws(()=>prepareBoundNativeProject({
        ...ready,omissions:{...ready.omissions,decisionsTruncated:true},
    },otherId),/omitted authoritative task context/);
    const binding=prepareBoundNativeProject(ready,otherId);
    const evidence={runId:otherId,outcome:'completed',checkpointRevision:digest,artifactSha256:'1'.repeat(64),
        sourceSha256:'2'.repeat(64),candidateSha256:'3'.repeat(64),testSha256:'4'.repeat(64)};
    const key='b'.repeat(64);
    const publication=sealNativeProjectPublication(binding,evidence,key);
    assert.deepEqual(verifyNativeProjectPublication(publication,key),{binding,evidence:{
        ...evidence,reviewContextRevision:reviewRevision,reviewContextAlgorithm:reviewAlgorithm,
    }});
    assert.throws(()=>sealNativeProjectPublication(binding,{
        ...evidence,reviewContextAlgorithm:'review-context:v1',
    },key),/does not match/);
});

test('validates offset pages and verifies every task against the requested project', async t => {
    const projects = {
        schemaVersion: 1, items: [{ ...project, description: null, createdAt: recordedAt }],
        total: 3, hasMore: true, nextOffset: 2,
    };
    const tasks = {
        schemaVersion: 1, projectId, items: [{ ...task, projectId, createdAt: recordedAt }],
        total: 1, hasMore: false, nextOffset: null,
    };
    const requests = fixture(t, [
        { body: projects },
        { body: tasks },
        { body: { ...projects, nextOffset: 1 } },
        { body: { ...tasks, items: [{ ...tasks.items[0], projectId: otherId }] } },
        { body: { ...tasks, items: [{ ...tasks.items[0], status: 'Unknown' }] } },
    ]);
    assert.deepEqual(await client.listChatLedgerProjects(1, 1), projects);
    assert.deepEqual(await client.listChatLedgerProjectTasks(projectId.toUpperCase()), tasks);
    await assert.rejects(client.listChatLedgerProjects(1, 1), /invalid v1 read response/);
    await assert.rejects(client.listChatLedgerProjectTasks(projectId), /invalid v1 read response/);
    await assert.rejects(client.listChatLedgerProjectTasks(projectId), /invalid v1 read response/);
    await assert.rejects(client.listChatLedgerProjects(51), /page limit/);
    await assert.rejects(client.listChatLedgerProjectTasks(projectId, 20, 2 ** 53), /page offset/);
    assert.deepEqual(requests.slice(0, 2).map(request => request.path), [
        '/framer/v1/projects?limit=1&offset=1',
        `/framer/v1/projects/${projectId}/tasks?limit=20&offset=0`,
    ]);
    assert.equal(requests.length, 5);
});

test('keeps typed canonical context and omission flags with strict scope and wire bounds', async t => {
    const body = Buffer.from(JSON.stringify({ ...context, extra: 'é'.repeat(8192) }));
    const requests = fixture(t, [
        { body: { ...context, extension: 'ignored' } },
        { body: { ...context, project: { ...project, id: otherId } } },
        { body: { ...context, task: { ...task, id: otherId } } },
        { body: { ...context, omissions: { ...context.omissions, prerequisitesTruncated: null } } },
        { body: { ...context, logicalNodes: Array(11).fill(context.logicalNodes[0]) } },
        { body: { ...context, recentEvidence: [{ ...context.recentEvidence[0], testSha256: null }] } },
        { chunks: [body.subarray(0, 8192), body.subarray(8192)] },
        { chunks: [Buffer.from([0xc0, 0x80])] },
    ]);
    assert.deepEqual(await client.fetchChatLedgerTaskContext(projectId, taskId.toUpperCase()), context);
    for (let check = 0; check < 5; check++) {
        await assert.rejects(client.fetchChatLedgerTaskContext(projectId, taskId), /invalid v1 read response/);
    }
    await assert.rejects(client.fetchChatLedgerTaskContext(projectId, taskId), /exceeds 16 KiB/);
    await assert.rejects(client.fetchChatLedgerTaskContext(projectId, taskId), /invalid UTF-8 JSON|not valid UTF-8 JSON/);
    assert.ok(requests.every(request => request.path === `/framer/v1/projects/${projectId}/tasks/${taskId}/context`));
});

test('preserves cursor and microseconds and rejects malformed or cross-scope activity', async t => {
    const cursor = 'Server_Provided-cursor_1';
    const item = {
        id: otherId, taskId, projectId, entityId: taskId, entityType: 'task',
        eventType: 'task.status_changed', payload: { status: 'Open' }, occurredAt: '2026-12-03T01:02:03.456789Z',
    };
    const first = { items: [item], nextCursor: cursor };
    const requests = fixture(t, [
        { body: first },
        { body: { items: [], nextCursor: null } },
        { body: { items: [{ ...item, taskId: otherId }], nextCursor: null } },
        { body: { items: [{ ...item, projectId: otherId }], nextCursor: null } },
        { body: { items: [{ ...item, occurredAt: recordedAt }], nextCursor: null } },
        { body: { ...first, nextCursor: 'x'.repeat(257) } },
        { body: first },
    ]);
    const options = { taskId, limit: 1 };
    const page = await client.readChatLedgerActivity(projectId, options);
    assert.deepEqual(page, first);
    assert.deepEqual(await client.readChatLedgerActivity(projectId, { ...options, cursor: page.nextCursor }),
        { items: [], nextCursor: null });
    const query = new URL(requests[1].path, origin).searchParams;
    assert.deepEqual(Object.fromEntries(query), { taskId, limit: '1', cursor });
    for (let check = 0; check < 4; check++) {
        await assert.rejects(client.readChatLedgerActivity(projectId, options), /invalid v1 read response/);
    }
    await assert.rejects(client.readChatLedgerActivity(projectId, { ...options, cursor }), /invalid v1 read response/);
    await assert.rejects(client.readChatLedgerActivity(projectId, { cursor: 'x&taskId=other' }), /invalid.*cursor/i);
    assert.equal(requests.length, 7);
});

test('keeps HTTP status and transport errors sanitized and makes no redirect request', async t => {
    const detail = { error: 'Private service detail ' + fixtureToken };
    const requests = fixture(t, [
        { status: 401, body: detail }, { status: 503, body: detail },
        { status: 302, headers: { location: 'https://example.invalid' }, body: detail },
        { error: Object.assign(new Error(detail.error), { code: 'ECONNRESET' }) },
    ]);
    for (const message of [
        'ChatLedger request returned HTTP 401.', 'ChatLedger request returned HTTP 503.',
        'ChatLedger request returned HTTP 302.', 'ChatLedger request to the configured local service failed.',
    ]) {
        await assert.rejects(client.listChatLedgerProjects(), { message });
    }
    assert.equal(requests.length, 4);
});

test('recovers an earlier saved association and verifies observed repository scope after relinking', t => {
    const Database=require('better-sqlite3');
    const {assertChatLedgerRepositoryScope,noteChatLedgerSync,readChatLedgerAssociation,saveChatLedgerAssociation}
        =require(path.join(build,'core/state/chatledger-binding.js'));
    const repo=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-chatledger-binding-'));
    t.after(()=>fs.rmSync(repo,{recursive:true}));
    fs.mkdirSync(path.join(repo,'.framer'));
    const db=new Database(path.join(repo,'.framer','index.db'));
    try {
        db.exec(`CREATE TABLE chatledger_association_v1 (slot INTEGER PRIMARY KEY, origin TEXT,
            project_id TEXT, repository_id TEXT, task_id TEXT, last_sync TEXT)`);
        db.prepare('INSERT INTO chatledger_association_v1 VALUES (1,?,?,?,?,?)').run(origin,projectId,otherId,taskId,recordedAt);
    } finally {db.close();}
    const prior=readChatLedgerAssociation(repo);
    assert.equal(prior.repositoryObserved,0);
    assert.equal(prior.repositoryId,otherId);
    noteChatLedgerSync(repo,prior);
    saveChatLedgerAssociation(repo,{origin,projectId,taskId,repositoryId:otherId,repositoryObserved:true});
    const fresh=readChatLedgerAssociation(repo);
    assert.equal(fresh.repositoryObserved,1);
    assert.throws(()=>assertChatLedgerRepositoryScope(fresh,[]),/link is missing/);
    assert.doesNotThrow(()=>assertChatLedgerRepositoryScope(fresh,[{repositoryId:otherId}]));
});
