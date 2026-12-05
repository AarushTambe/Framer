const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const test = require('node:test');
const path = require('node:path');

const dist = path.resolve(__dirname, '../dist');
const { buildAcceptanceProposal } = require(path.join(dist, 'v2/runtime/acceptance-proposal.js'));
const { runArchitectProposal, runReviewerAssessment } = require(path.join(dist, 'v2/runtime/role-execution.js'));
const { saveSessionContinuity, readSessionContinuity } = require(path.join(dist, 'v2/runtime/chatledger-handoff.js'));

const sampleContext = {
    framerAnalysis: {
        primaryModificationSurface: { items: [{ filePath: 'src/v2/runtime/workflow-advice.ts' }] },
        recommendedInspectionOrder: [{ filePath: 'src/v2/runtime/fixture-scheduler.ts' }],
    },
};

test('buildAcceptanceProposal validates scope and disjoint oracles and fails closed on gaps', () => {
    const proposal = buildAcceptanceProposal({
        objective: 'Classify leading check requests as inspect',
        modelContext: sampleContext,
        expectedBehavior: 'Leading check requests return intent inspect',
        acceptanceCriteria: ['Return intent inspect for leading check'],
        candidateCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'suggestWorkflow', args: ['Check status', 'auto', 0, []], expected: { intent: 'inspect' } }],
        independentCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'suggestWorkflow', args: ['Check blockers', 'auto', 1, []], expected: { intent: 'inspect' } }],
    });
    assert.deepEqual(proposal.editablePaths, ['src/v2/runtime/workflow-advice.ts']);
    assert.deepEqual(proposal.protectedTestPaths, ['tests/candidate.oracle.json', 'tests/independent.oracle.json']);

    // Fail closed when candidate and independent cases are identical
    assert.throws(() => buildAcceptanceProposal({
        objective: 'Test',
        modelContext: sampleContext,
        expectedBehavior: 'Behave',
        acceptanceCriteria: ['Criterion'],
        candidateCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'suggestWorkflow', args: [], expected: 1 }],
        independentCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'suggestWorkflow', args: [], expected: 1 }],
    }), /must differ/);

    // Fail closed when oracle entry is outside retrieved repository scope
    assert.throws(() => buildAcceptanceProposal({
        objective: 'Test',
        modelContext: sampleContext,
        expectedBehavior: 'Behave',
        acceptanceCriteria: ['Criterion'],
        candidateCases: [{ entry: 'src/unknown.ts', name: 'fn', args: [], expected: 1 }],
        independentCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'fn', args: [], expected: 2 }],
    }), /retrieved repository scope/);
});

test('architect and reviewer roles execute sequentially and reviewer cannot override failed independent verification', async () => {
    const digest = 'a'.repeat(64);
    const architectProvider = {
        generate: async () => ({
            capability: { provider: 'ollama', model: 'fixture:q4', digest, availability: 'verified', dataBoundary: 'local', formats: ['json'] },
            output: JSON.stringify({
                editablePaths: ['src/v2/runtime/workflow-advice.ts'],
                expectedBehavior: 'Check requests map to inspect',
                acceptanceCriteria: ['Return inspect'],
                candidateCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'suggestWorkflow', args: ['Check a', 'auto', 0, []], expected: 1 }],
                independentCases: [{ entry: 'src/v2/runtime/workflow-advice.ts', name: 'suggestWorkflow', args: ['Check b', 'auto', 0, []], expected: 2 }],
            }),
            outcome: 'complete',
            usage: { inputTokens: 100, outputTokens: 50, source: 'provider' },
            elapsedMs: 10,
        }),
    };
    const proposal = await runArchitectProposal({
        provider: architectProvider, model: 'fixture:q4', modelDigest: digest,
        objective: 'Classify leading check requests', modelContext: sampleContext,
    });
    assert.equal(proposal.candidateOracle.cases.length, 1);

    // Reviewer refuses to approve when independentPassed is false without calling model
    const blockedReview = await runReviewerAssessment({
        provider: { generate: async () => { throw new Error('must not call model'); } },
        model: 'fixture:q4', modelDigest: digest, objective: 'Classify',
        reviewedDiffJson: '[]', independentPassed: false,
    });
    assert.equal(blockedReview.advisoryOnly, true);
    assert.equal(blockedReview.approvedByModel, false);

    // Reviewer returns advisoryOnly assessment when independentPassed is true
    const okReview = await runReviewerAssessment({
        provider: {
            generate: async () => ({
                capability: { provider: 'ollama', model: 'fixture:q4', digest, availability: 'verified', dataBoundary: 'local', formats: ['json'] },
                output: JSON.stringify({ approvedByModel: true, summary: 'Matches objective', concerns: [] }),
                outcome: 'complete',
                usage: { inputTokens: 50, outputTokens: 20, source: 'provider' },
                elapsedMs: 10,
            }),
        },
        model: 'fixture:q4', modelDigest: digest, objective: 'Classify',
        reviewedDiffJson: '[{"path":"src/v2/runtime/workflow-advice.ts"}]', independentPassed: true,
    });
    assert.equal(okReview.advisoryOnly, true);
    assert.equal(okReview.approvedByModel, true);
});

test('session continuity persists and reloads ChatLedger linkage metadata safely', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framer-continuity-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.equal(readSessionContinuity(dir), undefined);
    const saved = saveSessionContinuity(dir, {
        workflow: 'dec05-wf-1',
        chatLedgerProject: 'a3000000-0000-4000-8000-000000000001',
        chatLedgerTask: 'a3000000-0000-4000-8000-000000000002',
        graphRevision: 'a'.repeat(64),
        contextSha256: 'b'.repeat(64),
        lastStage: 'prepared',
    });
    const loaded = readSessionContinuity(dir);
    assert.deepEqual(loaded, saved);
});
