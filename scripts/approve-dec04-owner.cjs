const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');

const [phase, reviewed, artifacts, evidenceSha, workflow, initialSha, phaseSha] = process.argv.slice(2);
assert(process.argv.length === 9 && reviewed === '--owner-reviewed', 'The owner launcher must authorize one reviewed phase.');
assert(['repair', 'follow-up', 'promote'].includes(phase), 'Unknown approval phase.');
assert(typeof artifacts === 'string' && path.isAbsolute(artifacts), 'Use an absolute artifact directory.');
const ownerKey = fs.readFileSync(0, 'utf8');
assert(typeof ownerKey === 'string' && /^[a-f0-9]{64}$/.test(ownerKey), 'The owner launcher did not supply a signing key.');

const load = createRequire(path.join(process.cwd(), 'package.json'));
const { approvePlan, verifyPlanApproval } = load('./dist/v2/runtime/plan-approval.js');
const { acceptProjectQualification, projectTransportSha256, verifyProjectQualification } = load('./dist/v2/runtime/project-qualification.js');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = (name, expectedSha) => {
    const bytes = fs.readFileSync(path.join(artifacts, name));
    if (expectedSha !== undefined) assert.equal(sha(bytes), expectedSha, name + ' changed after owner review.');
    return JSON.parse(bytes);
};

const initial = read('review-display.json', initialSha);
assert.equal(initial.taskScope.workflow, workflow, 'Prepared workflow differs from the owner-reviewed workflow.');
const profile = read('profile.json');
const qualificationPath = path.join(artifacts, 'project-qualification.json');
if (phase === 'repair' && !fs.existsSync(qualificationPath)) {
    const tap = fs.readFileSync(path.join(artifacts, 'project-qualification.tap'), 'utf8');
    const receipt = acceptProjectQualification({ tap, evidenceSha256: evidenceSha, profile, key: ownerKey });
    assert.equal(receipt.profileSha256, initial.profileSha256);
    assert.equal(receipt.imageDigest, initial.imageDigest);
    fs.writeFileSync(qualificationPath, JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
    console.log('Owner accepted the reviewed native qualification.');
}
const qualification = verifyProjectQualification(read('project-qualification.json'), ownerKey, {
    profileSha256: initial.profileSha256,
    imageDigest: initial.imageDigest,
    transportSha256: projectTransportSha256(profile),
});
assert.equal(qualification.evidenceSha256, evidenceSha, 'Qualification must bind the reviewed evidence.');
const bundle = read('bundle.json');
let approvalKey;
let name;
if (phase === 'promote') {
    const { scope, packetSha256, proposalSha256 } = read('promotion-review.json', phaseSha);
    assert.equal(sha(fs.readFileSync(path.join(artifacts, 'review.json'))), scope.diffSha256);
    assert.equal(scope.baseRevision, initial.sourceRevision);
    assert.equal(packetSha256, initial.taskScope.packetSha256);
    assert.equal(proposalSha256, initial.taskScope.proposalSha256);
    const { promotionApprovalKey } = load('./dist/v2/runtime/worktree-promotion.js');
    approvalKey = promotionApprovalKey(scope, ownerKey);
    name = 'promotion-approval.json';
} else {
    const record = phase === 'repair' ? initial : read('follow-up-review.json', phaseSha);
    assert.equal(record.taskScope.task, phase);
    assert.equal(record.taskScope.workflow, workflow);
    assert.equal(record.taskScope.packetSha256, initial.taskScope.packetSha256);
    assert.equal(record.taskScope.proposalSha256, initial.taskScope.proposalSha256);
    const { workflowTaskApprovalKey } = load('./dist/v2/runtime/workflow-store.js');
    approvalKey = workflowTaskApprovalKey(record.taskScope, record.profileSha256, record.protectedInputsSha256,
        ownerKey, record.executionSha256);
    name = phase === 'repair' ? 'task-approval.json' : 'follow-up-approval.json';
}

const options = {
    expectedRevision: initial.sourceRevision,
    expectedSha256: initial.taskScope.packetSha256,
    expectedProposalSha256: initial.taskScope.proposalSha256,
    mode: 'native-podman',
    allowNativePodman: true,
    approvalKey,
};
try {
    const approval = approvePlan(bundle, options);
    fs.writeFileSync(path.join(artifacts, name), JSON.stringify(approval, null, 2), { flag: 'wx', mode: 0o600 });
    console.log('Owner approval saved: ' + name);
} catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
        verifyPlanApproval(bundle, read(name), options);
    } catch (verificationError) {
        if (verificationError.message.startsWith('Plan approval expired.')) {
            throw new Error('Existing approval expired. Preserve this attempt and use a fresh reviewed workflow.');
        }
        throw verificationError;
    }
    console.log('Existing approval matches the owner-reviewed phase: ' + name);
}
