const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { suggestWorkflow } = require(path.join(build, 'v2/runtime/workflow-advice.js'));

test('explicit advisory workflows cannot dispatch even when asked to edit', () => {
    for (const mode of ['explain', 'plan', 'inspect', 'review', 'test', 'resume']) {
        const result = suggestWorkflow('Fix the output now', mode, 2, ['src/render.ts']);
        assert.equal(result.intent, mode);
        assert.equal(result.canDispatch, false);
        assert.deepEqual(result.suggestedRoles,[]);
        assert.deepEqual(result.proposal.tasks.map(task => task.id), [mode]);
        assert.deepEqual(result.proposal.tasks[0].acceptanceCriteria, [0, 1]);
    }
});

test('automatic mode distinguishes a clear scoped edit from advisory, mixed and sensitive requests', () => {
    const files = ['src/render.ts'];
    const change = suggestWorkflow('Please fix the output label', 'auto', 2, files);
    assert.equal(change.intent, 'implement');
    assert.equal(change.canDispatch, true);
    assert.equal(suggestWorkflow('Adjust parseCount input handling', 'auto', 0, files).canDispatch, true);
    assert.deepEqual(change.proposal, { schemaVersion: 1, tasks: [
        {id:'implement',summary:'Implement the reviewed change in the approved editable scope.',
            dependsOn:[],acceptanceCriteria:[]},
        {id:'verify',summary:'Have the operator run the approved checks and report the outcomes.',
            dependsOn:['implement'],acceptanceCriteria:[0, 1]},
    ]});
    for (const [request, expected] of [
        ['Explain and fix the label', 'explain'],
        ['Review the label and then fix it', 'review'],
        ['Run the tests and fix failures', 'test'],
        ['Investigate the misaligned text', 'inspect'],
        ['Fix the label if needed', 'inspect'],
        ['Fix the label without changes', 'inspect'],
        ['Fix the label. Do not make any edits.', 'inspect'],
        ['Change the label only if I approve later.', 'inspect'],
        ['Fix the auth schema', 'inspect'],
        ['The label is hard to read', 'inspect'],
        ['Deploy the edited release', 'inspect'],
    ]) {
        const advisory = suggestWorkflow(request, 'auto', 0, files);
        assert.equal(advisory.intent, expected, request);
        assert.equal(advisory.canDispatch, false, request);
    }
    assert.equal(suggestWorkflow('Fix the rendering bug', 'auto', 0, ['src/authGuard.ts']).canDispatch, false);
    assert.equal(suggestWorkflow('Fix the output','implement',1,files,['No source changes']).canDispatch,false);
    assert.equal(suggestWorkflow('Fix the read-only flag','implement',1,files,['No changes to the public API']).canDispatch,true);
});

test('explicit implementation needs editable scope and suggests independent review for complex work', () => {
    const none = suggestWorkflow('Fix the label', 'implement', 1, []);
    assert.equal(none.intent, 'implement');
    assert.equal(none.canDispatch, false);
    assert.equal(none.proposal.tasks[0].id, 'scope');
    const complex = suggestWorkflow('Update the auth schema', 'implement', 2, ['src/store.ts']);
    assert.equal(complex.canDispatch, true);
    assert.deepEqual(complex.proposal.tasks.map(task => [task.id, task.dependsOn, task.acceptanceCriteria]), [
        ['implement', [], []], ['review', ['implement'], []], ['verify', ['review'], [0, 1]],
    ]);
    assert.equal(JSON.stringify(complex).includes('src/store.ts'), false);
    assert.deepEqual(complex.suggestedRoles,['Developer','Independent reviewer','Operator verification']);
    assert.deepEqual(suggestWorkflow('Fix the label','implement',1,['src/button.tsx']).suggestedRoles,
        ['Frontend developer','Operator verification']);
    assert.deepEqual(suggestWorkflow('Fix a handler','implement',1,['services/api/handler.ts']).suggestedRoles,
        ['Backend developer','Operator verification']);
    assert.deepEqual(suggestWorkflow('Update a migration','implement',1,['migrations/008-example.sql']).suggestedRoles,
        ['Database developer','Independent reviewer','Operator verification']);
});

test('workflow advice rejects invalid modes and values outside the current scope contract', () => {
    for (const mode of [undefined, null, 'managed', 'Implement', {}, []]) {
        assert.throws(() => suggestWorkflow('Change the label', mode, 0, []), /workflow mode/);
    }
    for (const count of [-1, 129, 1.5, '1']) {
        assert.throws(() => suggestWorkflow('Change the label', 'auto', count, []), /bounded/);
    }
    assert.throws(() => suggestWorkflow(' ', 'auto', 0, []), /bounded/);
    assert.throws(() => suggestWorkflow('x'.repeat(2049), 'auto', 0, []), /bounded/);
    assert.throws(() => suggestWorkflow('Change the label', 'auto', 0, Array(65).fill('src/a.ts')), /bounded/);
});
