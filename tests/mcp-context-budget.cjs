const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { getDb } = require('../dist/core/indexer/db');
const { FTS5Retriever } = require('../dist/core/retrieval/fts5');
const { ContextEngine } = require('../dist/core/context/engine');
const { createLinkedStateReader } = require('../dist/core/context/linked-state');
const { saveChatLedgerAssociation } = require('../dist/core/state/chatledger-binding');

const task = 'Trace reserveOutputTokens before assembling repository context';
const marker = 'FRAMER-MCP-BUDGET-FIXTURE';
const cli = path.resolve(__dirname, '../dist/cli/index.js');
const limits = { budget_tokens: 640, reserve_output_tokens: 160 };

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'framer-mcp-budget-'));
    t.after(() => fs.rmSync(root, {recursive:true,force:true}));
    fs.mkdirSync(path.join(root,'.framer'));
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'.framer/project.md'), '# Context fixture\nRead-only checkout. '+marker+'\n');
    fs.writeFileSync(path.join(root,'.framer/config.json'), JSON.stringify({tokenBudget:12000,tokenProfiles:{
        fixture:{bytesPerToken:2,promptOverheadTokens:24,toolOverheadTokens:40},
    }}));
    const code = '// '+marker+'\nexport function reserveOutputTokens(total: number, reserve: number) {\n    return total - reserve;\n}\n';
    fs.writeFileSync(path.join(root,'src/budget.ts'),code);
    const db=getDb(root);
    try {
        const put=db.prepare('INSERT INTO chunks(path,start_line,end_line,content,type) VALUES(?,?,?,?,?)');
        put.run('src/budget.ts',1,4,code,'code');
        for (let i=0;i<8;i++) {
            const content='// reserveOutputTokens example '+i+'\n'+('const value = reserveOutputTokens(4000, 300);\n'.repeat(14));
            fs.writeFileSync(path.join(root,'src/example'+i+'.ts'),content);
            put.run('src/example'+i+'.ts',1,15,content,'code');
        }
        put.run('src/unrelated.ts',1,1,'export const other = 42;','code');
    } finally { db.close(); }
    return root;
}

const args = [cli,'mcp'];
async function connect(root, env, linkedContext = false) {
    const client = new Client({name:'framer-budget-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,
        args:linkedContext ? [...args,'--linked-chatledger-context'] : args,cwd:root,env,stderr:'pipe'}));
    return client;
}
function validate(text, limit, reservation) {
    const context=JSON.parse(text), info=context.budgetInfo;
    const measuredBytes=Buffer.byteLength(text);
    assert.equal(info.estimatedInputTokens,Math.ceil(measuredBytes/info.bytesPerToken)+info.promptOverheadTokens+info.toolOverheadTokens);
    assert.equal(info.estimatedTotalTokens,info.estimatedInputTokens+reservation);
    assert.ok(info.estimatedTotalTokens<=limit);
    assert.ok(info.estimatedRemainingTokens>=0 && info.estimatedRemainingTokens<=limit-info.estimatedTotalTokens);
    assert.equal(info.reservedOutputTokens,reservation);
    assert.equal(info.providerUsage,'not_measured');
    return {context,info,measuredBytes};
}

test('MCP estimates the serialized envelope and isolates budgets, reserves, and profiles', async t=>{
    const root=fixture(t), retriever=new FTS5Retriever(root);
    assert.deepEqual(retriever.search(task),[]);
    assert.notEqual(retriever.search('reserveOutputTokens')[0].path,'src/budget.ts');
    const dbBefore=fs.readFileSync(path.join(root,'.framer/index.db'));
    const client=await connect(root);
    try {
        const tools=(await client.listTools()).tools;
        assert.deepEqual(tools.map(tool=>tool.name),['get_project_state','search_codebase','get_file','generate_context']);
        assert.deepEqual(tools.at(-1).inputSchema.required,['task']);
        const call=async extras=>{
            const result=await client.callTool({name:'generate_context',arguments:{task,...extras}});
            assert.equal(result.isError,undefined,result.content[0].text);
            return result.content[0].text;
        };
        const defaultText=await call({});
        const [boundedText,noReserveText,customText] = await Promise.all([
            call(limits),call({budget_tokens:640}),
            call({budget_tokens:1100,reserve_output_tokens:70,model_profile:'fixture',
                prompt_overhead_tokens:30,tool_overhead_tokens:50}),
        ]);
        const full=validate(defaultText,12000,0), bounded=validate(boundedText,640,160);
        const noReserve=validate(noReserveText,640,0), custom=validate(customText,1100,70);
        const cliText=execFileSync(process.execPath,[cli,'context',task,'--json',
            '--budget-tokens','1100','--reserve-output-tokens','70','--model-profile','fixture',
            '--prompt-overhead-tokens','30','--tool-overhead-tokens','50'],{cwd:root,encoding:'utf8'}).trimEnd();
        assert.equal(cliText,customText);
        assert.equal(await call({}),defaultText);
        for (const result of [full,bounded,noReserve,custom]) {
            assert.equal(result.context.task,task);
            assert.equal(result.info.retrieval,'identifier_fallback');
            assert.ok(result.context.chunks.some(chunk=>chunk.path==='src/budget.ts'));
            assert.ok(result.context.chunks.every(chunk=>chunk.path!=='src/unrelated.ts'));
        }
        assert.ok(noReserve.context.chunks.length>bounded.context.chunks.length);
        assert.ok(bounded.measuredBytes<full.measuredBytes);
        assert.equal(custom.info.bytesPerToken,2);
        assert.equal(custom.info.promptOverheadTokens,30);
        assert.equal(custom.info.toolOverheadTokens,50);
        for (const invalid of [{budget_tokens:null},{budget_tokens:132000},{budget_tokens:100,reserve_output_tokens:100},
            {model_profile:'unknown'},{tool_overhead_tokens:-1}]) {
            const rejected=await client.callTool({name:'generate_context',arguments:{task,...invalid}});
            assert.equal(rejected.isError,true);
        }
        assert.deepEqual(fs.readFileSync(path.join(root,'.framer/index.db')),dbBefore);
        t.diagnostic(JSON.stringify({strictMatches:0,fallbackChunks:full.context.chunks.length,
            defaultBytes:full.measuredBytes,budgetedBytes:bounded.measuredBytes,
            defaultInputEstimate:full.info.estimatedInputTokens,budgetedInputEstimate:bounded.info.estimatedInputTokens,
            budgetedChunks:bounded.context.chunks.length}));
    } finally {await client.close();}
    await t.test('existing tools read a fresh scoped decision and charge it to the request budget', async ()=>{
        const projectId='a1000000-0000-4000-8000-000000000001';
        const taskId='a1000000-0000-4000-8000-000000000002';
        const otherId='a1000000-0000-4000-8000-000000000003';
        const timestamp='2026-12-04T00:00:00.000Z';
        const token='test_'.padEnd(43,'a');
        const decision={
            id:'a1000000-0000-4000-8000-000000000004',title:'Keep context selection in Framer',
            rationale:'ChatLedger owns decisions and Framer owns retrieval budgets.',details:null,taskId:null,updatedAt:timestamp,
        };
        const requests=[];
        let responseProject=projectId;
        const endpoint=http.createServer((req,res)=>{
            requests.push([req.method,req.url]);
            if(req.headers.authorization!=='Bearer '+token) return res.writeHead(401).end();
            if(req.method!=='GET' || req.url!=='/framer/v1/projects/'+projectId+'/tasks/'+taskId+'/context') {
                return res.writeHead(404).end();
            }
            res.end(JSON.stringify({
                schemaVersion:1,source:'chatledger',provenance:'canonical',capturedAt:timestamp,
                project:{id:responseProject,name:'Existing fixture project',updatedAt:timestamp},
                task:{id:taskId,title:'Review context',status:'Open',version:1,parentTaskId:null,
                    description:null,acceptanceCriteria:null,priority:'medium',updatedAt:timestamp},
                graph:null,parentTask:null,subtasks:[],dependencies:{prerequisites:[],dependents:[]},
                logicalNodes:[],repositoryLinks:[],decisions:[decision],recentEvidence:[],recentActivity:[],blockers:[],
                omissions:Object.fromEntries(['text','subtasks','prerequisites','dependents','logicalNodes',
                    'repositoryLinks','decisions','evidence','activity'].map(name=>[name+'Truncated',false])),
            }));
        });
        endpoint.listen(0,'127.0.0.1');
        await once(endpoint,'listening');
        const origin='http://127.0.0.1:'+endpoint.address().port;
        saveChatLedgerAssociation(root,{origin,projectId,taskId,repositoryObserved:false});
        assert.throws(()=>createLinkedStateReader(root,{origin,projectId:otherId}),/approved linked context/);
        const before=fs.readFileSync(path.join(root,'.framer/index.db'));
        const env={CHATLEDGER_ORIGIN:origin,CHATLEDGER_LOCAL_TOKEN:token};
        const ordinary=await connect(root,env);
        try {
            const local=await ordinary.callTool({name:'get_project_state',arguments:{}});
            assert.doesNotMatch(local.content[0].text,/Existing fixture project/);
            assert.deepEqual(requests,[]);
        } finally {await ordinary.close();}
        for (const [settings,reason] of [
            [{CHATLEDGER_ORIGIN:origin,CHATLEDGER_LOCAL_TOKEN:''},/Set CHATLEDGER_LOCAL_TOKEN/],
            [{...env,CHATLEDGER_ORIGIN:'http://127.0.0.1:1'},/project or origin changed/],
        ]) {
            const denied=await connect(root,settings,true);
            try {
                const result=await denied.callTool({name:'get_project_state',arguments:{}});
                assert.equal(result.isError,true);
                assert.match(result.content[0].text,reason);
            } finally {await denied.close();}
        }
        assert.deepEqual(requests,[]);
        const linked=await connect(root,env,true);
        try {
            const call=(name,args={})=>linked.callTool({name,arguments:args});
            const overview=await call('get_project_state');
            assert.equal(overview.isError,undefined,overview.content[0].text);
            assert.match(overview.content[0].text,/Keep context selection in Framer/);
            assert.match(overview.content[0].text,/Existing fixture project/);
            decision.title='Keep budget enforcement in Framer';
            const fresh=await call('generate_context',{task,budget_tokens:900,reserve_output_tokens:160});
            assert.equal(fresh.isError,undefined);
            const budgeted=validate(fresh.content[0].text,900,160);
            assert.match(budgeted.context.stateContent,/Keep budget enforcement in Framer/);
            assert.doesNotMatch(budgeted.context.stateContent,/Keep context selection in Framer/);
            const tiny=await call('generate_context',{task,budget_tokens:450,reserve_output_tokens:160});
            assert.ok(validate(tiny.content[0].text,450,160).info.stateTruncated);
            responseProject=otherId;
            assert.equal((await call('get_project_state')).isError,true);
            assert.deepEqual(fs.readFileSync(path.join(root,'.framer/index.db')),before);
            assert.deepEqual(requests,Array.from({length:4},()=>['GET','/framer/v1/projects/'+projectId+'/tasks/'+taskId+'/context']));
            t.diagnostic('Read the existing fixture decision through get_project_state and the updated title through generate_context.');
        } finally {
            await linked.close();
            await new Promise(resolve=>endpoint.close(resolve));
        }
    });
});

test('budgeted state handles UTF-8 and a large candidate does not block a smaller ranked hit', t=>{
    const root=fixture(t);
    const relevant={path:'src/budget.ts',startLine:1,endLine:1,content:marker,score:-1};
    const engine=new ContextEngine(root,{search:()=>[{...relevant,path:'oversized.ts',content:'x'.repeat(10000)},relevant]});
    const slim=engine.generateContext(task,{budgetTokens:500});
    assert.deepEqual(slim.chunks,[relevant]);
    assert.equal(slim.budgetInfo.omittedChunks,1);
    fs.writeFileSync(path.join(root,'.framer/decisions.md'),'😀"\\\n'.repeat(1000));
    const context=engine.generateContext(task,{budgetTokens:450,modelProfile:'conservative'});
    const parsed=validate(JSON.stringify(context),450,0);
    assert.ok(parsed.info.stateTruncated);
    assert.ok(parsed.context.stateContent.isWellFormed());
});

test('Claude Code reads state, searches, opens a file, and requests budgeted context', {
    skip:process.env.FRAMER_MCP_CLAUDE !== '1', timeout:45000,
}, async t=>{
    const root=fixture(t);
    const operations=[
        ['get_project_state',{}],
        ['search_codebase',{query:'reserveOutputTokens'}],
        ['get_file',{path:'src/budget.ts',start_line:1,end_line:3}],
        ['generate_context',{task,...limits}],
    ].map(([name,input])=>({name:'mcp__framer__'+name,input}));
    const delivered=new Map();
    const provider=http.createServer(async (req,res)=>{
        const buffers=[];
        for await(const bytes of req)buffers.push(bytes);
        const payload=JSON.parse(Buffer.concat(buffers).toString()||'{}');
        if(req.url.startsWith('/v1/messages/count_tokens')) return res.end(JSON.stringify({input_tokens:100}));
        if(!req.url.startsWith('/v1/messages'))return res.writeHead(404).end();
        for(const message of payload.messages??[]) {
            if(!Array.isArray(message.content))continue;
            for(const block of message.content) {
                if(block.type==='tool_result' && Array.isArray(block.content)) {
                    delivered.set(block.tool_use_id,block.content.find(item=>item.type==='text')?.text);
                }
            }
        }
        const available=new Set((payload.tools??[]).map(tool=>tool.name));
        const index=operations.findIndex((op,i)=>available.has(op.name)&&!delivered.has('toolu_framer_'+i));
        const next=operations[index];
        const block=next ? {type:'tool_use',id:'toolu_framer_'+index,...next} : {type:'text',text:'Completed fixture reads.'};
        const message={id:'msg_framer_fixture',type:'message',role:'assistant',model:payload.model,content:[block],
            stop_reason:next?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:100,output_tokens:20}};
        if(!payload.stream) {
            res.writeHead(200,{'Content-Type':'application/json'});
            return res.end(JSON.stringify(message));
        }
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        const event=(type,data={})=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
        event('message_start',{message:{...message,content:[],stop_reason:null}});
        event('content_block_start',{index:0,content_block:next?{...block,input:{}}:{...block,text:''}});
        event('content_block_delta',{index:0,delta:next?{type:'input_json_delta',partial_json:JSON.stringify(next.input)}:
            {type:'text_delta',text:block.text}});
        event('content_block_stop',{index:0});
        event('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:20}});
        event('message_stop');
        res.end();
    });
    provider.listen(0,'127.0.0.1');
    await once(provider,'listening');
    try {
        const config=path.join(root,'.mcp.json');
        fs.writeFileSync(config,JSON.stringify({mcpServers:{framer:{type:'stdio',command:process.execPath,args}}}));
        const env={...process.env};
        for(const key of Object.keys(env)) {
            if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|CHATLEDGER_|FRAMER_PLAN_APPROVAL_KEY$|NODE_OPTIONS$)/i.test(key)) delete env[key];
        }
        const version=process.platform==='win32'?'claude.exe':'claude';
        const child=spawn(version,['--bare','-p','Read the fixture using the four Framer MCP tools.','--strict-mcp-config',
            '--mcp-config',config,'--tools','','--allowedTools',...operations.map(op=>op.name),'--no-session-persistence'],{
            cwd:root,windowsHide:true,timeout:30000,
            env:{...env,CLAUDE_CONFIG_DIR:path.join(root,'claude-config'),ANTHROPIC_API_KEY:'fixture-transport-key',
                ANTHROPIC_BASE_URL:'http://127.0.0.1:'+provider.address().port,
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1'},
        });
        let diagnostics='';
        child.stdout.on('data',b=>{diagnostics+=b;});
        child.stderr.on('data',b=>{diagnostics+=b;});
        const [exit]=await once(child,'close');
        assert.equal(exit,0,diagnostics);
        const outputs=operations.map((_,i)=>delivered.get('toolu_framer_'+i));
        assert.ok(outputs[0]?.includes(marker));
        assert.ok(JSON.parse(outputs[1]).some(chunk=>chunk.path==='src/budget.ts'));
        assert.ok(outputs[2]?.includes('return total - reserve;'));
        const result=validate(outputs[3],640,160);
        assert.ok(result.context.chunks.some(chunk=>chunk.path==='src/budget.ts'));
        t.diagnostic('Actual Claude Code tool results captured for all four read-only calls. Synthetic provider usage ignored.');
    } finally {await new Promise(resolve=>provider.close(resolve));}
});
