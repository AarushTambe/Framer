const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const load = name => require(path.join(build,'v2/runtime',name+'.js'));
const {captureSources} = load('source-manifest');
const {freezePacket,verifyPacket} = load('packet-seal');
const {prepareNativeDevelopment} = load('native-development');
const {reviewPlan} = load('plan-approval');

function fixture(t) {
    const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-native-prepare-'));
    t.after(()=>fs.rmSync(parent,{recursive:true}));
    const root = path.join(parent,'repo');
    fs.mkdirSync(root); fs.mkdirSync(path.join(root,'src')); fs.mkdirSync(path.join(root,'tests'));
    const source = 'src/answer.ts', check = 'tests/answer.cjs';
    fs.writeFileSync(path.join(root,source),'export const answer = 1;\n');
    // Deliberately fails if executed. Preparation must only capture these bytes.
    fs.writeFileSync(path.join(root,check),'throw new Error("must not execute during preparation");\n');
    const paths = [source,check], base = captureSources(root,paths);
    const requirement = 'Set answer to 2 in src/answer.ts';
    const criteria = ['The answer is 2'];
    const packet = freezePacket({implementationPacket:{authoritativeTask:{rawTask:requirement,
        specificationCompleteness:'ARCHITECT_SPECIFIED',unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
        authoritativeAcceptanceCriteria:{status:'POPULATED',items:criteria}},persistentProjectState:{},repositoryFacts:{},framerAnalysis:{},diagnosticTelemetry:{}}},base.sha256);
    const request = {model:'local-fixture:7b',editablePaths:[source],protectedTests:[check]};
    return {parent,root,source,check,paths,base,requirement,criteria,packet,request};
}

test('native preparation binds exact source, protected tests and local model without issuing execution authority',t=>{
    const f=fixture(t);
    const result=prepareNativeDevelopment(f.base,f.packet,f.request);
    assert.equal(result.scope.status,'execution-gated');
    assert.equal(result.scope.capacity,'expanded');
    assert.deepEqual(result.scope.protectedTests,[f.check]);
    assert.deepEqual(result.scope.sources,f.base.files.map(({path,sha256,bytes})=>({path,sha256,bytes})));
    assert.equal(result.review.status,'review-required');
    assert.deepEqual(result.review.executionModes,['fixture','assisted']);
    assert.equal(result.bundle.packet.sourceRevision,f.base.sha256);
    assert.deepEqual(JSON.parse(result.bytes),result.bundle);
    assert.equal(reviewPlan(result.bundle,{expectedRevision:f.base.sha256,expectedSha256:result.bundle.packet.sha256}).proposalSha256,result.review.proposalSha256);
    assert.equal(captureSources(f.root,f.paths).sha256,f.base.sha256);
    const tampered=JSON.parse(result.bytes);
    tampered.packet.implementationPacket.repositoryFacts.nativeDevelopmentRequest.requestedEditablePaths.push(f.check);
    assert.throws(()=>verifyPacket(tampered.packet,f.base.sha256,result.bundle.packet.sha256),/SHA-256 mismatch/);
    for (const request of [{...f.request,editablePaths:[f.check]}, {...f.request,protectedTests:[]},
        {...f.request,editablePaths:['other.ts']},{...f.request,model:'cloud-model'}, {...f.request,protectedTests:[f.check,f.check]}]) {
        assert.throws(()=>prepareNativeDevelopment(f.base,f.packet,request),/Select a local model/);
    }
    fs.appendFileSync(path.join(f.root,f.source),'// changed\n');
    assert.throws(()=>prepareNativeDevelopment(captureSources(f.root,f.paths),f.packet,f.request),/revision/i);
});

test('native CLI prepares a new review bundle, preserves source and refuses overwrite or unqualified execution',t=>{
    const f=fixture(t);
    const output=path.join(f.parent,'review.json');
    const cli=path.join(build,'cli/index.js');
    const run=(...args)=>spawnSync(process.execPath,[cli,'develop',...args],{cwd:f.root,encoding:'utf8',timeout:30000});
    const args=['prepare',f.requirement,'--source',f.source,'--source',f.check,'--allow-edit',f.source,
        '--protected-test',f.check,'--acceptance',f.criteria[0],'--model',f.request.model,'--output',output];
    const prepared=run(...args);
    assert.equal(prepared.status,0,prepared.stderr);
    const report=JSON.parse(prepared.stdout);
    assert.equal(report.execution,'blocked-unqualified');
    assert.equal(report.modelCalls,0); assert.equal(report.testsRun,0);
    assert.equal(report.sourceRevision,f.base.sha256);
    const original=fs.readFileSync(output,'utf8');
    const bundle=JSON.parse(original);
    assert.equal(reviewPlan(bundle,{expectedRevision:f.base.sha256,expectedSha256:report.packetSha256}).proposalSha256,report.proposalSha256);
    assert.equal(run(...args).status,1);
    assert.equal(fs.readFileSync(output,'utf8'),original);
    assert.notEqual(run('run',output).status,0);
    const inside=path.join(f.root,'review.json');
    assert.equal(run(...args.slice(0,-1),inside).status,1);
    assert.equal(fs.existsSync(inside),false);
    assert.equal(captureSources(f.root,f.paths).sha256,f.base.sha256);
});
