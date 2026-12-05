const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const model = 'local-fixture:latest';
const modelDigest = 'a'.repeat(64);

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'framer-develop-cli-'));
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    const repo = path.join(dir,'repo');
    fs.mkdirSync(repo);
    const source = 'multiply.cjs', candidate = 'candidate-spec.json', independent = 'independent-spec.json';
    const original = 'module.exports = x => x * 2;\n';
    fs.writeFileSync(path.join(repo,source),original);
    fs.writeFileSync(path.join(repo,candidate),JSON.stringify({schemaVersion:1,cases:[{args:[2],expected:6}]}));
    fs.writeFileSync(path.join(repo,independent),JSON.stringify({schemaVersion:1,cases:[{args:[7],expected:21}]}));
    const bundle = path.join(dir,'review.json'), approval = path.join(dir,'approval.json'), output = path.join(dir,'run');
    const env={...process.env,FRAMER_PLAN_APPROVAL_KEY:randomBytes(32).toString('hex'),FRAMER_OLLAMA_NO_CLOUD:'1',
        FRAMER_OLLAMA_PORT:'11434'};
    const call = (preload,...argv) => spawnSync(process.execPath,
        [...(preload?['--require',preload]:[]),cli,'develop',...argv],{cwd:repo,env,encoding:'utf8',timeout:20000});
    const prepared = call(null,'prepare','Multiply by three','--source',source,'--source',candidate,'--source',independent,
        '--allow-edit',source,'--protected-test',candidate,'--protected-test',independent,'--model',model,'--model-digest',modelDigest,
        '--candidate-spec',candidate,'--independent-spec',independent,'--acceptance','Triple the input','--output',bundle);
    assert.equal(prepared.status,0,prepared.stderr);
    const report=JSON.parse(prepared.stdout);
    assert.equal(report.execution,'native-podman-approval-required');
    const binding=['--source-revision',report.sourceRevision,'--packet-sha256',report.packetSha256,'--proposal-sha256',report.proposalSha256];
    return {dir,repo,source,candidate,independent,original,bundle,approval,output,call,binding};
}

function approve(f) {
    return f.call(null,'approve',f.bundle,...f.binding,'--confirm-native','--output',f.approval);
}

function run(f,preload,approval=f.approval,output=f.output) {
    return f.call(preload,'run',f.bundle,...f.binding,'--approval',approval,'--output',output);
}

test('native CLI denies implicit approval, moved receipts, a tampered packet and stale protected inputs',t=>{
    const f=fixture(t);
    const review=f.call(null,'review',f.bundle,...f.binding);
    assert.equal(review.status,0,review.stderr);
    const displayed=JSON.parse(review.stdout);
    assert.deepEqual(displayed.executionModes,['native-podman']);
    assert.equal(displayed.profile.modelDigest,modelDigest);
    assert.equal(displayed.profile.candidateSpec,f.candidate);
    assert.equal(displayed.profile.independentSpec,f.independent);
    assert.equal(displayed.files.length,3);
    assert.match(displayed.podmanImage,/^[a-f0-9]{64}$/);
    assert.equal(f.call(null,'approve',f.bundle,...f.binding,'--output',f.approval).status,1);
    assert.equal(run(f,null).status,1);
    assert.equal(fs.existsSync(f.output),false);
    const approved=approve(f);
    assert.equal(approved.status,0,approved.stderr);
    const moved=path.join(f.dir,'copied-approval.json');
    fs.copyFileSync(f.approval,moved);
    assert.match(run(f,null,moved).stderr,/approval does not match/i);
    const contents=fs.readFileSync(f.bundle,'utf8'), tampered=JSON.parse(contents);
    tampered.packet.implementationPacket.repositoryFacts.nativePodman.modelDigest='b'.repeat(64);
    fs.writeFileSync(f.bundle,JSON.stringify(tampered));
    assert.match(run(f,null).stderr,/SHA-256 mismatch/i);
    fs.writeFileSync(f.bundle,contents);
    fs.appendFileSync(path.join(f.repo,f.independent),'\n');
    assert.match(run(f,null).stderr,/protected tests changed/i);
    assert.equal(fs.existsSync(f.output),false);
    assert.equal(fs.existsSync(f.approval+'.consumed'),false);
    assert.equal(fs.readFileSync(path.join(f.repo,f.source),'utf8'),f.original);
});

test('native CLI admits one deterministic run, reports real host comparisons and fences replay', {skip:process.platform!=='win32'},t=>{
    const f=fixture(t);
    const approved=approve(f);
    assert.equal(approved.status,0,approved.stderr);
    const preload=path.join(f.dir,'fixture.cjs');
    fs.writeFileSync(preload,`
        const assert=require('node:assert/strict');
        const children=require('node:child_process');
        const {EventEmitter}=require('node:events');
        const {PassThrough}=require('node:stream');
        const {OllamaProvider}=require(${JSON.stringify(path.join(build,'v2/inference/ollama.js'))});
        const {podmanImage}=require(${JSON.stringify(path.join(build,'v2/runtime/podman-execution.js'))});
        const source=${JSON.stringify(f.source)},model=${JSON.stringify(model)},digest=${JSON.stringify(modelDigest)};
        const actions=[{op:'read',path:source,startLine:1},{op:'replace',path:source,before:'x * 2',after:'x * 4'},
            {op:'replace',path:source,before:'x * 4',after:'x * 3'}];
        let calls=0;
        OllamaProvider.prototype.discover=async()=>[{model,digest}];
        OllamaProvider.prototype.generate=async(input)=>{
            assert.equal(input.expectedModelDigest,digest);
            assert.ok(!input.prompt.includes(${JSON.stringify(f.candidate)}));
            assert.ok(!input.prompt.includes(${JSON.stringify(f.independent)}));
            if(calls===2) assert.match(input.prompt,/Host acceptance case 1 failed/);
            const action=actions[calls++];
            assert.ok(action);
            return {capability:{provider:'ollama',model,digest,dataBoundary:'local'},outcome:'complete',
                output:JSON.stringify(action),usage:{inputTokens:80,outputTokens:40}};
        };
        children.execFile=(_file,args,_options,callback)=>{
            if(args[4]==='image') assert.deepEqual(args.slice(4),['image','inspect','--format','{{.Id}}',podmanImage]);
            else assert.deepEqual(args.slice(4),['info','--format','{{.Host.Security.Rootless}}']);
            setImmediate(()=>callback(null,args[4]==='image'?'sha256:'+podmanImage:'true',''));
        };
        children.spawn=(file,args)=>{
            assert.match(file,/wsl\\.exe$/i);
            assert.ok(args.includes('--network=none'));
            const child=new EventEmitter();
            child.stdout=new PassThrough();
            child.stderr=new PassThrough();
            child.stdin=new PassThrough();
            child.kill=()=>true;
            child.stdin.once('data',buffer=>setImmediate(()=>{
                const input=JSON.parse(buffer.toString());
                assert.deepEqual(Object.keys(input).sort(),['args','source']);
                const multiplier=/^module\\.exports = x => x \\* ([234]);\\n$/.exec(input.source);
                assert.ok(multiplier,'Fixture simulates only its fixed multiplication source');
                child.stdout.end(JSON.stringify(input.args[0]*Number(multiplier[1])));
                child.emit('close',0);
            }));
            return child;
        };
    `);
    const completed=run(f,preload);
    assert.equal(completed.status,0,completed.stderr+'\n'+completed.stdout);
    const report=JSON.parse(completed.stdout);
    assert.equal(report.status,'verified-candidate');
    assert.match(report.runId,/^[0-9a-f-]{36}$/);
    assert.equal(report.originalUnchanged,true);
    assert.deepEqual(report.checks.map(check=>[check.phase,check.passed]),
        [['baseline',false],['candidate',false],['candidate',true],['independent',true]]);
    assert.equal(JSON.parse(fs.readFileSync(report.evidence,'utf8')).receipts.filter(item=>item.requestId.startsWith('podman-')).length,4);
    assert.match(fs.readFileSync(report.diff,'utf8'),/\+module\.exports = x => x \* 3;/);
    const staged=JSON.parse(fs.readFileSync(report.candidate,'utf8'));
    assert.equal(staged.replacement.files.length,1);
    assert.equal(Buffer.from(staged.replacement.files[0].contentBase64,'base64').toString(),'module.exports = x => x * 3;\n');
    assert.equal(fs.readFileSync(path.join(f.repo,f.source),'utf8'),f.original);
    assert.match(run(f,preload,f.approval,path.join(f.dir,'second-run')).stderr,/already consumed/i);
});

test('native CLI preserves failure evidence when the transport exits before a valid baseline', {skip:process.platform!=='win32'},t=>{
    const f=fixture(t);
    const approved=approve(f);
    assert.equal(approved.status,0,approved.stderr);
    const preload=path.join(f.dir,'failed-transport.cjs');
    fs.writeFileSync(preload,`
        const assert=require('node:assert/strict');
        const children=require('node:child_process');
        const {EventEmitter}=require('node:events');
        const {PassThrough}=require('node:stream');
        const {OllamaProvider}=require(${JSON.stringify(path.join(build,'v2/inference/ollama.js'))});
        OllamaProvider.prototype.discover=async()=>[{model:${JSON.stringify(model)},digest:${JSON.stringify(modelDigest)}}];
        OllamaProvider.prototype.generate=()=>{assert.fail('An unavailable transport must not dispatch inference');};
        const {podmanImage}=require(${JSON.stringify(path.join(build,'v2/runtime/podman-execution.js'))});
        children.execFile=(_file,args,_options,callback)=>setImmediate(()=>callback(null,args[4]==='image'?podmanImage:'true',''));
        children.spawn=()=>{
            const child=new EventEmitter();
            child.stdout=new PassThrough();
            child.stderr=new PassThrough();
            child.stdin=new PassThrough();
            child.kill=()=>true;
            child.stdin.once('data',()=>setImmediate(()=>child.emit('close',1)));
            return child;
        };
    `);
    const failed=run(f,preload);
    assert.equal(failed.status,1,failed.stderr);
    const report=JSON.parse(failed.stdout);
    assert.match(report.error,/did not return a normal result/);
    assert.equal(report.status,'failed');
    assert.deepEqual(report.checks,[]);
    assert.equal(report.originalUnchanged,true);
    assert.deepEqual(JSON.parse(fs.readFileSync(report.evidence,'utf8')).receipts.map(item=>item.requestId),['podman-1']);
    assert.equal(fs.existsSync(path.join(f.output,'review.diff')),false);
    assert.equal(fs.existsSync(path.join(f.output,'candidate.json')),false);
});
