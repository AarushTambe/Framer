const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = path.join(process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist'),'v2/runtime');
const { createCodingWorkspace } = require(path.join(build,'coding-workspace.js'));
const { createSourceManifest, captureSources } = require(path.join(build,'source-manifest.js'));
const { freezePacket } = require(path.join(build,'packet-seal.js'));
const { integrateSources } = require(path.join(build,'manifest-integration.js'));

function fixture(extra = []) {
    const source = 'original\n' + 'é'.repeat(5000) + '\n' + 'trace FIND '.repeat(22) + '\n';
    const rows = [['src/main.js',source],['tests/protected.js','assert expected behavior\n'],
        ['src/opaque.bin',Buffer.from([0xff])],...extra];
    const base = createSourceManifest(rows.map(([relative,content]) => {
        const contents = Buffer.from(content);
        return {path:relative,bytes:contents.length,sha256:createHash('sha256').update(contents).digest('hex'),
            contentBase64:contents.toString('base64')};
    }));
    const implementationPacket = {authoritativeTask:{rawTask:'Change one approved file',specificationCompleteness:'TASK_ONLY',
        unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals','authoritativeAcceptanceCriteria'],
        authoritativeAcceptanceCriteria:{status:'EMPTY_FOUND',items:[]}},
        persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}};
    const packet = freezePacket({implementationPacket},base.sha256);
    const config = {base,baseSha256:base.sha256,packet,packetSha256:packet.sha256,approvedPaths:['src/main.js']};
    return {source,base,config,workspace:createCodingWorkspace(config)};
}

test('limits source reads and search to the explicit verified snapshot', () => {
    const {workspace,config} = fixture(Array.from({length:12},(_,index) => ['test/file'+index+'.txt','one FIND\n']));
    assert.deepEqual(workspace.list().filter(row=>row.writable).map(row=>row.path),['src/main.js']);
    assert.throws(()=>workspace.read('../src/main.js'),/outside the captured/);
    assert.throws(()=>workspace.read('src/Main.js'),/outside the captured/);
    assert.throws(()=>workspace.read('src/opaque.bin'),/UTF-8/);
    assert.throws(()=>workspace.read('src/main.js',0),/Invalid source line/);
    assert.throws(()=>workspace.read('src/main.js',8),/outside the file/);
    const window = workspace.read('src/main.js',2);
    assert.equal(window.endLine,2);
    assert.equal(window.totalLines,4);
    assert.equal(window.truncated,true);
    assert.equal(Buffer.byteLength(window.text),2048);
    assert.equal(window.text.includes('\ufffd'),false);
    const results = workspace.search('FIND');
    assert.equal(results.length,10);
    assert.equal(results[0].path,'src/main.js');
    assert.equal(results[0].line,3);
    assert.equal(Buffer.byteLength(results[0].text),160);
    assert.throws(()=>workspace.search('a\n'),/bounded literal/);
    assert.throws(()=>createCodingWorkspace({...config,approvedPaths:['src/*.js']}),/distinct existing/);
    assert.throws(()=>createCodingWorkspace({...config,approvedPaths:['src/main.js','src/main.js']}),/distinct existing/);
    assert.throws(()=>createCodingWorkspace({...config,packetSha256:'e'.repeat(64)}),/SHA-256 mismatch/);
});

test('checks digest and scope, supports correction, and restores fresh copies', t => {
    const {source,base,workspace} = fixture();
    const prior = workspace.read('src/main.js').sha256;
    const edit = {path:'src/main.js',expectedSha256:prior,content:'candidate implemented\n'};
    assert.throws(()=>workspace.apply({...edit,path:'tests/protected.js'}),/unapproved/);
    assert.throws(()=>workspace.apply({...edit,path:'../current.js'}),/unapproved/);
    assert.throws(()=>workspace.apply({...edit,command:'test'}),/Invalid workspace replacement/);
    assert.throws(()=>workspace.apply({...edit,content:'bad\u0000'}),/bounded UTF-8/);
    assert.throws(()=>workspace.apply({...edit,content:'\ud800'}),/lossless UTF-8/);
    assert.throws(()=>workspace.apply({...edit,content:'a'.repeat(16 * 1024+1)}),/bounded UTF-8/);
    const first = workspace.apply(edit);
    assert.equal(first.beforeSha256,prior);
    assert.equal(workspace.read(edit.path).text,edit.content);
    assert.deepEqual(workspace.changes(),[{path:edit.path,expectedBaseSha256:prior}]);
    assert.throws(()=>workspace.apply(edit),/current file digest/);

    const temp = fs.realpathSync(os.tmpdir());
    function materialize() {
        const {workspace:directory,sha256} = workspace.materialize();
        t.after(()=>{
            assert.equal(fs.realpathSync(directory),directory);
            assert.equal(path.dirname(directory),temp);
            assert.match(path.basename(directory),/^framer-restore-/);
            fs.rmSync(directory,{recursive:true});
        });
        return {directory,sha256};
    }
    const candidate = materialize();
    assert.equal(candidate.sha256,first.revision);
    assert.equal(captureSources(candidate.directory,base.files.map(row=>row.path)).sha256,first.revision);
    fs.writeFileSync(path.join(candidate.directory,'src/main.js'),'changes by an authorized test process');
    const corrected = workspace.apply({...edit,expectedSha256:first.afterSha256,content:'corrected after tests\n'});
    const independent = materialize();
    assert.notEqual(candidate.directory,independent.directory);
    assert.equal(fs.readFileSync(path.join(independent.directory,'src/main.js'),'utf8'),'corrected after tests\n');
    assert.ok(fs.readFileSync(path.join(independent.directory,'tests/protected.js'),'utf8').startsWith('assert expected'));
    assert.equal(workspace.apply({...edit,expectedSha256:corrected.afterSha256,content:source}).revision,base.sha256);
    assert.deepEqual(workspace.changes(),[]);
    const output = workspace.snapshot();
    output.files[0].sha256 = 'a'.repeat(64);
    assert.deepEqual(workspace.snapshot(),base);
});

test('byte pages reconstruct long UTF-8 lines without gaps and enforce snapshot scope', () => {
    const {workspace,source} = fixture();
    let offset = 0;
    let reconstructed = '';
    let pages = 0;
    do {
        const page = workspace.readPage('src/main.js',offset);
        assert.equal(page.byteOffset,offset);
        assert.equal(page.text.includes('\ufffd'),false);
        assert.ok(Buffer.byteLength(JSON.stringify(page))<=5500);
        assert.ok(Buffer.byteLength(page.text)<=4096);
        assert.equal(page.endByte,offset+Buffer.byteLength(page.text));
        reconstructed += page.text;
        offset = page.nextByteOffset;
        pages++;
    } while (offset !== null && pages<20);
    assert.equal(offset,null);
    assert.equal(reconstructed,source);
    assert.ok(pages>1);
    assert.throws(()=>workspace.readPage('src/main.js',10),/Invalid UTF-8 byte offset/);
    assert.throws(()=>workspace.readPage('../outside',0),/outside the captured/);
    assert.throws(()=>workspace.readPage('src/main.js',-1),/Invalid UTF-8 byte offset/);
    const escaped = fixture([['src/escaped.js','\t'.repeat(10000)]]).workspace.readPage('src/escaped.js',0);
    assert.ok(escaped.endByte>0 && Buffer.byteLength(JSON.stringify(escaped))<=5500);
});

test('stages two dependent files and integrates them atomically without changing captured originals', t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-multifile-'));
    t.after(()=>fs.rmSync(root,{recursive:true}));
    const main = 'src/main.cjs', helper = 'src/helper.cjs', oracle = 'tests/independent.json';
    const source = {
        [main]: "module.exports = () => require('./helper.cjs').oldValue;\n",
        [helper]: 'exports.oldValue = 1;\n',
        [oracle]: '{"protected":true}\n',
    };
    for (const [relative,contents] of Object.entries(source)) {
        const destination = path.join(root,relative);
        fs.mkdirSync(path.dirname(destination),{recursive:true});
        fs.writeFileSync(destination,contents);
    }
    const paths = Object.keys(source);
    const base = captureSources(root,paths);
    const packet = freezePacket({implementationPacket:fixture().config.packet.implementationPacket},base.sha256);
    const workspace = createCodingWorkspace({base,baseSha256:base.sha256,packet,packetSha256:packet.sha256,
        approvedPaths:[main,helper],hiddenPaths:[oracle]});
    assert.throws(()=>workspace.replacementManifest(),/no staged replacements/);
    assert.throws(()=>workspace.read(oracle),/outside/);
    assert.throws(()=>workspace.apply({path:oracle,expectedSha256:base.files.find(file=>file.path===oracle).sha256,
        content:'changed'}),/unapproved/);
    const edits = {[main]:source[main].replace('oldValue','newValue'),[helper]:'exports.newValue = 2;\n'};
    for (const [relative,content] of Object.entries(edits)) {
        const expectedSha256 = workspace.read(relative).sha256;
        workspace.apply({path:relative,expectedSha256,content});
        assert.throws(()=>workspace.apply({path:relative,expectedSha256,content:'stale'}),/current file digest/);
    }
    const replacement = workspace.replacementManifest(), replacements = workspace.changes();
    assert.deepEqual(replacement.files.map(file=>file.path),[helper,main]);
    const integrated = integrateSources({schemaVersion:1,base,replacement,replacements},base.sha256,replacement.sha256);
    t.after(()=>fs.rmSync(integrated.workspace,{recursive:true}));
    assert.equal(integrated.sha256,workspace.snapshot().sha256);
    for (const [relative,contents] of Object.entries({...source,...edits})) {
        assert.equal(fs.readFileSync(path.join(integrated.workspace,relative),'utf8'),contents);
    }
    assert.equal(captureSources(root,paths).sha256,base.sha256);
});

test('a creation-only workspace requires the exact sealed absence list and protects existing files',()=>{
    const {base,config}=fixture();
    const created='src/new.cjs';
    const packet=freezePacket({implementationPacket:{...config.packet.implementationPacket,
        repositoryFacts:{nativeDevelopmentRequest:{expectedAbsentPaths:[created]}}}},base.sha256);
    const scoped={...config,packet,packetSha256:packet.sha256,approvedPaths:[],approvedNewPaths:[created]};
    assert.throws(()=>createCodingWorkspace({...scoped,approvedNewPaths:['src/other.cjs']}),/sealed expected-absent scope/);
    const workspace=createCodingWorkspace(scoped);
    assert.deepEqual(workspace.creationPaths(),[created]);
    assert.throws(()=>workspace.apply({path:'src/main.js',expectedSha256:workspace.read('src/main.js').sha256,content:'overwrite'}),/unapproved/);
    const edit={path:created,expectedBaseSha256:null,content:'module.exports = 1;\n'};
    workspace.create(edit);
    assert.deepEqual(workspace.creationPaths(),[]);
    assert.throws(()=>workspace.create(edit),/still absent/);
    assert.deepEqual(workspace.changes(),[{path:created,expectedBaseSha256:null}]);
    assert.equal(workspace.read(created).text,edit.content);
});
