const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');

const runtime = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist'), 'v2/runtime');
const { freezePacket } = require(path.join(runtime, 'packet-seal.js'));
const { approvePlan, reviewPlan, verifyPlanApproval } = require(path.join(runtime, 'plan-approval.js'));

function fixture() {
    const sourceRevision = 'a'.repeat(64);
    const authoritativeTask = {
        rawTask: 'Preserve the public handler',
        specificationCompleteness: 'ARCHITECT_SPECIFIED',
        unspecifiedDimensions: ['desiredBehavior', 'explicitRequirements', 'explicitConstraints', 'explicitNonGoals'],
        authoritativeAcceptanceCriteria: { status: 'POPULATED', items: ['Keep the existing status code'] },
    };
    const packet = freezePacket({ implementationPacket: {
        authoritativeTask, persistentProjectState: {}, repositoryFacts: {}, framerAnalysis: {}, diagnosticTelemetry: {},
    } }, sourceRevision);
    const input = { schemaVersion: 1, packet, proposal: { schemaVersion: 1, diagnosticClaim: 'Unverified assumption', tasks: [
        { id: 'test', summary: 'Test the handler', dependsOn: ['prepare'], acceptanceCriteria: [0] },
        { id: 'prepare', summary: 'Read the source file', dependsOn: [], acceptanceCriteria: [] },
    ] } };
    const trust = { expectedRevision: sourceRevision, expectedSha256: packet.sha256 };
    const review = reviewPlan(input, trust);
    const binding = {
        ...trust, expectedProposalSha256: review.proposalSha256, mode: 'assisted',
        approvalKey: randomBytes(32).toString('hex'), now: 1000,
    };
    return { authoritativeTask, input, review, trust, binding };
}

test('review keeps the sealed criteria separate from the proposed DAG', () => {
    const { authoritativeTask, review, input, trust } = fixture();
    assert.equal(review.status, 'review-required');
    assert.deepEqual(review.authoritativeTask, authoritativeTask);
    assert.deepEqual(review.executionModes, ['fixture', 'assisted']);
    assert.equal(review.framerAnalysis.planProposal.status, 'unverified');
    assert.deepEqual(review.framerAnalysis.planProposal.tasks.map(task => task.id), ['prepare', 'test']);
    assert.deepEqual(review.framerAnalysis.planProposal.diagnosticClaim, { text: 'Unverified assumption', status: 'unverified' });
    assert.equal(reviewPlan({ ...input, proposal: { ...input.proposal } }, trust).proposalSha256, review.proposalSha256);
    assert.throws(() => reviewPlan({
        ...input, proposal: { ...input.proposal, tasks: input.proposal.tasks.map(task => ({ ...task, command: 'unapproved' })) },
    }, trust), /Invalid plan proposal format/);
});

test('approval binds the exact reviewed proposal, packet and allowed mode', () => {
    const { input, binding } = fixture();
    const approval = approvePlan(input, binding);
    assert.equal(approval.mode, 'assisted');
    assert.match(approval.signature, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(approval).includes(binding.approvalKey));
    const result = verifyPlanApproval(input, approval, { ...binding, now: 1001 });
    assert.equal(result.integrity, 'verified');
    assert.equal(result.status, 'approved-for-review-mode');
    assert.equal(result.signature, undefined);
    const changedProposal = { ...input, proposal: { ...input.proposal, tasks: input.proposal.tasks.slice().reverse() } };
    assert.throws(() => verifyPlanApproval(changedProposal, approval, binding), /Reviewed proposal SHA-256 mismatch/);
    assert.throws(() => verifyPlanApproval(changedProposal, approval, {
        ...binding, expectedProposalSha256: reviewPlan(changedProposal, binding).proposalSha256,
    }), /does not match/);
    assert.throws(() => verifyPlanApproval(input, approval, { ...binding, expectedRevision: 'b'.repeat(64) }), /source revision mismatch/);
    assert.throws(() => verifyPlanApproval(input, approval, { ...binding, expectedSha256: 'b'.repeat(64) }), /SHA-256 mismatch/);
    assert.throws(() => verifyPlanApproval(input, approval, { ...binding, mode: 'fixture' }), /does not match/);
    assert.throws(() => approvePlan(input, { ...binding, mode: 'managed' }), /Only fixture and assisted/);
});

test('approval rejects expiry, unsigned metadata, tampering and unauthorized signing keys', () => {
    const { input, binding } = fixture();
    const approval = approvePlan(input, binding);
    assert.throws(() => verifyPlanApproval(input, approval, { ...binding, now: 999 }), /Invalid plan approval/);
    assert.throws(() => verifyPlanApproval(input, approval, { ...binding, now: approval.expiresAt }), /expired/);
    assert.throws(() => verifyPlanApproval(input, { ...approval, issuedAt: 999 }, binding), /does not match/);
    assert.throws(() => verifyPlanApproval(input, { ...approval, expiresAt: approval.expiresAt + 1 }, binding), /does not match/);
    assert.throws(() => verifyPlanApproval(input, { ...approval, unexpected: true }, binding), /does not match/);
    assert.throws(() => verifyPlanApproval(input, { ...approval, signature: '' }, binding), /Invalid plan approval/);
    assert.throws(() => verifyPlanApproval(input, approval, { ...binding, approvalKey: randomBytes(32).toString('hex') }), /does not match/);
    assert.throws(() => approvePlan(input, { ...binding, approvalKey: '' }), /FRAMER_PLAN_APPROVAL_KEY/);
});
