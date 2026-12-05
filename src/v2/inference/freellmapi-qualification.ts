import http from 'node:http';
import { InferenceError } from './contracts';

const model = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const gate = 'kilo-nemotron-v1';
const policy = {
    schemaVersion: 1, gate, policy: 'synthetic-only', platform: 'kilo', model,
    credential: 'anonymous', maxOutputTokens: 96, maxAttempts: 1,
} as const;
const prompt = 'Reply with exactly FRAMER_KILO_OK.';

function record(value: unknown): Record<string,unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new InferenceError('protocol','FreeLLMAPI returned an unexpected qualification record.');
    }
    return value as Record<string,unknown>;
}

function tokenCount(value: unknown) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function retryAfter(value: string | undefined) {
    if (!value) return null;
    const seconds = /^\d{1,8}$/.test(value) ? Number(value) : Math.max(0,Math.ceil((Date.parse(value)-Date.now())/1000));
    return Number.isSafeInteger(seconds) ? seconds : null;
}

/** One fixed synthetic request, isolated from the product provider registry and project context. */
export async function qualifyFreeLlmApi(options: {token: string; port?: number; timeoutMs?: number; signal?: AbortSignal}) {
    const {token,port=3001,timeoutMs=65_000,signal:caller}=options;
    if (!/^[A-Za-z0-9_.-]{16,256}$/.test(token) ||
        !Number.isSafeInteger(port)||port<1||port>65535 ||
        !Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>65_000) {
        throw new InferenceError('invalid','Configure the rotated FreeLLMAPI token privately and use a bounded local qualification request.');
    }
    const started=performance.now();
    const timeout=AbortSignal.timeout(timeoutMs);
    const signal=caller ? AbortSignal.any([caller,timeout]) : timeout;
    const evidence = (httpStatus:number,upstreamReportedModel:string|null=null) => ({
        policy:gate,platform:'kilo',model,httpStatus,upstreamReportedModel,elapsedMs:Math.round(performance.now()-started),
    });

    async function request(path: string, body?: object) {
        const encoded=body===undefined?undefined:JSON.stringify(body);
        return new Promise<http.IncomingMessage>((resolve,reject)=>{
            const req=http.request({hostname:'127.0.0.1',port,path,method:body?'POST':'GET',agent:false,signal,
                headers:{Authorization:'Bearer '+token,Accept:'application/json',
                    ...(encoded?{'X-Framer-Qualification':gate,'Content-Type':'application/json',
                        'Content-Length':Buffer.byteLength(encoded)}:{})}},resolve);
            req.once('error',reject);
            req.end(encoded);
        });
    }

    async function json(response: http.IncomingMessage) {
        const chunks:Buffer[]=[];
        let bytes=0;
        for await (const data of response) {
            const chunk=Buffer.from(data);
            bytes+=chunk.length;
            if (bytes>64*1024) {
                response.destroy();
                throw new InferenceError('protocol','FreeLLMAPI qualification response exceeded 64 KiB.');
            }
            chunks.push(chunk);
        }
        try {
            return record(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
        } catch {
            throw new InferenceError('protocol','FreeLLMAPI returned an invalid qualification response.');
        }
    }

    try {
        const response=await request('/v1/framer/qualification');
        if (response.statusCode!==200) {
            response.destroy();
            throw new InferenceError('unavailable','The authenticated exact-route qualification gate is unavailable. No prompt was sent.');
        }
        const attestation=await json(response);
        if (Object.keys(attestation).length!==Object.keys(policy).length ||
            Object.entries(policy).some(([key,value])=>attestation[key]!==value)) {
            throw new InferenceError('protocol','FreeLLMAPI did not attest the exact synthetic route. No prompt was sent.');
        }
        const completion=await request('/v1/chat/completions',{
            model:'kilo:'+model,messages:[{role:'user',content:prompt}],stream:false,max_tokens:policy.maxOutputTokens,
        });
        if (completion.statusCode===429) {
            const seconds=retryAfter(completion.headers['retry-after']);
            completion.destroy();
            return {...evidence(429),outcome:'rate-limited' as const,retryAfterSeconds:seconds,
                usage:{inputTokens:null,outputTokens:null}};
        }
        if (completion.statusCode!==200) {
            completion.destroy();
            const outcome=completion.statusCode===504?'timeout' as const:'unavailable' as const;
            return {...evidence(completion.statusCode??0),outcome,usage:{inputTokens:null,outputTokens:null}};
        }
        if (completion.headers['x-framer-qualification']!==gate || completion.headers['x-routed-via']!=='kilo/'+model ||
            completion.headers['x-fallback-attempts']!==undefined) {
            completion.destroy();
            throw new InferenceError('protocol','FreeLLMAPI response did not prove the pinned route.');
        }
        const {choices,model:servingModel,upstream_reported_model:upstream,usage}=await json(completion);
        if (servingModel!==model||(upstream!==model&&upstream!==model.slice(0,-5))||
            !Array.isArray(choices)||choices.length!==1) {
            throw new InferenceError('protocol','FreeLLMAPI response reported an unexpected model or choices.');
        }
        const {message,finish_reason}=record(choices[0]);
        const {content}=record(message);
        if(typeof content!=='string'||(finish_reason!=='stop'&&finish_reason!=='length')) {
            throw new InferenceError('protocol','FreeLLMAPI response did not contain a terminal text completion.');
        }
        const counts = usage===undefined ? {} : record(usage);
        const inputTokens = counts.estimated===true ? null : tokenCount(counts.prompt_tokens);
        const outputTokens = counts.estimated===true ? null : tokenCount(counts.completion_tokens);
        if(outputTokens!==null&&outputTokens>policy.maxOutputTokens) {
            throw new InferenceError('protocol','FreeLLMAPI reported usage beyond the requested output limit.');
        }
        const outcome=finish_reason==='length'?'truncated':content.trim()==='FRAMER_KILO_OK'?'passed':'quality-mismatch';
        return {...evidence(200,upstream),outcome,usage:{inputTokens,outputTokens}};
    } catch(error) {
        if (caller?.aborted) throw new InferenceError('cancelled','FreeLLMAPI qualification was cancelled.');
        if (timeout.aborted) throw new InferenceError('timeout','FreeLLMAPI qualification timed out.');
        if (error instanceof InferenceError) throw error;
        throw new InferenceError('unavailable','The local FreeLLMAPI qualification connection failed.');
    }
}
