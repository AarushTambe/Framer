const assert=require('node:assert/strict');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const {inspectAntigravityQualification}=require(path.join(build,'v2/runtime/antigravity-evidence.js'));
const input={expectedModel:'gemini-fixture',expectedWorkspace:path.join(os.tmpdir(),'agy-fixture'),exitCode:0,stderrBytes:0};
const init={event:'init',init:{cwd:input.expectedWorkspace,model:input.expectedModel,permission_mode:'request-review',tools:[]}};
const reply={event:'result',result:{conversation_id:'fixture',status:'SUCCESS',num_turns:1,response:'FRAMER_AGY_OK',
    usage:{input_tokens:14,output_tokens:7,total_tokens:21}}};
const wire=(...events)=>Buffer.from(events.map(event=>JSON.stringify(event)).join('\n')+'\n');

test('checks the bounded reported tool-free shape without treating a transcript as containment evidence',()=>{
    const progress={event:'step_update',step_update:{conversation_id:'fixture',step_index:1,state:'DONE',step_type:'agent_response'}};
    const evidence=inspectAntigravityQualification(wire(init,progress,reply),input);
    assert.equal(evidence.outcome,'synthetic-match');
    assert.equal(evidence.modelEvidence,'cli-model-override');
    assert.deepEqual(evidence.usage,{inputTokens:14,outputTokens:7,totalTokens:21});
    const mismatch=inspectAntigravityQualification(wire(init,{...reply,result:{...reply.result,response:'hidden-data'}}),input);
    assert.equal(mismatch.outcome,'quality-mismatch');
    assert.equal(JSON.stringify(mismatch).includes('hidden-data'),false);
});

test('rejects diagnostics, unexpected tools, malformed order, wrong workspace and incomplete transcripts',()=>{
    const safe=wire(init,reply);
    assert.throws(()=>inspectAntigravityQualification(safe,{...input,stderrBytes:1}),/diagnostics/);
    assert.throws(()=>inspectAntigravityQualification(safe,{...input,exitCode:1}),/unsuccessfully/);
    assert.throws(()=>inspectAntigravityQualification(safe,{...input,expectedModel:'another-model'}),/approved profile/);
    assert.throws(()=>inspectAntigravityQualification(safe,{...input,expectedWorkspace:os.tmpdir()}),/approved profile/);
    assert.throws(()=>inspectAntigravityQualification(wire(reply,init),input),/order/);
    assert.throws(()=>inspectAntigravityQualification(safe.subarray(0,-1),input),/terminate/);
    for(const event of [{step_type:'tool'},{step_type:'agent_response',subagent_info:{}},{step_type:'checkpoint',tool_name:'shell'}]) {
        const step={event:'step_update',step_update:{conversation_id:'fixture',step_index:1,state:'DONE',...event}};
        assert.throws(()=>inspectAntigravityQualification(wire(init,step,reply),input),/unexpected activity/);
    }
});
