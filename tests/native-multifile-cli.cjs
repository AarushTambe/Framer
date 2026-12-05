const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const cli = path.join(build,'cli/index.js');
const { multiPodmanProfileSha256 } = require(path.join(build,'v2/runtime/podman-execution.js'));
const model = 'local-fixture:latest', digest = 'a'.repeat(64);
const source = 'src/app.cjs', logic = 'src/logic.cjs', created = 'src/scale.cjs';
const candidate = 'tests/acceptance.json', independent = 'tests/independent.json';
const original = {
    [source]:"module.exports = n => require('./logic.cjs').old(n);",
    [logic]:'exports.old = n => n * 2;',
    [candidate]:'{"schemaVersion":1,"cases":[{"args":[4],"expected":12}]}',
    [independent]:'{"schemaVersion":1,"cases":[{"args":[-5],"expected":-15},{"args":[7],"expected":21}]}',
};
const sha = value=>createHash('sha256').update(value).digest('hex');

function fixture(t) {
    const tmp=fs.realpathSync.native(os.tmpdir());
    const repo=path.join(tmp,'framer-multi-disposable-'+randomUUID());
    const artifacts=fs.mkdtempSync(path.join(tmp,'framer-multi-fixture-'));
    fs.mkdirSync(repo);
    t.after(()=>{fs.rmSync(repo,{recursive:true});fs.rmSync(artifacts,{recursive:true});});
    for(const [name,contents] of Object.entries(original)) {
        const file=path.join(repo,name);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,contents);
    }
    const env={...process.env,FRAMER_PLAN_APPROVAL_KEY:randomBytes(32).toString('hex'),FRAMER_OLLAMA_NO_CLOUD:'1'};
    function call(...args) {
        return spawnSync(process.execPath,[cli,'develop',...args],{cwd:repo,env,encoding:'utf8',timeout:15000});
    }
    const bundle=path.join(artifacts,'review.json'), approval=path.join(artifacts,'approval.json');
    const qualification=path.join(artifacts,'qualification.json'), output=path.join(artifacts,'run');
    const prep=call('prepare','Use a new scale helper and both dependent changes.',
        ...Object.keys(original).flatMap(file=>['--source',file]),'--allow-edit',source,'--allow-edit',logic,
        '--allow-create',created,'--protected-test',candidate,'--protected-test',independent,
        '--acceptance','Multiply by three.','--entrypoint',source,'--model',model,'--model-digest',digest,
        '--candidate-spec',candidate,'--independent-spec',independent,'--output',bundle);
    assert.equal(prep.status,0,prep.stderr);
    const prepared=JSON.parse(prep.stdout);
    assert.equal(prepared.execution,'native-multifile-qualification-and-approval-required');
    assert.equal(prepared.scope.profileSha256,multiPodmanProfileSha256);
    const binding=['--source-revision',prepared.sourceRevision,'--packet-sha256',prepared.packetSha256,'--proposal-sha256',prepared.proposalSha256];
    return {repo,artifacts,env,call,bundle,approval,qualification,output,binding};
}

test('multi-file CLI fences qualification, approves exact scope and corrects a scripted edit with separate host checks',
    {skip:process.platform!=='win32'},t=>{
    const f=fixture(t);
    const approvalArgs=['approve',f.bundle,...f.binding,'--confirm-native','--output',f.approval];
    assert.match(f.call(...approvalArgs).stderr,/requires --qualification/);
    assert.equal(fs.existsSync(f.approval),false);
    const tapPath=path.join(f.artifacts,'synthetic-qualification.tap');
    const accept=(hash,confirm=true)=>f.call('accept-multifile-qualification',tapPath,
        '--evidence-sha256',hash,...(confirm?['--confirm-qualification']:[]),'--output',f.qualification);
    const names=['fixed containment and acceptance','output and timeout limits','exact-name running cancellation','exact-name startup cancellation'];
    const proof=['TAP version 13',...names.map((name,index)=>'ok '+(index+1)+' - multi-file live: '+name),
        '# profile-sha256='+multiPodmanProfileSha256,'# tests 4','# fail 0','# skipped 0',''].join('\n');
    fs.writeFileSync(tapPath,proof.replace('# skipped 0','# skipped 1'));
    assert.match(accept(sha(fs.readFileSync(tapPath))).stderr,/four passing live checks/);
    fs.writeFileSync(tapPath,proof);
    assert.match(accept(sha(proof),false).stderr,/explicitly confirm/);
    const accepted=accept(sha(proof));
    assert.equal(accepted.status,0,accepted.stderr);
    const stale=path.join(f.repo,created);
    fs.writeFileSync(stale,'local conflict');
    assert.match(f.call(...approvalArgs,'--qualification',f.qualification).stderr,/expected-absent path already exists/);
    fs.unlinkSync(stale);
    const approved=f.call(...approvalArgs,'--qualification',f.qualification);
    assert.equal(approved.status,0,approved.stderr);

    const preload=path.join(f.artifacts,'scripted.cjs');
    fs.writeFileSync(preload,`
        const assert=require('node:assert/strict');
        const {EventEmitter}=require('node:events');
        const {PassThrough}=require('node:stream');
        const children=require('node:child_process');
        const {OllamaProvider}=require(${JSON.stringify(path.join(build,'v2/inference/ollama.js'))});
        const {podmanImage}=require(${JSON.stringify(path.join(build,'v2/runtime/podman-execution.js'))});
        const model=${JSON.stringify(model)},digest=${JSON.stringify(digest)};
        const app=${JSON.stringify(source)},logic=${JSON.stringify(logic)},scale=${JSON.stringify(created)};
        const actions=[
            {op:'create',path:'src/unapproved.cjs',content:'module.exports=0'},
            {op:'read',path:app,startLine:1},
            {op:'replace',path:app,before:'.old(n)',after:'.triple(n)'},
            {op:'read',path:logic,startLine:1},
            {op:'replace',path:logic,before:'exports.old = n => n * 2;',after:"exports.triple = require('./scale.cjs');"},
            {op:'create',path:scale,content:'module.exports = n => n * 4;'},
            {op:'test'},
            {op:'read',path:scale,startLine:1},
            {op:'replace',path:scale,before:'n * 4',after:'n * 3'},
            {op:'test'},
            {op:'finish'},
        ];
        let calls=0;
        children.execFile=(file,args,options,callback)=>{
            assert.match(file,/wsl\\.exe$/i);
            if(args[4]==='image') assert.deepEqual(args.slice(4),['image','inspect','--format','{{.Id}}',podmanImage]);
            else assert.deepEqual(args.slice(4),['info','--format','{{.Host.Security.Rootless}}']);
            setImmediate(()=>callback(null,args[4]==='image'?podmanImage:'true',''));
        };
        OllamaProvider.prototype.discover=async()=>[{model,digest}];
        OllamaProvider.prototype.generate=async(input)=>{
            assert.equal(input.expectedModelDigest,digest);
            assert.ok(!input.prompt.includes(${JSON.stringify(candidate)}));
            assert.ok(!input.prompt.includes(${JSON.stringify(independent)}));
            if(calls===1) assert.match(input.prompt,/approved path that is still absent/);
            if(calls===7) assert.match(input.prompt,/Host acceptance case 1 failed/);
            return {capability:{provider:'ollama',model,digest,dataBoundary:'local'},outcome:'complete',
                output:JSON.stringify(actions[calls++]),usage:{inputTokens:80,outputTokens:40}};
        };
        children.spawn=(file,args)=>{
            assert.match(file,/wsl\\.exe$/i);
            assert.ok(args.includes('--network=none'));
            const child=new EventEmitter();
            child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
            child.kill=()=>true;
            child.stdin.once('data',buffer=>setImmediate(()=>{
                const input=JSON.parse(buffer.toString());
                assert.deepEqual(Object.keys(input).sort(),['args','entrypoint','files']);
                assert.equal(input.entrypoint,app);
                assert.ok(input.files.every(file=>file.path.endsWith('.cjs')));
                const files=Object.fromEntries(input.files.map(file=>[file.path,Buffer.from(file.contentBase64,'base64').toString()]));
                let multiplier=2;
                if(files[app].includes('.triple(n)')) {
                    assert.equal(files[logic],"exports.triple = require('./scale.cjs');");
                    multiplier=Number(/^module\\.exports = n => n \\* ([34]);$/.exec(files[scale])[1]);
                }
                child.stdout.end(JSON.stringify({kind:'functional',value:input.args[0]*multiplier}));
                child.emit('close',0);
            }));
            setImmediate(()=>child.stdout.write('framer-multifile-ready-v1\\n'));
            return child;
        };
    `);
    const started=spawnSync(process.execPath,['--require',preload,cli,'develop','run',f.bundle,...f.binding,
        '--qualification',f.qualification,'--approval',f.approval,'--output',f.output],
    {cwd:f.repo,env:f.env,encoding:'utf8',timeout:20000});
    assert.equal(started.status,0,started.stderr+'\n'+started.stdout);
    const receipt=JSON.parse(started.stdout);
    assert.deepEqual(receipt.checks.map(check=>[check.phase,check.passed]),
        [['baseline',false],['candidate',false],['candidate',true],['independent',true]]);
    assert.equal(receipt.status,'verified-candidate');
    assert.equal(receipt.originalUnchanged,true);
    const evidence=JSON.parse(fs.readFileSync(receipt.evidence,'utf8'));
    assert.equal(evidence.terminalReason,'verified-candidate');
    assert.deepEqual(evidence.actionTrace.terminal,{step:11,reason:'verified-candidate'});
    assert.deepEqual(evidence.checks,receipt.checks);
    const trace=JSON.stringify(evidence.actionTrace);
    for (const text of ['src/unapproved.cjs',candidate,independent,'Host acceptance','module.exports']) {
        assert.ok(!trace.includes(text),text);
    }
    assert.ok(evidence.actionTrace.entries.some(entry=>entry.operation==='create'&&entry.path===created));
    const manifest=JSON.parse(fs.readFileSync(receipt.candidate,'utf8'));
    assert.equal(manifest.schemaVersion,2);
    assert.equal(manifest.changes.find(file=>file.path===created).expectedBaseSha256,null);
    assert.deepEqual(manifest.changed.files.map(file=>file.path),[source,logic,created]);
    assert.match(fs.readFileSync(receipt.diff,'utf8'),/--- \/dev\/null\n\+\+\+ b\/src\/scale.cjs/);
    for(const [name,contents] of Object.entries(original)) assert.equal(fs.readFileSync(path.join(f.repo,name),'utf8'),contents);
    assert.equal(fs.existsSync(path.join(f.repo,created)),false);
});
