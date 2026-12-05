const http = require('node:http');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const tokenPattern = /^[A-Za-z0-9_.-]{16,256}$/;
const sha256 = value => createHash('sha256').update(value).digest();

function startControlledGateway({token,kiloQualification,runKiloQualification,port=3001}) {
    if (!tokenPattern.test(token)) throw new Error('Supply the rotated token in FRAMER_FREELLMAPI_TOKEN.');
    const expectedAuth = sha256('Bearer ' + token);
    if (kiloQualification?.gate!=='kilo-nemotron-v1' || kiloQualification.policy!=='synthetic-only' ||
        kiloQualification.model!=='nvidia/nemotron-3-ultra-550b-a55b:free' ||
        kiloQualification.platform!=='kilo' || kiloQualification.credential!=='anonymous' ||
        kiloQualification.maxAttempts!==1 || kiloQualification.maxOutputTokens!==96 ||
        typeof runKiloQualification!=='function') throw new Error('Build the reviewed FreeLLMAPI qualification helper.');
    let attempted=false;
    const server=http.createServer({requestTimeout:5000,headersTimeout:4000},async(req,res)=>{
        const host='127.0.0.1:'+req.socket.localPort;
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Content-Type','application/json');
        const reply=(status,value)=>{ if(!res.destroyed) {res.statusCode=status;res.end(JSON.stringify(value));} };
        if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==host||
            (req.headers.origin&&req.headers.origin!=='http://'+host)) {
            req.resume();reply(403,{error:'Direct local access required.'});return;
        }
        const auth=req.headersDistinct.authorization;
        if(auth?.length!==1 || auth[0].length>270 || !timingSafeEqual(sha256(auth[0]),expectedAuth)) {
            req.resume();reply(401,{error:'Authentication required.'});return;
        }
        if(req.method==='GET'&&req.url==='/v1/framer/qualification') {
            req.resume();reply(200,kiloQualification);return;
        }
        if(req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers['x-framer-qualification']!==kiloQualification.gate) {
            req.resume();reply(404,{error:'Only the fixed qualification route is available.'});return;
        }
        if(attempted){req.resume();reply(409,{error:'This process already accepted its single qualification request.'});return;}
        const controller=new AbortController();
        res.once('close',()=>{if(!res.writableEnded)controller.abort();});
        try {
            const chunks=[];
            let bytes=0;
            for await(const chunk of req) {
                bytes+=chunk.length;
                if(bytes>4096){reply(413,{error:'Qualification body is too large.'});return;}
                chunks.push(chunk);
            }
            let body;
            try {body=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {reply(400,{error:'Invalid qualification body.'});return;}
            if(attempted){reply(409,{error:'This process already accepted its single qualification request.'});return;}
            attempted=true;
            const result=await runKiloQualification(body,controller.signal);
            if(res.destroyed)return;
            if(result.retryAfter!==undefined)res.setHeader('Retry-After',result.retryAfter);
            if(result.status===200) {
                res.setHeader('X-Framer-Qualification',kiloQualification.gate);
                res.setHeader('X-Routed-Via',kiloQualification.platform+'/'+kiloQualification.model);
            }
            reply(result.status,result.body);
        } catch {
            reply(502,{error:'Qualification transport failed.'});
        }
    });
    return server.listen(port,'127.0.0.1');
}

async function main() {
    const token=process.env.FRAMER_FREELLMAPI_TOKEN??'';
    if (!tokenPattern.test(token)) throw new Error('Supply the rotated token in FRAMER_FREELLMAPI_TOKEN.');
    delete process.env.FRAMER_FREELLMAPI_TOKEN;
    const helper=path.resolve(__dirname,'../node_modules/.cache/framer-controlled-gateway/framer-kilo-qualification.js');
    const qualification=await import(pathToFileURL(helper).href);
    const server=startControlledGateway({token,...qualification});
    server.once('error',error=>{
        console.error(error.code==='EADDRINUSE'?'Port 3001 is in use. Stop its current owner before starting this controlled gateway.':'Controlled loopback startup failed.');
        process.exitCode=1;
    });
    const stop=()=>{server.close();server.closeAllConnections();};
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
    server.once('close',()=>{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);});
    server.once('listening',()=>console.log('Controlled qualification gateway listening on http://127.0.0.1:3001'));
}

module.exports={startControlledGateway};
if(require.main===module)main().catch(error=>{
    console.error(error.code==='ERR_MODULE_NOT_FOUND'?'Build the reviewed FreeLLMAPI helper using the Framer inference guide.':error.message);
    process.exitCode=1;
});
