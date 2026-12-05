const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { PlanSession } = require(path.join(build, 'v2/runtime/plan-session.js'));

test('explicit advisory workflow cannot approve or dispatch, even with an edit proposal',async t=>{
    const temp=fs.realpathSync(os.tmpdir());
    const root=fs.mkdtempSync(path.join(temp,'framer-advisory-'));
    fs.writeFileSync(path.join(root,'sample.ts'),'export const sample=1;\n');
    const session=new PlanSession(root,['sample.ts'],randomBytes(32).toString('hex'));
    t.after(()=>{session.close();assert.equal(path.dirname(fs.realpathSync(root)),temp);fs.rmSync(root,{recursive:true});});
    const editProposal={schemaVersion:1,tasks:[{id:'edit',summary:'Edit sample',dependsOn:[],acceptanceCriteria:[0]}]};
    const criteria=['Keep the original export'];
    const request='Fix sample.ts';
    const advisory=await session.intake(request,criteria,undefined,{mode:'review',editablePaths:['sample.ts']});
    assert.equal(advisory.workflow.canDispatch,false);
    const review=session.review(advisory.packetSha256,editProposal);
    await assert.rejects(session.approve(advisory.packetSha256,review.proposalSha256,'assisted'),/advisory/);
    await assert.rejects(session.dispatch(advisory.packetSha256,review.proposalSha256,{}),/advisory/);
    const next=await session.intake(request,criteria,undefined,{mode:'implement',editablePaths:['sample.ts']});
    assert.equal(next.workflow.canDispatch,true);
    const selected=session.review(next.packetSha256,next.workflow.proposal);
    const approval=await session.approve(next.packetSha256,selected.proposalSha256,'assisted');
    assert.equal((await session.dispatch(next.packetSha256,selected.proposalSha256,approval)).mode,'assisted');
});

test('assisted dispatch requires a current approval and imports once against trusted source', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'framer-assisted-dispatch-'));
    const file = path.join(root, 'example.ts');
    const source = 'export const example = 1;';
    fs.writeFileSync(file, source);
    const session = new PlanSession(root, ['example.ts'], randomBytes(32).toString('hex'));
    t.after(() => { session.close(); fs.rmSync(root, { recursive: true }); });
    const { packetSha256, sourceRevision } = await session.intake('Verify example', ['Keep example available']);
    const proposal = { schemaVersion: 1, tasks: [
        { id: 'verify', summary: 'Verify the result', acceptanceCriteria: [0], dependsOn: [] },
    ] };
    const { proposalSha256 } = session.review(packetSha256, proposal);
    const approve = mode => session.approve(packetSha256, proposalSha256, mode);
    const dispatch = approval => session.dispatch(packetSha256, proposalSha256, approval);
    await assert.rejects(dispatch(await approve('fixture')), /assisted approval/);
    const approval = await approve('assisted');
    await assert.rejects(dispatch({ ...approval, mode: 'fixture' }), /approval/i);
    fs.writeFileSync(file, source + '\n');
    await assert.rejects(dispatch(approval), /stale/);
    fs.writeFileSync(file, source);
    const attempts = await Promise.allSettled([dispatch(approval), dispatch(approval)]);
    assert.deepEqual(attempts.map(a => a.status).sort(), ['fulfilled', 'rejected']);
    const { runId, bundle } = attempts.find(a => a.status === 'fulfilled').value;
    assert.equal(bundle.review.packet.sha256, packetSha256);
    assert.deepEqual(bundle.approval, approval);
    assert.throws(() => session.review(packetSha256, proposal), /dispatched/);
    await assert.rejects(approve('assisted'), /dispatched/);
    const send = apply => session.withAssistedImport(runId, packetSha256, apply);
    await assert.rejects(session.withAssistedImport('foreign', packetSha256, () => assert.fail()), /Unknown/);
    await assert.rejects(send(() => { throw new Error('invalid contribution'); }), /invalid contribution/);
    fs.writeFileSync(file, source + '\n');
    await assert.rejects(send(() => assert.fail()), /stale/);
    fs.writeFileSync(file, source);
    assert.equal(await send(input => {
        assert.equal(input.baseSha256, sourceRevision);
        assert.equal(input.base.sha256, sourceRevision);
        assert.equal(input.packet.sha256, input.packetSha256);
        return 'verified';
    }), 'verified');
    await assert.rejects(send(() => assert.fail()), /already imported/);
});
