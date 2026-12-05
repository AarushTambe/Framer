const assert=require('node:assert/strict');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const path=require('node:path');
const test=require('node:test');
const {startControlledGateway}=require('../scripts/start-controlled-gateway.cjs');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const {qualifyFreeLlmApi}=require(path.join(build,'v2/inference/freellmapi-qualification.js'));

test('controlled gateway authenticates one fixed probe and closes every other route',async t=>{
    const token=randomBytes(24).toString('hex');
    const model='nvidia/nemotron-3-ultra-550b-a55b:free';
    const gate='kilo-nemotron-v1';
    const kiloQualification={schemaVersion:1,gate,policy:'synthetic-only',platform:'kilo',model,
        credential:'anonymous',maxOutputTokens:96,maxAttempts:1};
    let dispatched=0;
    const server=startControlledGateway({token,port:0,kiloQualification,async runKiloQualification(body){
        dispatched++;
        assert.equal(body.model,'kilo:'+model);
        assert.deepEqual(body.messages,[{role:'user',content:'Reply with exactly FRAMER_KILO_OK.'}]);
        return {status:200,body:{model,upstream_reported_model:model,
            choices:[{message:{content:'FRAMER_KILO_OK'},finish_reason:'stop'}]}};
    }});
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
    const port=server.address().port;
    const url='http://127.0.0.1:'+port;
    assert.equal((await fetch(url+'/v1/framer/qualification')).status,401);
    const auth={Authorization:'Bearer '+token};
    assert.equal((await fetch(url+'/v1/models',{headers:auth})).status,404);
    assert.equal((await fetch(url+'/v1/framer/qualification',{headers:{...auth,Origin:'https://foreign.invalid'}})).status,403);
    assert.equal(dispatched,0);
    assert.equal((await qualifyFreeLlmApi({token,port})).outcome,'passed');
    assert.equal((await qualifyFreeLlmApi({token,port})).httpStatus,409);
    assert.equal(dispatched,1);
});
