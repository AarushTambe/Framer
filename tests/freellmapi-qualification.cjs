const assert=require('node:assert/strict');
const http=require('node:http');
const { once }=require('node:events');
const path=require('node:path');
const test=require('node:test');
const Database=require('better-sqlite3');
const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
const { qualifyFreeLlmApi }=require(path.join(build,'v2/inference/freellmapi-qualification.js'));
const { dispatchQualification }=require(path.join(build,'v2/inference/qualification-dispatch.js'));
const { QuotaLedger }=require(path.join(build,'v2/inference/quota.js'));

const model='nvidia/nemotron-3-ultra-550b-a55b:free';
const gate='kilo-nemotron-v1';
const token='fixture-passphrase-for-gateway';
const policy={schemaVersion:1,gate,policy:'synthetic-only',platform:'kilo',model,
    credential:'anonymous',maxOutputTokens:96,maxAttempts:1};

test('qualification attests the exact route before sending the fixed synthetic text',async t=>{
    let mode='pass';
    let posts=0;
    const server=http.createServer(async(req,res)=>{
        if(req.headers.authorization!=='Bearer '+token){res.writeHead(401).end();return;}
        if(req.url==='/v1/framer/qualification') {
            if(mode==='absent'){res.writeHead(404).end();return;}
            if(mode==='timeout')return;
            res.end(JSON.stringify(mode==='wrong-policy'?{...policy,credential:'account'}:policy));return;
        }
        assert.equal(req.url,'/v1/chat/completions');
        posts++;
        const chunks=[];
        for await(const chunk of req)chunks.push(chunk);
        assert.equal(req.headers['x-framer-qualification'],gate);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks)),{
            model:'kilo:'+model,messages:[{role:'user',content:'Reply with exactly FRAMER_KILO_OK.'}],
            stream:false,max_tokens:96,
        });
        if(mode==='redirect'){res.writeHead(302,{Location:'/unapproved'}).end();return;}
        if(mode==='limited'){res.writeHead(429,{'Retry-After':'25'}).end();return;}
        if(mode==='gateway-timeout'){res.writeHead(504).end();return;}
        const headers={'X-Framer-Qualification':gate,'X-Routed-Via':(mode==='wrong-route'?'different':'kilo')+'/'+model};
        if(mode==='fallback')headers['X-Fallback-Attempts']='1';
        res.writeHead(200,headers);
        res.end(JSON.stringify({model,upstream_reported_model:model.slice(0,-5),
            choices:[{message:{content:mode==='mismatch'?'UNAPPROVED ANSWER':'FRAMER_KILO_OK'},finish_reason:'stop'}],
            ...(mode==='unknown'?{}:{usage:{prompt_tokens:12,completion_tokens:5}}),
        }));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
    const config={token,port:server.address().port,timeoutMs:1500};
    await assert.rejects(qualifyFreeLlmApi({...config,token:''}),{code:'invalid'});
    await assert.rejects(qualifyFreeLlmApi({...config,token:'wrong-private-token'}),{code:'unavailable'});
    mode='absent';
    await assert.rejects(qualifyFreeLlmApi(config),{code:'unavailable'});
    mode='wrong-policy';
    await assert.rejects(qualifyFreeLlmApi(config),{code:'protocol'});
    mode='timeout';
    await assert.rejects(qualifyFreeLlmApi({...config,timeoutMs:100}),{code:'timeout'});
    const cancel=new AbortController();
    const outstanding=qualifyFreeLlmApi({...config,signal:cancel.signal});
    cancel.abort();
    await assert.rejects(outstanding,{code:'cancelled'});
    assert.equal(posts,0);
    mode='pass';
    const passed=await qualifyFreeLlmApi(config);
    assert.equal(passed.outcome,'passed');
    assert.equal(passed.upstreamReportedModel,model.slice(0,-5));
    assert.deepEqual(passed.usage,{inputTokens:12,outputTokens:5});
    assert.equal(JSON.stringify(passed).includes(token),false);
    mode='unknown';
    assert.deepEqual((await qualifyFreeLlmApi(config)).usage,{inputTokens:null,outputTokens:null});
    mode='limited';
    const limited=await qualifyFreeLlmApi(config);
    assert.equal(limited.outcome,'rate-limited');
    assert.equal(limited.retryAfterSeconds,25);
    mode='gateway-timeout';
    assert.equal((await qualifyFreeLlmApi(config)).outcome,'timeout');
    mode='wrong-route';
    await assert.rejects(qualifyFreeLlmApi(config),{code:'protocol'});
    mode='fallback';
    await assert.rejects(qualifyFreeLlmApi(config),{code:'protocol'});
    mode='redirect';
    assert.equal((await qualifyFreeLlmApi(config)).httpStatus,302);
    mode='mismatch';
    const mismatch=await qualifyFreeLlmApi(config);
    assert.equal(mismatch.outcome,'quality-mismatch');
    assert.equal(JSON.stringify(mismatch).includes('UNAPPROVED ANSWER'),false);
    assert.equal(posts,8);

    const db=new Database(':memory:');
    t.after(()=>db.close());
    const ledger=new QuotaLedger(db);
    const now=Date.now();
    const window={provider:'kilo',account:'anonymous-fixture',start:now-100,end:now+30_000,
        observed:0,pricing:'verified-zero'};
    const candidate={routeId:gate,provider:'kilo',model,boundary:'external',availability:'verified',
        price:'verified-zero',format:'text',taskClass:'synthetic-smoke',successRate:1,samples:1,p95Ms:100,
        contextTokens:4096,approvedForPublicData:false,approvedForSyntheticData:true,resource:'available',
        capabilities:['synthetic-text'],maxOutputTokens:96,
        quota:{requests:{...window,group:'requests',limit:2},tokens:{...window,group:'tokens',limit:256}}};
    const exact={candidate,envelope:{inputTokens:32,outputTokens:96},run:signal=>qualifyFreeLlmApi({...config,signal})};
    const request={id:'dispatch',scopeDigest:'a'.repeat(64),deterministicAvailable:false,data:'synthetic',
        format:'text',taskClass:'synthetic-smoke',requiredContextTokens:128,minimumSuccessRate:1,
        minimumSamples:1,requiredCapabilities:['synthetic-text'],inputTokens:32,outputTokens:96,
        verification:{inputTokens:32,outputTokens:96}};
    mode='pass';
    assert.equal((await dispatchQualification(request,[exact],ledger)).receipt.outcome,'passed');
    assert.equal((await dispatchQualification(request,[exact],ledger)).status,'replay');
    assert.equal((await dispatchQualification({...request,id:'next'},[exact],ledger)).status,'queued');
    assert.equal(posts,9);
});
