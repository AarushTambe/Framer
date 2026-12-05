const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const cli = path.join(build,'cli/index.js');
const project = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const revision = '1'.repeat(64);
const token = 't'.repeat(43);
const capturedAt = '2026-12-03T01:02:03.000Z';
const snapshot = {
    schemaVersion:1, source:'chatledger', capturedAt,
    project:{id:project,name:'Scoped fixture',updatedAt:capturedAt},
    tasks:{status:'available',items:[{
        id:other,projectId:project,title:'Fixture task',status:'Open',version:1,updatedAt:capturedAt,
    }]},
};

function fixture(t) {
    const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-chatledger-prepare-'));
    t.after(()=>fs.rmSync(parent,{recursive:true}));
    const repo = path.join(parent,'source');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo,'feature.cjs'),'module.exports = () => 1;\n');
    fs.writeFileSync(path.join(repo,'test.json'),'{}\n');
    const preload = path.join(parent,'scoped-fixture.cjs');
    fs.writeFileSync(preload,`
        const assert=require('node:assert/strict');
        const http=require('node:http');
        const {EventEmitter}=require('node:events');
        const {Readable}=require('node:stream');
        const mode=process.env.FRAMER_CONTEXT_FIXTURE_MODE;
        const base=${JSON.stringify('/framer/v1/projects/'+project)};
        const calls=[];
        http.request=(options,callback)=>{
            assert.equal(options.hostname,'127.0.0.1');
            assert.equal(options.port,31502);
            assert.equal(options.method,'GET');
            assert.equal(options.headers.Authorization,${JSON.stringify('Bearer '+token)});
            const graph=options.path===base+'/graph';
            assert.ok(graph || options.path===base+'/context');
            calls.push(graph?'graph':'context');
            assert.deepEqual(calls,['graph','context','graph','graph','context','graph'].slice(0,calls.length));
            const snapshot=${JSON.stringify(snapshot)};
            const graphProject=mode==='graph-mismatch'?${JSON.stringify(other)}:${JSON.stringify(project)};
            if(mode==='context-mismatch') snapshot.project.id=snapshot.tasks.items[0].projectId=${JSON.stringify(other)};
            if(mode==='no-tasks') snapshot.tasks={status:'unavailable',items:[]};
            if(mode==='context-drift') snapshot.tasks.items[0].version++;
            const changed=(mode==='changed' && calls.length===3) || (mode==='changed-after-stage' && calls.length===4);
            const revision=changed?'2'.repeat(64):${JSON.stringify(revision)};
            const payload=graph?{source:'chatledger',projectId:graphProject,revision}:snapshot;
            const response=Readable.from([Buffer.from(JSON.stringify(payload))]);
            response.statusCode=!graph && mode==='unavailable'?503:200;
            const request=new EventEmitter();
            request.end=()=>setImmediate(()=>callback(response));
            return request;
        };
    `);
    function call(mode,...args) {
        return spawnSync(process.execPath,['--require',preload,cli,'develop',...args],
        {cwd:repo,timeout:15000,encoding:'utf8',env:{...process.env,FRAMER_CONTEXT_FIXTURE_MODE:mode,
            CHATLEDGER_ORIGIN:'http://127.0.0.1:31502',CHATLEDGER_LOCAL_TOKEN:token}});
    }
    const prepare=mode=>{
        const output=path.join(parent,mode+'.json');
        const result=call(mode,'prepare','Change the feature',
            '--source','feature.cjs','--source','test.json','--allow-edit','feature.cjs','--protected-test','test.json',
            '--model','fixture:latest','--acceptance','Update the feature','--chatledger-project',project,'--output',output);
        return {result,output};
    };
    prepare.stage=(prepared,bundle,mode)=>{
        const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
        const edits=path.join(parent,'edits-'+mode+'.json');
        const change={schemaVersion:2,changes:[{path:'feature.cjs',
            expectedBaseSha256:sha(fs.readFileSync(path.join(repo,'feature.cjs'))),content:'module.exports = () => 2;\n'}]};
        const bytes=JSON.stringify(change);
        fs.writeFileSync(edits,bytes);
        const output=path.join(parent,'stage-'+mode);
        const result=call(mode,'stage',bundle,'--source-revision',prepared.sourceRevision,'--packet-sha256',prepared.packetSha256,
            '--proposal-sha256',prepared.proposalSha256,'--edits',edits,'--edits-sha256',sha(bytes),'--output',output);
        return {result,output};
    };
    return prepare;
}

test('prepare seals the current scoped ChatLedger context and graph revision with provenance',t=>{
    const run=fixture(t);
    for (const mode of ['available','no-tasks']) {
        const {result,output}=run(mode);
        assert.equal(result.status,0,result.stderr);
        const summary=JSON.parse(result.stdout);
        const bundle=JSON.parse(fs.readFileSync(output,'utf8'));
        const state=bundle.packet.implementationPacket.persistentProjectState;
        const tasks=mode==='available'?snapshot.tasks:{status:'unavailable',items:[]};
        assert.deepEqual(state.chatLedger,{...snapshot,tasks});
        assert.deepEqual(state.chatLedgerCheckpoint,{source:'chatledger',projectId:project,graphRevision:revision});
        assert.deepEqual(summary.projectContext,{...state.chatLedgerCheckpoint,tasksStatus:tasks.status});
        assert.equal(summary.packetSha256,bundle.packet.sha256);
        assert.equal(summary.execution,'blocked-unqualified');
    }
});

test('project staging verifies scoped context before materializing and before publishing local review',t=>{
    const run=fixture(t);
    const {result,output:bundle}=run('available');
    assert.equal(result.status,0,result.stderr);
    const prepared=JSON.parse(result.stdout);
    const fresh=run.stage(prepared,bundle,'fresh');
    assert.equal(fresh.result.status,0,fresh.result.stderr);
    const receipt=JSON.parse(fresh.result.stdout);
    t.after(()=>fs.rmSync(receipt.workspace,{recursive:true}));
    assert.deepEqual(receipt.projectContext,{source:'chatledger',projectId:project,graphRevision:revision});
    assert.equal(receipt.modelCalls,0);
    for (const [mode,reason] of [
        ['context-mismatch',/different project/],['context-drift',/context is stale/],
        ['changed-after-stage',/graph is stale/],['unavailable',/HTTP 503/],
    ]) {
        const denied=run.stage(prepared,bundle,mode);
        assert.equal(denied.result.status,1,denied.result.stdout);
        assert.match(denied.result.stderr,reason);
        assert.equal(fs.existsSync(path.join(denied.output,'candidate.json')),false);
        assert.equal(fs.existsSync(path.join(denied.output,'review.diff')),false);
    }
});

test('prepare leaves no bundle when ChatLedger is unavailable, mismatched or changed during retrieval',t=>{
    const run=fixture(t);
    for (const [mode,reason] of [
        ['unavailable',/HTTP 503/],['context-mismatch',/different project/],
        ['graph-mismatch',/did not identify the selected project/],['changed',/changed during preparation/],
    ]) {
        const {result,output}=run(mode);
        assert.equal(result.status,1,result.stdout);
        assert.match(result.stderr,reason);
        assert.equal(fs.existsSync(output),false);
    }
});
