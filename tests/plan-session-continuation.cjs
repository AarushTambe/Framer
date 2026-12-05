const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { PlanSession } = require(path.join(runtime, 'plan-session.js'));
const { AssistedArtifactStore } = require(path.join(runtime, 'assisted-artifacts.js'));
const { captureSources } = require(path.join(runtime, 'source-manifest.js'));

test('durable continuation discovers a scoped run and resumes from stored integrated bytes across restarts', async t => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'framer-session-continuation-'));
    const source = path.join(root, 'source');
    const integrated = path.join(root, 'integrated');
    const filename = 'example.ts';
    const original = 'export const example = 1;\n';
    fs.mkdirSync(source, { mode: 0o700 });
    fs.mkdirSync(integrated, { mode: 0o700 });
    fs.writeFileSync(path.join(source, filename), original);
    fs.writeFileSync(path.join(integrated, filename), 'export const example = 2;\n');
    const candidate = captureSources(integrated, [filename]);
    const approvalKey = randomBytes(32).toString('hex');
    const authorizationKey = randomBytes(32).toString('hex');
    const databasePath = path.join(root, 'assisted.sqlite');
    const open = (ownerId = 'selected-owner') => new PlanSession(source, [filename], approvalKey, undefined, {
        database: new Database(databasePath), artifacts: new AssistedArtifactStore(fs.realpathSync.native(root)),
        authorizationKey, ownerId,
    });
    let session = open();
    t.after(() => {
        session.close();
        assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
        fs.rmSync(root, {recursive:true});
    });
    const criteria = ['Preserve the selected source path'];
    const proposal = {schemaVersion:1,tasks:[{id:'update',summary:'Update example',dependsOn:[],acceptanceCriteria:[0]}]};
    async function dispatch(draft) {
        const {proposalSha256} = session.review(draft.packetSha256,proposal);
        const approval = await session.approve(draft.packetSha256,proposalSha256,'assisted');
        const {runId} = await session.dispatch(draft.packetSha256,proposalSha256,approval);
        return {runId,packetSha256:draft.packetSha256};
    }
    const first = await session.intake('Update the example constant',criteria);
    const previous = await dispatch(first);
    assert.deepEqual(session.latestAssisted(),{...previous,status:'dispatched'});
    await assert.rejects(session.intake('Continue without completed import',criteria,previous),/not eligible/);
    await session.withAssistedImport(previous.runId,previous.packetSha256,
        () => ({sha256:candidate.sha256,integrated:candidate,acceptance:{passed:true}}),candidate);
    session.close();
    session = open('foreign-owner');
    assert.equal(session.latestAssisted(),undefined);
    assert.throws(() => session.recoverAssisted(previous.runId,previous.packetSha256),/Unknown assisted dispatch/);
    session.close();
    session = open();
    assert.deepEqual(session.latestAssisted(),{...previous,status:'imported'});
    assert.equal(session.recoverAssisted(previous.runId,previous.packetSha256).continuationEnabled,true);
    fs.rmSync(path.join(integrated, filename));
    const next = await session.intake('Plan the next change',criteria,previous);
    assert.equal(next.sourceRevision,candidate.sha256);
    const nextRun = await dispatch(next);
    session.close();
    session = open();
    assert.deepEqual(session.latestAssisted(),{...nextRun,status:'dispatched'});
    await session.withAssistedImport(nextRun.runId,nextRun.packetSha256, input => {
        assert.deepEqual(input.base,candidate);
        return {sha256:candidate.sha256,integrated:candidate,acceptance:{passed:false}};
    },candidate);
    assert.equal(session.recoverAssisted(nextRun.runId,nextRun.packetSha256).continuationEnabled,false);
    assert.equal(fs.readFileSync(path.join(source,filename),'utf8'),original);
    fs.writeFileSync(path.join(source,filename),original+'// changed externally\n');
    await assert.rejects(session.intake('Continue from stale root',criteria,previous),/stale/);
    assert.throws(() => session.recoverAssisted(nextRun.runId,nextRun.packetSha256),/stale/);
});
