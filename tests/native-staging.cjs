const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');

const build=process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const load=name=>require(path.join(build,'v2/runtime',name+'.js'));
const {captureSources,verifySourceAbsence}=load('source-manifest');
const {prepareNativeStage}=load('native-staging');
const {integrateSources}=load('manifest-integration');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

function fixture(t,binaryOriginal=false) {
    const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-stage-cli-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const repo=path.join(dir,'repo');
    fs.mkdirSync(repo);
    fs.mkdirSync(path.join(repo,'src'));
    fs.mkdirSync(path.join(repo,'tests'));
    const app='src/app.cjs',logic='src/logic.cjs',created='src/scale.cjs',oracle='tests/protected.cjs';
    const originals=new Map([[app,"module.exports = require('./logic.cjs');\n"],
        [logic,binaryOriginal ? Buffer.from([0x80]) : 'module.exports = n => n * 2;\n'],
        [oracle,"throw new Error('Staging must never execute this protected input');\n"]]);
    for(const [file,content] of originals) fs.writeFileSync(path.join(repo,file),content);
    const paths=[...originals.keys()];
    const original=captureSources(repo,paths);
    const changes={schemaVersion:2,changes:[
        {path:app,expectedBaseSha256:hash(originals.get(app)),content:"module.exports = n => require('./logic.cjs')(n);\n"},
        {path:logic,expectedBaseSha256:hash(originals.get(logic)),content:"module.exports = require('./scale.cjs');\n"},
        {path:created,expectedBaseSha256:null,content:'module.exports = n => n * 3;\n'},
    ]};
    const cli=path.join(build,'cli/index.js');
    const call=(...argv)=>spawnSync(process.execPath,[cli,'develop',...argv],{cwd:repo,encoding:'utf8',timeout:15000});
    const bundleFile=path.join(dir,'review.json');
    const prepareArgs=['prepare','Stage a change from doubling to tripling.',...paths.flatMap(file=>['--source',file]),
        '--allow-edit',app,'--allow-edit',logic,'--protected-test',oracle,'--model','local-fixture:latest',
        '--acceptance','Preserve the app entry point and triple its input','--output',bundleFile];
    const preparation=call(...prepareArgs,'--allow-create',created);
    assert.equal(preparation.status,0,preparation.stderr);
    const report=JSON.parse(preparation.stdout);
    const {sourceRevision,packetSha256,proposalSha256}=report;
    assert.deepEqual(report.scope.expectedAbsentPaths,[created]);
    const expected={sourceRevision,packetSha256,proposalSha256};
    return {dir,repo,app,logic,created,oracle,originals,paths,original,changes,call,bundleFile,
        bundle:JSON.parse(fs.readFileSync(bundleFile,'utf8')),expected,
        binding:['--source-revision',sourceRevision,'--packet-sha256',packetSha256,'--proposal-sha256',proposalSha256]};
}

test('stages two dependent replacements and one expected-absent file with a private diff and untouched checkout',t=>{
    const f=fixture(t);
    const edits=path.join(f.dir,'edits.json'),output=path.join(f.dir,'staged'),payload=JSON.stringify(f.changes);
    fs.writeFileSync(edits,payload,{mode:0o600});
    const args=['stage',f.bundleFile,...f.binding,'--edits',edits,'--output',output];
    const invalid=f.call(...args,'--edits-sha256','a'.repeat(64));
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/artifact SHA-256 mismatch/);
    assert.equal(fs.existsSync(output),false);
    const staged=f.call(...args,'--edits-sha256',hash(payload));
    assert.equal(staged.status,0,staged.stderr);
    const report=JSON.parse(staged.stdout);
    t.after(()=>fs.rmSync(report.workspace,{recursive:true,force:true}));
    assert.equal(report.execution,'blocked-unqualified');
    assert.equal(report.modelCalls,0);
    assert.equal(report.testsRun,0);
    assert.equal(report.originalUnchanged,true);
    assert.deepEqual(report.changes.map(item=>item.path),[f.app,f.logic,f.created]);
    for(const edit of f.changes.changes) assert.equal(fs.readFileSync(path.join(report.workspace,edit.path),'utf8'),edit.content);
    assert.equal(fs.readFileSync(path.join(report.workspace,f.oracle),'utf8'),f.originals.get(f.oracle));
    assert.equal(captureSources(report.workspace,[...f.paths,f.created]).sha256,report.revision);
    assert.equal(captureSources(f.repo,f.paths).sha256,f.original.sha256);
    assert.equal(fs.existsSync(path.join(f.repo,f.created)),false);
    const diff=fs.readFileSync(report.diff,'utf8');
    assert.match(diff,/\+\+\+ b\/src\/app\.cjs/);
    assert.match(diff,/\+\+\+ b\/src\/logic\.cjs/);
    assert.match(diff,/--- \/dev\/null\n\+\+\+ b\/src\/scale\.cjs/);
    const candidate=JSON.parse(fs.readFileSync(report.candidate,'utf8'));
    assert.equal(candidate.schemaVersion,2);
    assert.equal(candidate.revision,report.revision);
    assert.equal(candidate.changes[2].expectedBaseSha256,null);
    assert.throws(()=>integrateSources(candidate,f.original.sha256,candidate.changed.sha256),/unsupported workspace integration format/i);
    assert.match(f.call('review',f.bundleFile,...f.binding).stderr,/does not select the qualified native Podman profile/);
});

test('rejects protected edits, invalid paths, links and stale or conflicting creation state',t=>{
    const f=fixture(t);
    const stage=changes=>prepareNativeStage(f.repo,f.bundle,f.expected,changes);
    for(const denied of [f.oracle,'src/not-approved.cjs','src/SCALE.cjs','src/../scale.cjs','src/NUL.cjs']) {
        const change={path:denied,expectedBaseSha256:null,content:'x'};
        assert.throws(()=>stage({schemaVersion:2,changes:[change]}),/unapproved, protected or duplicate/);
    }
    assert.throws(()=>stage({schemaVersion:2,changes:[f.changes.changes[2],f.changes.changes[2]]}),/duplicate/);
    assert.throws(()=>stage({schemaVersion:2,changes:[{...f.changes.changes[0],expectedBaseSha256:'0'.repeat(64)}]}),/base file SHA-256 mismatch/);
    for(const denied of [f.oracle,'src/APP.cjs','src/../scale.cjs','src/NUL.cjs','missing/scale.cjs']) {
        assert.throws(()=>verifySourceAbsence(f.repo,f.original,[denied]),/collision|safe, explicit|existing captured parent/);
    }
    const staged=stage(f.changes);
    fs.linkSync(path.join(f.repo,f.logic),path.join(f.repo,f.created));
    assert.throws(()=>stage(f.changes),/single-link|already exists/);
    fs.unlinkSync(path.join(f.repo,f.created));
    fs.writeFileSync(path.join(f.repo,'src','SCALE.CJS'),'local work');
    assert.throws(()=>staged.materialize(),/already exists or has a case collision/);
    fs.unlinkSync(path.join(f.repo,'src','SCALE.CJS'));
    fs.appendFileSync(path.join(f.repo,f.oracle),'// new protected bytes\n');
    assert.throws(()=>staged.assertOriginal(),/protected tests changed/);
    assert.equal(fs.existsSync(path.join(f.repo,f.created)),false);
});

test('rejects binary originals before producing a lossy text diff',t=>{
    const f=fixture(t,true);
    assert.throws(()=>prepareNativeStage(f.repo,f.bundle,f.expected,f.changes),/UTF-8 text original/);
    assert.deepEqual(fs.readFileSync(path.join(f.repo,f.logic)),Buffer.from([0x80]));
});
