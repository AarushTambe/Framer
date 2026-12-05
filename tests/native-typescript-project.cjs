const assert=require('node:assert/strict');
const {createHash,randomBytes,randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const test=require('node:test');
const Database=require('better-sqlite3');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const cli=path.join(build,'cli/index.js');
const {typescriptPodmanProfileSha256,typescriptPodmanImage}=require(path.join(build,'v2/runtime/podman-execution.js'));
const sha=value=>createHash('sha256').update(value).digest('hex');

test('TypeScript project CLI corrects a compile error, fences restart and holds linked publication', {skip:process.platform!=='win32'},t=>{
    const tmp=fs.realpathSync.native(os.tmpdir());
    const repo=path.join(tmp,'framer-multi-disposable-'+randomUUID()), dir=fs.mkdtempSync(path.join(tmp,'framer-ts-project-'));
    fs.mkdirSync(repo);
    t.after(()=>{fs.rmSync(repo,{recursive:true});fs.rmSync(dir,{recursive:true});});
    const project=randomUUID(), task=randomUUID(), graph='1'.repeat(64), model='fixture:latest', digest='a'.repeat(64);
    const app='src/app.ts', logic='src/logic.ts', candidate='tests/candidate.json', independent='tests/independent.json';
    const current='export default (name: string): boolean => name;';
    const fixed="import { evaluate } from './logic'; export default (name: string) => evaluate(name);";
    const inputs={
        [app]:current,[logic]:"import ignore from 'ignore'; export function evaluate(name: string) { return ignore().add('*.tmp').ignores(name); }",
        [candidate]:JSON.stringify({schemaVersion:1,cases:[{args:['entry.tmp'],expected:true}]}),
        [independent]:JSON.stringify({schemaVersion:1,architecture:[{from:app,to:logic,exported:'default',imported:'evaluate'}],
            cases:[{args:['readme.md'],expected:false}]}),
    };
    for(const [name,text] of Object.entries(inputs)) {
        fs.mkdirSync(path.dirname(path.join(repo,name)),{recursive:true});
        fs.writeFileSync(path.join(repo,name),text);
    }
    const bundle=path.join(dir,'bundle.json'), proof=path.join(dir,'qualification.tap'), qualification=path.join(dir,'qualification.json');
    const approval=path.join(dir,'approval.json'), runDir=path.join(dir,'run'), preload=path.join(dir,'fixture.cjs');
    const published=path.join(dir,'mock-published.json');
    const env={...process.env,FRAMER_PLAN_APPROVAL_KEY:randomBytes(32).toString('hex'),FRAMER_OLLAMA_NO_CLOUD:'1',
        CHATLEDGER_LOCAL_TOKEN:'t'.repeat(43),CHATLEDGER_ORIGIN:'http://127.0.0.1:31800'};
    fs.writeFileSync(preload,`
        const assert=require('node:assert/strict');
        const fs=require('node:fs'),http=require('node:http'),children=require('node:child_process');
        const {EventEmitter}=require('node:events'),{PassThrough,Readable}=require('node:stream');
        const {OllamaProvider}=require(${JSON.stringify(path.join(build,'v2/inference/ollama.js'))});
        const project=${JSON.stringify(project)},task=${JSON.stringify(task)},graph=${JSON.stringify(graph)};
        const when='2026-12-03T00:00:00.000Z', saved=${JSON.stringify(published)};
        const root='/framer/v1/projects/'+project;
        const mode=process.env.FRAMER_TS_SCOPE_TEST, image=${JSON.stringify(typescriptPodmanImage)};
        let independentFinished=false;
        http.request=(options,callback)=>{
            assert.equal(options.hostname,'127.0.0.1');assert.equal(options.port,31800);
            assert.equal(options.headers.Authorization,'Bearer '+'t'.repeat(43));
            const request=new EventEmitter();
            request.end=body=>setImmediate(()=>{
                let status=200,value;
                if(options.path==='/framer/v1/readiness') {
                    assert.equal(options.method,'GET');
                    const codes={'schema-drift':'SCHEMA_MISMATCH','missing-owner':'OWNER_MISSING','missing-migrations':'MIGRATIONS_MISSING'};
                    const code=codes[mode];
                    if(mode==='readiness-timeout') {
                        const keepAlive=setTimeout(()=>assert.fail('Readiness was not aborted'),7000);
                        options.signal.addEventListener('abort',()=>{
                            clearTimeout(keepAlive);
                            request.emit('error',Object.assign(new Error('PRIVATE_DIAGNOSTIC'),{code:'ABORT_ERR'}));
                        },{once:true});
                        return;
                    }
                    if(mode==='oversized-readiness') {
                        const response=new PassThrough();
                        response.statusCode=503;
                        const keepAlive=setTimeout(()=>assert.fail('Oversized error stream was not destroyed'),7000);
                        response.once('close',()=>clearTimeout(keepAlive));
                        callback(response);
                        response.write(Buffer.alloc(8192,65));
                        return;
                    }
                    if(mode==='malformed-readiness') {
                        const response=Readable.from([Buffer.from('PRIVATE_DIAGNOSTIC')]);
                        response.statusCode=503;
                        callback(response);
                        return;
                    }
                    if(mode==='missing-readiness') {
                        status=404;
                        value={error:'Not found'};
                    } else if(code) {
                        status=503;
                        value={schemaVersion:1,ready:false,code,missingMigrations:mode==='missing-migrations'?['009_managed_task_run_evidence']:[]};
                    } else value={schemaVersion:1,ready:true,missingMigrations:[]};
                } else if(options.path===root+'/context') value={schemaVersion:1,source:'chatledger',capturedAt:when,
                    project:{id:project,name:'Test project',updatedAt:when},
                    tasks:{status:'available',items:[{id:task,projectId:project,title:'Test task',
                        version:mode==='stale-task'?2:1,status:'Open',updatedAt:when}]}};
                else if(options.path===root+'/graph' || options.path===root+'/checkpoints/'+graph) {
                    const stale=mode==='stale' || (mode==='stale-after-independent' && independentFinished && options.path===root+'/graph');
                    value={source:'chatledger',projectId:project,revision:stale?'2'.repeat(64):graph};
                    if(options.path.includes('/checkpoints/') && process.env.FRAMER_TS_SCOPE_TEST==='missing-checkpoint') status=404;
                } else {
                    assert.equal(options.path,root+'/tasks/'+task+'/run-evidence');
                    assert.equal(options.method,'POST');
                    const data=JSON.parse(body);
                    assert.equal(data.mode,'managed-local-verified');assert.equal(data.checkpointRevision,graph);
                    value={...data,createdAt:when};
                    if(fs.existsSync(saved)) assert.deepEqual(JSON.parse(fs.readFileSync(saved,'utf8')),value);
                    else fs.writeFileSync(saved,JSON.stringify(value));
                }
                const response=Readable.from([Buffer.from(JSON.stringify(value))]);response.statusCode=status;callback(response);
            });
            return request;
        };
        const model=${JSON.stringify(model)},digest=${JSON.stringify(digest)};
        const app=${JSON.stringify(app)},original=${JSON.stringify(current)},fixed=${JSON.stringify(fixed)};
        const wrong=original.replace('=> name','=> 0');
        const actions=[
            {op:'replace',path:app,before:original,after:wrong},{op:'test'},
            {op:'replace',path:app,before:wrong,after:fixed},{op:'test'},{op:'finish'},
        ];
        let calls=0;
        OllamaProvider.prototype.discover=async()=>mode==='missing-model'?[]:[{model,digest}];
        OllamaProvider.prototype.generate=async input=>{
            assert.equal(input.expectedModelDigest,digest);
            if(calls===2) assert.match(input.prompt,/TS2322/);
            assert.ok(!input.prompt.includes('tests/independent.json'));
            return {capability:{provider:'ollama',model,digest,dataBoundary:'local'},outcome:'complete',
                output:JSON.stringify(actions[calls++]),usage:{inputTokens:80,outputTokens:40}};
        };
        children.execFile=(_file,args,_options,callback)=>{
            if(args[4]==='image') {
                assert.deepEqual(args.slice(4),['image','inspect','--format','{{.Id}}',image]);
                setImmediate(()=>callback(mode==='missing-image'?new Error('PRIVATE_DIAGNOSTIC'):null,
                    'sha256:'+(mode==='wrong-image'?'0'.repeat(64):image),''));
            } else {
                assert.deepEqual(args.slice(4),['info','--format','{{.Host.Security.Rootless}}']);
                setImmediate(()=>callback(null,mode==='not-rootless'?'false':'true',''));
            }
        };
        children.spawn=(_file,args)=>{
            assert.ok(args.includes(${JSON.stringify(typescriptPodmanImage)}));
            if(process.env.FRAMER_TS_SCOPE_TEST==='interrupted') process.exit(19);
            const child=new EventEmitter();
            child.stdout=new PassThrough();child.stdin=new PassThrough();child.stderr=new PassThrough();child.kill=()=>true;
            child.stdin.once('data',bytes=>setImmediate(()=>{
                const input=JSON.parse(bytes.toString());
                assert.deepEqual(input.files.map(file=>file.path),[app,'src/logic.ts']);
                const text=Buffer.from(input.files[0].contentBase64,'base64').toString();
                const value=text===fixed
                    ? {kind:'functional',value:input.args[0].endsWith('.tmp')}
                    : {kind:'compilation',diagnostics:[{path:app,line:1,column:44,code:2322,message:'Type is not assignable to boolean.'}]};
                if(text===fixed && input.args[0]==='readme.md') independentFinished=true;
                child.stdout.end(JSON.stringify(value));child.emit('close',0);
            }));
            setImmediate(()=>child.stdout.write('framer-typescript-ready-v1\\n'));
            return child;
        };
    `);
    function call(mode,...args) {
        return spawnSync(process.execPath,['--require',preload,cli,'develop',...args],
            {cwd:repo,env:{...env,FRAMER_TS_SCOPE_TEST:mode,FRAMER_OLLAMA_NO_CLOUD:mode==='unattested'?'0':'1'},encoding:'utf8',timeout:18000});
    }
    function passed(result) {
        assert.equal(result.status,0,result.stderr+'\n'+result.stdout);
        return JSON.parse(result.stdout);
    }
    const prepare=['prepare','Repair the TypeScript entry point and delegate to the dependency.',
        ...Object.keys(inputs).flatMap(name=>['--source',name]),'--allow-edit',app,'--entrypoint',app,'--typescript',
        '--protected-test',candidate,'--protected-test',independent,'--candidate-spec',candidate,'--independent-spec',independent,
        '--model',model,'--model-digest',digest,'--acceptance','Compile and forward to evaluate.','--output',bundle,'--chatledger-project',project];
    assert.match(call('',...prepare,'--chatledger-task',randomUUID()).stderr,/selected task must appear/);
    assert.match(call('missing-readiness',...prepare,'--chatledger-task',task).stderr,/readiness endpoint.*HTTP 404/);
    assert.match(call('missing-checkpoint',...prepare,'--chatledger-task',task).stderr,/HTTP 404/);
    const prepared=passed(call('',...prepare,'--chatledger-task',task));
    const binding=['--source-revision',prepared.sourceRevision,'--packet-sha256',prepared.packetSha256,'--proposal-sha256',prepared.proposalSha256];
    const tap=['TAP version 13',...['compiler dependency and architecture acceptance','output and timeout limits',
        'exact-name running cancellation','exact-name startup cancellation'].map((name,i)=>`ok ${i+1} - typescript live: ${name}`),
        '# profile-sha256='+typescriptPodmanProfileSha256,'# tests 4','# fail 0','# skipped 0',''].join('\n');
    fs.writeFileSync(proof,tap);
    passed(call('','accept-multifile-qualification',proof,'--typescript','--confirm-qualification','--evidence-sha256',sha(tap),'--output',qualification));
    const preflight=['preflight',bundle,...binding,'--qualification',qualification];
    const ready=passed(call('',...preflight));
    assert.equal(ready.status,'ready');
    assert.equal(ready.podmanImage,typescriptPodmanImage);
    assert.equal(ready.graphRevision,graph);
    assert.equal(fs.existsSync(approval),false);
    assert.equal(fs.existsSync(runDir),false);
    const approve=['approve',bundle,...binding,'--qualification',qualification,'--confirm-native','--output',approval];
    assert.match(call('',...approve).stderr,/confirm-project/);
    assert.match(call('stale',...approve,'--confirm-project').stderr,/graph is stale/);
    passed(call('',...approve,'--confirm-project'));
    const command=['run',bundle,...binding,'--qualification',qualification,'--approval',approval,'--output',runDir];
    for (const [mode, problem] of [
        ['stale',/graph is stale/],
        ['stale-task',/project or task context is stale/],
        ['missing-checkpoint',/HTTP 404/],
        ['missing-readiness',/readiness endpoint.*HTTP 404/],
        ['missing-migrations',/missing required migrations.*009_managed_task_run_evidence/],
        ['schema-drift',/required Framer contract/],
        ['missing-owner',/no configured existing local owner/],
        ['malformed-readiness',/not valid UTF-8 JSON/],
        ['oversized-readiness',/exceeds 4 KiB/],
        ['readiness-timeout',/timed out/],
        ['missing-model',/exact reviewed local Ollama model is unavailable/],
        ['unattested',/confirm its cloud features are disabled/],
        ['missing-image',/exact reviewed local Podman image/],
        ['wrong-image',/exact reviewed local Podman image/],
        ['not-rootless',/rootless Podman preflight/],
    ]) {
        const failure=call(mode,...command);
        assert.equal(failure.status,1,mode+' '+failure.stderr);
        assert.match(failure.stderr,problem,mode);
        assert.doesNotMatch(failure.stderr,/PRIVATE_DIAGNOSTIC/);
        assert.equal(fs.existsSync(approval+'.consumed'),false,mode);
        assert.equal(fs.existsSync(runDir),false,mode);
    }
    const crashed=call('interrupted',...command);
    assert.equal(crashed.status,19,crashed.stderr);
    const restarted=path.join(dir,'restarted'), fresh=path.join(dir,'fresh-approval.json');
    const restart=['restart',runDir,bundle,...binding,'--qualification',qualification,'--approval',fresh,'--output',restarted];
    passed(call('','approve',bundle,...binding,'--qualification',qualification,'--confirm-native','--confirm-project','--output',fresh));
    assert.match(call('',...restart).stderr,/only an interrupted attempt/);
    const db=new Database(path.join(runDir,'run.sqlite'));
    try {db.prepare('UPDATE runtime_lease_v1 SET expires_at=?').run(Date.now()-2000);}
    finally {db.close();}
    fs.unlinkSync(fresh);
    passed(call('','approve',bundle,...binding,'--qualification',qualification,'--confirm-native','--confirm-project','--output',fresh));
    assert.match(call('stale',...restart).stderr,/graph is stale/);
    const result=passed(call('',...restart));
    assert.deepEqual(result.checks.map(check=>[check.phase,check.passed]),
        [['baseline',false],['candidate',false],['candidate',true],['independent',true]]);
    assert.equal(result.project.taskId,task);
    assert.equal(result.originalUnchanged,true);
    assert.equal(fs.existsSync(published),false);
    const staleApproval=path.join(dir,'stale-after-check-approval.json'), staleRun=path.join(dir,'stale-after-check');
    passed(call('','approve',bundle,...binding,'--qualification',qualification,'--confirm-native','--confirm-project','--output',staleApproval));
    const staleResult=call('stale-after-independent','run',bundle,...binding,'--qualification',qualification,
        '--approval',staleApproval,'--output',staleRun);
    assert.equal(staleResult.status,1,staleResult.stderr+'\n'+staleResult.stdout);
    const failed=JSON.parse(fs.readFileSync(path.join(staleRun,'evidence.json'),'utf8'));
    assert.equal(failed.status,'failed');
    assert.equal(failed.terminalReason,'run-failed');
    assert.match(failed.error,/graph is stale/);
    assert.equal(failed.actionTrace.terminal.reason,'verified-candidate');
    assert.deepEqual(failed.checks.map(check=>[check.phase,check.passed]),result.checks.map(check=>[check.phase,check.passed]));
    assert.equal(failed.originalUnchanged,true);
    for (const name of ['candidate.json','review.diff','project-intent.json']) assert.equal(fs.existsSync(path.join(staleRun,name)),false);
    assert.match(call('','publish',restarted).stderr,/confirm-project-evidence/);
    assert.match(call('stale','publish',restarted,'--confirm-project-evidence').stderr,/ChatLedger publication is held/);
    assert.equal(fs.existsSync(path.join(restarted,'project-receipt.json')),false);
    assert.equal(fs.existsSync(published),false);
    const terminalApproval=path.join(dir,'terminal-approval.json');
    passed(call('','approve',bundle,...binding,'--qualification',qualification,'--confirm-native','--confirm-project','--output',terminalApproval));
    assert.match(call('','restart',restarted,bundle,...binding,'--qualification',qualification,'--approval',terminalApproval,
        '--output',path.join(dir,'restart')).stderr,/terminal/);

    const inspected=passed(call('','inspect',restarted));
    assert.equal(inspected.publication.pendingIntent,true);
    assert.equal(inspected.publication.intentStatus,'valid');
    assert.equal(inspected.publication.receiptStatus,'missing');
    assert.ok(inspected.nextLegalActions.includes('inspect-pending-publication-intent'));

    const candidateBackup=fs.readFileSync(result.candidate);
    fs.writeFileSync(result.candidate,'{tampered');
    assert.notEqual(call('','publish',restarted,'--confirm-project-evidence').status,0);
    fs.writeFileSync(result.candidate,candidateBackup);
    fs.unlinkSync(path.join(restarted,'project-intent.json'));
    assert.notEqual(call('','publish',restarted,'--confirm-project-evidence').status,0);

    assert.equal(fs.readFileSync(path.join(repo,app),'utf8'),current);
});
