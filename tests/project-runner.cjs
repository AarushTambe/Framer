const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const Database=require('better-sqlite3');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const load=name=>require(path.join(build,'v2/runtime',name+'.js'));
const {createSourceManifest}=load('source-manifest');
const {prepareRealProjectProfile}=load('project-profile');
const {verifyProjectAcceptance,verifyRealProjectCandidate}=load('project-runner');
const {readProjectOracle}=load('project-podman');
const {projectObserverProgram}=load('project-observer');
const ts=require('typescript');
const {RunLeaseStore}=load('run-lease');
const {RunBudgetStore}=load('run-budget');
const sha=value=>createHash('sha256').update(value).digest('hex');
function entry(path,text) {
    const bytes=Buffer.from(text);
    return {path,bytes:bytes.length,sha256:sha(bytes),contentBase64:bytes.toString('base64')};
}
function fixture(t,source='export const value = (n = 0) => n + 2;',options={}) {
    const lock=entry('package-lock.json','{"lockfileVersion":3,"packages":{}}');
    const config=entry('tsconfig.json','{"compilerOptions":{"strict":true}}');
    const candidateTest=options.legacy?'tests/candidate.test.cjs':'tests/candidate.oracle.json', independentTest='tests/independent.oracle.json';
    const cases=[{entry:'src/app.ts',name:'value',args:[],expected:2}];
    const oracle=JSON.stringify({schemaVersion:1,cases});
    const independentCases=[{entry:'src/app.ts',name:'value',args:[1],expected:3}];
    const independentOracle=JSON.stringify({schemaVersion:1,cases:options.twoIndependentCases?
        [...independentCases,{entry:'src/app.ts',name:'value',args:[2],expected:4}]:independentCases});
    const base=createSourceManifest([lock,config,entry('src/app.ts','export const value = (n = 0) => n + 1;'),
        entry(candidateTest,options.legacy?'require("node:test")':oracle),entry(independentTest,independentOracle)]);
    const candidate=createSourceManifest(base.files.map(file=>file.path==='src/app.ts'?entry(file.path,source):file));
    const imageDigest='1'.repeat(64), dependencyLayerDigest='2'.repeat(64);
    const profile=prepareRealProjectProfile(base,{repoRootId:'fixture',imageDigest,dependencyLayerDigest,
        lockfilePath:lock.path,lockfileSha256:lock.sha256,tsconfigPath:config.path,tsconfigSha256:config.sha256,
        editablePaths:['src/app.ts'],expectedAbsentPaths:[],protectedTestPaths:[candidateTest,independentTest],
        compileArgv:['/usr/local/bin/node','/workspace/node_modules/typescript/bin/tsc','--project','/workspace/tsconfig.json','--noEmit','--incremental','false'],
        testArgv:['/usr/local/bin/node','--test','--test-concurrency=1','/workspace/'+candidateTest,'/workspace/'+independentTest],
        cwd:'/workspace',network:'none',envAllowlist:['NODE_ENV=test'],maxDiagnosticBytes:4096,timeoutMs:7000,memoryMb:512,pidsLimit:64});
    const db=new Database(':memory:');
    t.after(()=>db.close());
    const {lease}=new RunLeaseStore(db).acquire('project-run','worker','start',30000);
    const budget=new RunBudgetStore(db);
    budget.initialize('project-run','worker',lease.fence,{wallMs:20000,toolCalls:4,modelCalls:0,modelTokens:0,retries:0,outputBytes:16384});
    const requests=[];
    const sandbox={inspect:async digest=>({rootless:true,imageDigest:digest,dependencyLayers:[dependencyLayerDigest],lockfileSha256:lock.sha256}),
        execute:async input=>{requests.push(input);return {exitCode:0,diagnostics:'',cleanupConfirmed:true,compiledPaths:['src/app.ts']};},
        verifyIndependent:async input=>{
            requests.push(input);
            const modules=input.files.filter(file=>file.path.endsWith('.ts')).map(file=>[file.path.replace(/\.ts$/,'.js'),
                ts.transpileModule(Buffer.from(file.contentBase64,'base64').toString(),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText]);
            const passed=readProjectOracle(input.oracleInputs,new Set(input.files.map(file=>file.path))).every(testCase=>{
                const run=spawnSync(process.execPath,['--permission','-e',projectObserverProgram],{
                    input:JSON.stringify({modules,entry:testCase.entry.replace(/\.ts$/,'.js'),name:testCase.name,args:testCase.args,timeoutMs:1000}),
                    encoding:'utf8',timeout:3000,windowsHide:true,
                });
                return run.status===0 && JSON.parse(run.stdout)===testCase.expected;
            });
            return {passed,cleanupConfirmed:true};
        }};
    const verification={base,candidate,candidateRevision:candidate.sha256,profile,signatureKey:'3'.repeat(64),
        independentTestPaths:[independentTest],signal:new AbortController().signal,sandbox,
        authority:{runId:'project-run',owner:'worker',fence:lease.fence,budget,assertAuthorized(binding){
            assert.equal(binding.baseRevision,base.sha256);
            assert.equal(binding.profileSha256,profile.profileSha256);
        }}};
    return {options:verification,requests,candidateTest,independentTest};
}
test('admitted project checks isolate test selections and sign the exact accepted candidate',async t=>{
    const {options,requests,candidateTest,independentTest}=fixture(t);
    const result=await verifyRealProjectCandidate(options);
    assert.equal(result.status,'verified');
    assert.match(verifyProjectAcceptance(result.body,result.signature,options.signatureKey),/^[a-f0-9]{64}$/);
    assert.throws(()=>verifyProjectAcceptance({...result.body,candidateRevision:'a'.repeat(64)},result.signature,options.signatureKey));
    assert.deepEqual(requests.map(request=>request.files.filter(file=>file.path.startsWith('tests/')).map(file=>file.path)),
        [[],[],[]]);
    assert.deepEqual(requests.map(request=>request.argv?.at(-1)),['false',undefined,undefined]);
    assert.deepEqual(requests[1].oracleInputs.map(file=>file.path),[candidateTest]);
    assert.deepEqual(requests[2].oracleInputs.map(file=>file.path),[independentTest]);
    assert.ok(requests.every(request=>request.network==='none' && request.readOnlyRoot && !request.writableDependencies && !request.hostMounts.length));
    await assert.rejects(verifyRealProjectCandidate(options),/budget denied/);
});

test('an exit-only test pass and diagnostic suppression cannot earn exact acceptance',async t=>{
    const old=fixture(t,undefined,{legacy:true});
    const result=await verifyRealProjectCandidate(old.options);
    assert.equal(result.status,'failed');
    assert.equal(result.phase,'candidate-test');
    assert.match(result.diagnostics,/protected host oracle/);
    assert.equal(old.requests.length,2);
    const suppressed=fixture(t,'// @ts-nocheck\nexport const value: number = "bad";');
    await assert.rejects(verifyRealProjectCandidate(suppressed.options),/diagnostic suppression/);
    assert.equal(suppressed.requests.length,0);
});

test('reserves all host oracle case launches before independent dispatch',async t=>{
    const f=fixture(t,undefined,{twoIndependentCases:true});
    await assert.rejects(verifyRealProjectCandidate(f.options),/verification budget denied/);
    assert.deepEqual(f.requests.map(request=>request.oracleInputs?.map(file=>file.path)),[undefined,[f.candidateTest]]);
});

test('the installed compiler rejects a fixture type error and covers the corrected source',async t=>{
    const before=fixture(t,'export const value = (): number => "bad";');
    const after=fixture(t,'export const value = (n = 0): number => n + 2;');
    for (const f of [before,after]) {
        const execute=f.options.sandbox.execute;
        f.options.sandbox.execute=async input=>{
            if (input.phase!=='compile') return execute(input);
            const workspace=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-project-tsc-test-'));
            t.after(()=>fs.rmSync(workspace,{recursive:true}));
            for (const file of input.files) {
                const filename=path.join(workspace,file.path);
                fs.mkdirSync(path.dirname(filename),{recursive:true});
                fs.writeFileSync(filename,Buffer.from(file.contentBase64,'base64'),{flag:'wx'});
            }
            const tsc=require.resolve('typescript/bin/tsc');
            const args=[tsc,'--project',path.join(workspace,'tsconfig.json'),'--noEmit','--incremental','false','--listFiles'];
            const processResult=spawnSync(process.execPath,args,{cwd:workspace,timeout:input.timeoutMs,maxBuffer:65536,encoding:'utf8',
                windowsHide:true,env:{SystemRoot:process.env.SystemRoot??'',TZ:'UTC'}});
            if (processResult.error) throw processResult.error;
            const lines=processResult.stdout.split(/\r?\n/);
            const compiledPaths=lines.filter(line=>path.isAbsolute(line)).map(line=>path.relative(workspace,line).replaceAll('\\','/'))
                .filter(file=>input.files.some(entry=>entry.path===file));
            return {exitCode:processResult.status,diagnostics:lines.filter(line=>line.includes('error TS')).join('\n'),
                compiledPaths,cleanupConfirmed:true};
        };
    }
    const rejected=await verifyRealProjectCandidate(before.options);
    assert.equal(rejected.phase,'compile');
    assert.match(rejected.diagnostics,/TS2322/);
    assert.equal((await verifyRealProjectCandidate(after.options)).status,'verified');
});

test('scope, wrong dependency image and unconfirmed cleanup fail before acceptance',async t=>{
    const {options,requests,candidateTest}=fixture(t);
    const tampered=createSourceManifest(options.candidate.files.map(file=>file.path===candidateTest?entry(file.path,'tampered'):file));
    await assert.rejects(verifyRealProjectCandidate({...options,candidate:tampered,candidateRevision:tampered.sha256}),/reviewed project scope/);
    const inspect=options.sandbox.inspect;
    await assert.rejects(verifyRealProjectCandidate({...options,sandbox:{...options.sandbox,
        inspect:async digest=>({...await inspect(digest),dependencyLayers:[]})}}),/immutable project image/);
    assert.equal(requests.length,0);
    const next=fixture(t);
    next.options.sandbox.execute=async()=>({exitCode:0,diagnostics:'',cleanupConfirmed:false});
    await assert.rejects(verifyRealProjectCandidate(next.options),/cleanup could not be confirmed/);
    const omitted=fixture(t);
    omitted.options.sandbox.execute=async()=>({exitCode:0,diagnostics:'',cleanupConfirmed:true,compiledPaths:[]});
    await assert.rejects(verifyRealProjectCandidate(omitted.options),/did not cover/);
});
