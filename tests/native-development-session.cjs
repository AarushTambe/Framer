const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const Database=require('better-sqlite3');

const build=process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const cli=path.join(build,'cli/index.js');
const model='session-fixture:latest',modelDigest='a'.repeat(64);
const source='value.cjs',candidate='acceptance.json',independent='independent.json';

function fixture(t) {
    const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-session-cli-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const repo=path.join(dir,'repo');
    fs.mkdirSync(repo);
    const original='module.exports = x => x * 2;\n';
    fs.writeFileSync(path.join(repo,source),original);
    fs.writeFileSync(path.join(repo,candidate),JSON.stringify({schemaVersion:1,cases:[{args:[2],expected:6}]}));
    fs.writeFileSync(path.join(repo,independent),JSON.stringify({schemaVersion:1,cases:[{args:[7],expected:21}]}));
    const env={...process.env,FRAMER_PLAN_APPROVAL_KEY:randomBytes(32).toString('hex'),FRAMER_OLLAMA_NO_CLOUD:'1'};
    const preload=path.join(dir,'mock-native.cjs');
    fs.writeFileSync(preload,`
        const assert=require('node:assert/strict');
        const children=require('node:child_process');
        const {EventEmitter}=require('node:events');
        const {PassThrough}=require('node:stream');
        const {OllamaProvider}=require(${JSON.stringify(path.join(build,'v2/inference/ollama.js'))});
        const {podmanImage}=require(${JSON.stringify(path.join(build,'v2/runtime/podman-execution.js'))});
        const model=${JSON.stringify(model)},digest=${JSON.stringify(modelDigest)},source=${JSON.stringify(source)};
        const actions=[{op:'read',path:source,startLine:1},{op:'replace',path:source,before:'x * 2',after:'x * 3'}];
        let calls=0, discoveries=0;
        OllamaProvider.prototype.discover=async()=>{
            if(++discoveries===2 && process.env.FRAMER_SESSION_FIXTURE_INTERRUPT==='pause') {
                const now=Date.now;
                Date.now=()=>now()+301000;
            }
            return [{model,digest}];
        };
        OllamaProvider.prototype.generate=async input=>{
            assert.equal(input.expectedModelDigest,digest);
            if(process.env.FRAMER_SESSION_FIXTURE_INTERRUPT==='1') process.exit(86);
            const action=actions[calls++];
            assert.ok(action);
            return {capability:{provider:'ollama',model,digest,dataBoundary:'local'},outcome:'complete',
                output:JSON.stringify(action),usage:{inputTokens:32,outputTokens:16}};
        };
        children.execFile=(_file,args,_options,callback)=>setImmediate(()=>callback(null,args[4]==='image'?podmanImage:'true',''));
        children.spawn=(file,args)=>{
            assert.notEqual(process.env.FRAMER_SESSION_FIXTURE_INTERRUPT,'pause','A stale attempt must never dispatch');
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
                const multiplier=/^module\\.exports = x => x \\* ([23]);\\n$/.exec(input.source);
                assert.ok(multiplier);
                child.stdout.end(JSON.stringify(input.args[0]*Number(multiplier[1])));
                child.emit('close',0);
            }));
            return child;
        };
    `);
    const call=(interrupt,...argv)=>spawnSync(process.execPath,['--require',preload,cli,'develop',...argv],{
        cwd:repo,timeout:20000,encoding:'utf8',env:{...env,FRAMER_SESSION_FIXTURE_INTERRUPT:interrupt==='pause'?'pause':interrupt?'1':'0'},
    });
    const bundle=path.join(dir,'review.json');
    const prepared=call(false,'prepare','Triple the input','--source',source,'--source',candidate,'--source',independent,
        '--allow-edit',source,'--protected-test',candidate,'--protected-test',independent,
        '--candidate-spec',candidate,'--independent-spec',independent,'--model',model,'--model-digest',modelDigest,
        '--acceptance','Return triple the input','--output',bundle);
    assert.equal(prepared.status,0,prepared.stderr);
    const report=JSON.parse(prepared.stdout);
    const binding=['--source-revision',report.sourceRevision,'--packet-sha256',report.packetSha256,'--proposal-sha256',report.proposalSha256];
    const approve=name=>{
        const result=path.join(dir,name);
        const approved=call(false,'approve',bundle,...binding,'--confirm-native','--output',result);
        assert.equal(approved.status,0,approved.stderr);
        return result;
    };
    const inspect=directory=>{
        const result=call(false,'inspect',directory);
        assert.equal(result.status,0,result.stderr);
        return JSON.parse(result.stdout);
    };
    const restart=(prior,approval,output)=>call(false,'restart',prior,bundle,...binding,'--approval',approval,'--output',output);
    return {dir,repo,original,bundle,binding,call,approve,inspect,restart};
}

test('persists interrupted work, requires fresh restart approval and denies superseded and terminal replay',
    {skip:process.platform!=='win32'},t=>{
    const f=fixture(t);
    const approval=f.approve('original-approval.json'), tooEarly=f.approve('preissued-approval.json');
    const prior=path.join(f.dir,'prior'), next=path.join(f.dir,'next');
    const crashed=f.call(true,'run',f.bundle,...f.binding,'--approval',approval,'--output',prior);
    assert.equal(crashed.status,86,crashed.stdout+'\n'+crashed.stderr);
    const active=f.inspect(prior);
    assert.equal(active.status,'active');
    assert.equal(active.stage,'baseline-1');
    assert.equal(active.candidateRevision,undefined);
    assert.equal(active.evidence,undefined);
    assert.deepEqual(active.nextLegalActions,['wait']);
    assert.equal(active.restartEligibility.eligible,false);
    assert.equal(active.restartEligibility.reason,'active');
    assert.ok(active.diagnostics.reservationVsExecution.reservedOperations>=1);
    assert.equal(active.diagnostics.reservationVsExecution.executedModelResponses,0);
    assert.match(f.restart(prior,tooEarly,next).stderr,/attempt is active/);
    const db=new Database(path.join(prior,'run.sqlite'));
    try {
        // Move this disposable fixture's lease deadline into the past without waiting five minutes.
        db.prepare('UPDATE runtime_lease_v1 SET expires_at=? WHERE run_id=?').run(Date.now()-1,active.attempt.runId);
    } finally {db.close();}
    const interrupted=f.inspect(prior);
    assert.equal(interrupted.status,'interrupted');
    assert.deepEqual(interrupted.nextLegalActions,['restart-with-fresh-approval']);
    assert.equal(interrupted.restartEligibility.eligible,true);
    assert.equal(interrupted.restartEligibility.reason,'interrupted');
    assert.match(f.restart(prior,approval,next).stderr,/already consumed/);
    assert.match(f.restart(prior,tooEarly,next).stderr,/fresh approval issued after/);
    assert.equal(fs.existsSync(next),false);
    const fresh=f.approve('fresh-approval.json');
    fs.appendFileSync(path.join(f.repo,source),'// stale source\n');
    assert.match(f.restart(prior,fresh,next).stderr,/source or protected tests changed/);
    fs.writeFileSync(path.join(f.repo,source),f.original);
    const run=f.restart(prior,fresh,next);
    assert.equal(run.status,0,run.stdout+'\n'+run.stderr);
    const completed=JSON.parse(run.stdout);
    assert.equal(completed.status,'verified-candidate');
    assert.notEqual(completed.runId,active.attempt.runId);
    const old=f.inspect(prior);
    assert.equal(old.status,'superseded');
    assert.equal(old.restart.runId,completed.runId);
    const terminal=f.inspect(next);
    assert.equal(terminal.status,'terminal');
    assert.equal(terminal.outcome,'verified-candidate');
    assert.equal(terminal.attempt.restartOf,active.attempt.runId);
    assert.equal(terminal.candidateRevision,completed.revision);
    assert.equal(terminal.diff,completed.diff);
    assert.equal(terminal.evidence,completed.evidence);
    assert.deepEqual(terminal.nextLegalActions,['inspect-evidence','review-candidate-diff']);
    assert.equal(terminal.diagnostics.reason,'verified-candidate');
    assert.equal(terminal.diagnostics.loopReason,'verified-candidate');
    assert.equal(terminal.diagnostics.reportedUsage.modelResponses,2);
    assert.deepEqual(terminal.diagnostics.reportedUsage.input,{reports:2,tokens:64});
    assert.ok(terminal.diagnostics.reservedOperations>terminal.diagnostics.reportedUsage.modelResponses);
    assert.deepEqual(terminal.diagnostics.checks.map(item=>[item.phase,item.passed]),
        [['baseline',false],['candidate',true],['independent',true]]);
    assert.deepEqual(terminal.diagnostics.checkSummary,{
        baseline:{total:1,passed:0,failed:1},
        candidate:{total:1,passed:1,failed:0},
        independent:{total:1,passed:1,failed:0},
    });
    assert.equal(terminal.diagnostics.reservationVsExecution.executedChecks,3);
    assert.equal(terminal.restartEligibility.eligible,false);
    assert.equal(terminal.artifactIntegrity.find(item=>item.name==='candidate.json')?.status,'valid');
    assert.equal(terminal.artifactIntegrity.find(item=>item.name==='review.diff')?.status,'valid');
    assert.ok(terminal.artifacts.some(file=>file.name==='candidate.json' && file.bytes>0));
    const replay=f.approve('unused-approval.json'), replayPath=path.join(f.dir,'replay');
    assert.match(f.restart(prior,replay,replayPath).stderr,/attempt is superseded/);
    assert.match(f.restart(next,replay,replayPath).stderr,/attempt is terminal/);
    assert.equal(fs.existsSync(replayPath),false);
    assert.equal(fs.existsSync(replay+'.consumed'),false);
    fs.renameSync(terminal.evidence,terminal.evidence+'.unpublished');
    const journalOnly=f.inspect(next);
    assert.equal(journalOnly.status,'terminal');
    assert.equal(journalOnly.outcome,'completed');
    assert.deepEqual(journalOnly.nextLegalActions,['prepare-fresh-review']);
    assert.match(f.restart(next,replay,replayPath).stderr,/attempt is terminal/);
    assert.equal(fs.readFileSync(path.join(f.repo,source),'utf8'),f.original);
});

test('a paused pre-admission attempt cannot dispatch after restart eligibility',t=>{
    const f=fixture(t);
    const approval=f.approve('timed-approval.json'),run=path.join(f.dir,'pre-admission-timeout');
    const failed=f.call('pause','run',f.bundle,...f.binding,'--approval',approval,'--output',run);
    assert.equal(failed.status,1,failed.stderr);
    const outcome=JSON.parse(failed.stdout);
    assert.match(outcome.error,/expired or was superseded before dispatch/);
    const inspected=f.inspect(run);
    assert.equal(inspected.status,'terminal');
    assert.deepEqual(inspected.nextLegalActions,['inspect-evidence','prepare-fresh-review']);
    assert.equal(fs.existsSync(path.join(run,'run.sqlite')),false);
    assert.equal(fs.existsSync(approval+'.consumed'),false);

    const saved=JSON.parse(fs.readFileSync(outcome.evidence,'utf8'));
    saved.status='no-progress';
    saved.terminalReason='no-progress';
    saved.actionTrace={entries:[{step:1,operation:'read',outcome:'rejected',reason:'PRIVATE_TEXT',path:'PRIVATE_TEXT'}],
        truncated:false,terminal:{step:1,reason:'no-progress'}};
    fs.writeFileSync(outcome.evidence,JSON.stringify(saved));
    const previous=f.inspect(run);
    assert.equal(previous.outcome,'no-progress');
    assert.deepEqual(previous.nextLegalActions,['inspect-evidence','prepare-fresh-review']);
    assert.deepEqual(previous.diagnostics.lastActions,[{step:1,operation:'read',outcome:'rejected'}]);
    assert.doesNotMatch(JSON.stringify(previous),/PRIVATE_TEXT|promote/);

    fs.writeFileSync(outcome.evidence,'{NOT_JSON_PRIVATE_SECRET');
    const corruptEvidence=f.inspect(run);
    assert.equal(corruptEvidence.status,'terminal');
    assert.equal(corruptEvidence.restartEligibility.eligible,false);
    assert.equal(corruptEvidence.evidence,undefined);
    assert.equal(corruptEvidence.artifactIntegrity.find(item=>item.name==='evidence.json')?.status,'corrupt');
    assert.equal(corruptEvidence.artifactIntegrity.find(item=>item.name==='evidence.json')?.reason,'invalid-json');
    assert.doesNotMatch(JSON.stringify(corruptEvidence),/PRIVATE_SECRET/);
    const deniedRestart=f.restart(run,f.approve('after-corrupt-evidence.json'),path.join(f.dir,'denied-after-corrupt'));
    assert.notEqual(deniedRestart.status,0);
});

test('inspect reports tampered and corrupt candidate artifacts without mutating state',
    {skip:process.platform!=='win32'},t=>{
    const f=fixture(t);
    const approval=f.approve('inspect-tamper.json'), run=path.join(f.dir,'inspect-tamper');
    const executed=f.call(false,'run',f.bundle,...f.binding,'--approval',approval,'--output',run);
    assert.equal(executed.status,0,executed.stderr);
    const candidateFile=path.join(run,'candidate.json');
    const originalCandidate=fs.readFileSync(candidateFile,'utf8');
    const tampered=JSON.parse(originalCandidate);
    tampered.revision='0'.repeat(64);
    fs.writeFileSync(candidateFile,JSON.stringify(tampered));
    const afterTamper=f.inspect(run);
    assert.equal(afterTamper.candidate,undefined);
    assert.equal(afterTamper.artifactIntegrity.find(item=>item.name==='candidate.json')?.status,'tampered');
    assert.equal(afterTamper.artifactIntegrity.find(item=>item.name==='candidate.json')?.reason,'revision-mismatch');
    assert.ok(!afterTamper.nextLegalActions.includes('review-candidate-diff'));

    fs.writeFileSync(candidateFile,'{bad-json');
    const afterCorrupt=f.inspect(run);
    assert.equal(afterCorrupt.artifactIntegrity.find(item=>item.name==='candidate.json')?.status,'corrupt');
    assert.equal(afterCorrupt.artifactIntegrity.find(item=>item.name==='candidate.json')?.reason,'invalid-json');
    assert.equal(fs.readFileSync(path.join(f.repo,source),'utf8'),f.original);
});
