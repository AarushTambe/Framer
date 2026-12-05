const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { OllamaProvider } = require(path.join(build, 'v2/inference/ollama.js'));

test('direct local inference validates discovery, streaming, usage, timeouts and cancellation', async (t) => {
    let mode = 'success';
    let generates = 0;
    let compiledPrompt;
    const model = 'fixture:latest';
    const server = createServer(async (req, res) => {
        if (req.url === '/api/tags') {
            res.end(JSON.stringify({ models: [
                { name: model, size: 10, digest: 'a'.repeat(64) },
                { name: 'otherwise-local', size: 10, digest: 'b'.repeat(64), remote_host: 'remote.invalid' },
            ] }));
            return;
        }
        generates++;
        const buffers = [];
        for await (const chunk of req) buffers.push(chunk);
        const input = JSON.parse(Buffer.concat(buffers));
        if (input.prompt.startsWith('{"schemaVersion":1,"purpose":"framer-model-context"')) {
            compiledPrompt = JSON.parse(input.prompt);
        }
        assert.equal(input.model, model);
        assert.equal(input.options.num_predict, 32);
        assert.equal(input.stream, true);
        const event = (response, done, extra = {}) => JSON.stringify({ model, response, done, ...extra }) + '\n';
        if (mode === 'redirect') { res.writeHead(302, { Location: '/unapproved' }).end(); return; }
        if (mode === 'hang') return;
        if (mode === 'invalid') { res.end(event('invalid', true, { done_reason: 'stop' })); return; }
        res.write(event('{"answer"', false));
        res.end(event(':42}', true, { done_reason: 'stop', prompt_eval_count: 9, eval_count: 6 }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;
    assert.throws(() => new OllamaProvider({ port, cloudDisabledAttested: false }), { code: 'invalid' });
    const provider = new OllamaProvider({ port, cloudDisabledAttested: true });
    assert.deepEqual((await provider.discover()).map(({ model, availability }) => [model, availability]), [[model, 'configured']]);
    const input = { model, prompt: 'synthetic', format: 'json', maxOutputTokens: 32, timeoutMs: 1000 };
    await assert.rejects(provider.generate({ ...input, model: 'otherwise-local' }), { code: 'unavailable' });
    assert.equal(generates, 0);
    const result = await provider.generate(input);
    assert.equal(result.capability.availability, 'verified');
    assert.deepEqual(result.usage, { inputTokens: 9, outputTokens: 6, source: 'provider' });
    assert.deepEqual(JSON.parse(result.output), { answer: 42 });
    const pieces = [];
    await provider.generate({ ...input, format: 'text', onText: (text) => pieces.push(text) });
    assert.deepEqual(pieces, ['{"answer"', ':42}']);
    mode = 'invalid';
    await assert.rejects(provider.generate(input), { code: 'protocol' });
    mode = 'redirect';
    const before = generates;
    await assert.rejects(provider.generate(input), { code: 'unavailable' });
    assert.equal(generates, before + 1);
    mode = 'hang';
    const stalled = provider.generate({ ...input, timeoutMs: 50 });
    await assert.rejects(provider.generate(input), { code: 'busy' });
    await assert.rejects(stalled, { code: 'timeout' });
    const controller = new AbortController();
    const pending = provider.generate({ ...input, signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { code: 'cancelled' });
    mode = 'success';
    const child = spawn(process.execPath, [path.join(build, 'cli/index.js'), 'infer-local', model, '--json', '--max-output', '32'], {
        env: { ...process.env, FRAMER_OLLAMA_PORT: String(port), FRAMER_OLLAMA_NO_CLOUD: '1' },
        timeout: 10_000,
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stdin.end('synthetic prompt');
    assert.equal((await once(child, 'close'))[0], 0);
    assert.equal(JSON.parse(Buffer.concat(chunks)).outcome, 'complete');

    const temp=fs.realpathSync(os.tmpdir());
    const root=fs.mkdtempSync(path.join(temp,'framer-local-context-'));
    t.after(()=>{
        assert.equal(path.dirname(fs.realpathSync(root)),temp);
        fs.rmSync(root,{recursive:true});
    });
    fs.writeFileSync(path.join(root,'answer.ts'),'export function answer() { return 42; }\n');
    const explain=spawn(process.execPath,[path.join(build,'cli/index.js'),'explain','Explain answer.ts','--local-model',
        model,'--output-reserve','32'],{
        cwd:root,env:{...process.env,FRAMER_OLLAMA_PORT:String(port),FRAMER_OLLAMA_NO_CLOUD:'1'},timeout:20000,
    });
    const output=[];
    const errors=[];
    explain.stdout.on('data',chunk=>output.push(chunk));
    explain.stderr.on('data',chunk=>errors.push(chunk));
    assert.equal((await once(explain,'close'))[0],0,Buffer.concat(errors).toString());
    assert.equal(JSON.parse(Buffer.concat(output)).outcome,'complete');
    assert.equal(compiledPrompt.authoritativeTask.rawTask,'Explain answer.ts');
    assert.ok(compiledPrompt.repositoryFacts.sourceRanges.some(range=>range.filePath==='answer.ts'));
    assert.equal(compiledPrompt.provenance.externalDataApproval,false);
});

test('expanded Ollama context is opt-in and enforces bounded requests',async t=>{
    const requests=[];
    const model='expanded-fixture:latest';
    const server=createServer(async(req,res)=>{
        if(req.url==='/api/tags'){
            res.end(JSON.stringify({models:[{name:model,size:10,digest:'a'.repeat(64)}]}));return;
        }
        const parts=[];
        for await(const part of req) parts.push(part);
        requests.push(JSON.parse(Buffer.concat(parts)));
        res.end(JSON.stringify({model,response:'{}',done:true,done_reason:'stop',prompt_eval_count:5000,eval_count:2})+'\n');
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const provider=new OllamaProvider({port:server.address().port,cloudDisabledAttested:true});
    const input={model,prompt:'x'.repeat(9000),format:'json',maxOutputTokens:2048,timeoutMs:1000};
    await assert.rejects(provider.generate(input),{code:'invalid'});
    await assert.rejects(provider.generate({...input,contextTokens:32768}),{code:'invalid'});
    await assert.rejects(provider.generate({...input,contextTokens:16384,maxOutputTokens:2049}),{code:'invalid'});
    await assert.rejects(provider.generate({...input,contextTokens:16384,prompt:'x'.repeat(12001)}),{code:'invalid'});
    await assert.rejects(provider.generate({...input,contextTokens:16384,expectedModelDigest:'b'.repeat(64)}),{code:'unavailable'});
    assert.equal(requests.length,0);
    assert.equal((await provider.generate({...input,contextTokens:16384,expectedModelDigest:'a'.repeat(64)})).outcome,'complete');
    assert.equal(requests[0].options.num_ctx,16384);
    assert.equal(requests[0].options.num_predict,2048);
    assert.equal(requests[0].keep_alive,0);
    await provider.generate({...input,prompt:'small',maxOutputTokens:32});
    assert.equal(requests[1].options.num_ctx,4096);
    assert.throws(()=>new OllamaProvider({port:server.address().port,cloudDisabledAttested:true,keepAliveSeconds:-1}),{code:'invalid'});
    assert.throws(()=>new OllamaProvider({port:server.address().port,cloudDisabledAttested:true,keepAliveSeconds:901}),{code:'invalid'});
    const sessionProvider=new OllamaProvider({port:server.address().port,cloudDisabledAttested:true,keepAliveSeconds:300});
    await sessionProvider.generate({...input,prompt:'small',maxOutputTokens:32});
    assert.equal(requests[2].keep_alive,300);
});
