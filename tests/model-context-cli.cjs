const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const cli=path.resolve(process.env.FRAMER_TEST_BUILD??path.join(__dirname,'../dist'),'cli/index.js');

test('compact explain binds source bytes, preserves authority, and exports without overwriting',t=>{
    const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-compact-cli-'));
    t.after(()=>{
        assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(os.tmpdir()));
        fs.rmSync(root,{recursive:true});
    });
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'src','answer.ts'),'export function answer() {\r\n    return 42;\r\n}\r\n');
    const rawTask='Explain answer in src/answer.ts';
    const run=(...args)=>spawnSync(process.execPath,[cli,'explain',rawTask,...args],{
        cwd:root,encoding:'utf8',timeout:20000,
    });
    const compact=run('--model-context','--acceptance','Preserve the established API');
    assert.equal(compact.status,0,compact.stderr);
    const model=JSON.parse(compact.stdout);
    assert.equal(model.authoritativeTask.rawTask,rawTask);
    assert.deepEqual(model.authoritativeTask.authoritativeAcceptanceCriteria.items,['Preserve the established API']);
    assert.match(model.provenance.sourceRevision,/^[a-f0-9]{64}$/);
    assert.ok(model.repositoryFacts.sourceRanges.some(range=>range.filePath==='src/answer.ts'&&range.content.includes('return 42')));
    assert.equal(model.persistentProjectState.chatLedger,null);
    const file=path.join(root,'handoff.json');
    const exported=run('--model-context','--export-context',file);
    assert.equal(exported.status,0,exported.stderr);
    assert.equal(exported.stdout,'');
    assert.ok(exported.stderr.includes(file));
    const content=fs.readFileSync(file,'utf8');
    assert.equal(JSON.parse(content).budget.inputBytes,Buffer.byteLength(content));
    const duplicate=run('--model-context','--export-context',file);
    assert.equal(duplicate.status,1);
    assert.equal(fs.readFileSync(file,'utf8'),content);
    assert.equal(run('--model-context','--json').status,1);
    assert.equal(run('--handoff').status,0);
    const state=path.join(root,'.framer');
    fs.mkdirSync(state,{recursive:true});
    const origin=path.join(root,'state-unapproved.txt');
    fs.writeFileSync(origin,'Unapproved linked project state marker.');
    fs.linkSync(origin,path.join(state,'project.md'));
    const linked=run('--model-context');
    assert.equal(linked.status,1);
    assert.match(linked.stderr,/single-link/);
    assert.equal(linked.stdout,'');
});
