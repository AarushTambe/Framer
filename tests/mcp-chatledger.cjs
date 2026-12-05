const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const checkout = process.env.CHATLEDGER_CLAUDE_FIXTURE_CHECKOUT;
const cli = path.resolve(__dirname, '../dist/cli/index.js');
const launcher = path.resolve(__dirname, '../scripts/claude-chatledger.ps1');

async function verifyClaudeToolRoundTrip(repo, env, config, marker, ledgerToken) {
    let toolDiscovered = false;
    let resultReceived = false;
    const toolName = 'mcp__framer-chatledger__chatledger_task_context';
    const provider = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (req.url.startsWith('/v1/messages/count_tokens')) return res.end(JSON.stringify({input_tokens:100}));
        if (!req.url.startsWith('/v1/messages')) return res.writeHead(404).end();
        assert.ok(!JSON.stringify(payload).includes(ledgerToken), 'The model request contained the ChatLedger bearer');
        const available = (payload.tools ?? []).some(tool=>tool.name===toolName);
        const returned = (payload.messages ?? []).flatMap(message=>message.content)
            .some(block=>block?.type==='tool_result' && JSON.stringify(block.content).includes(marker));
        toolDiscovered ||= available;
        resultReceived ||= returned;
        const useTool = available && !returned;
        const block = useTool ? {type:'tool_use',id:'toolu_fixture_mcp',name:toolName,input:{}}
            : {type:'text',text:'Fixture transport complete.'};
        const message = {id:'msg_fixture_mcp',type:'message',role:'assistant',model:payload.model,
            content:[block],stop_reason:useTool?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:100,output_tokens:20}};
        if (!payload.stream) {
            res.writeHead(200,{'Content-Type':'application/json'});
            return res.end(JSON.stringify(message));
        }
        res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
        const event = (type,data={}) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
        event('message_start',{message:{...message,content:[],stop_reason:null}});
        event('content_block_start',{index:0,content_block:useTool?block:{...block,text:''}});
        event('content_block_delta',{index:0,delta:useTool?{type:'input_json_delta',partial_json:'{}'}:
            {type:'text_delta',text:block.text}});
        event('content_block_stop',{index:0});
        event('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:20}});
        event('message_stop');
        res.end();
    });
    provider.listen(0,'127.0.0.1');
    await once(provider,'listening');
    try {
        const args=['--bare','-p','Call the ChatLedger task context tool once.','--model','claude-sonnet-4-6',
            '--strict-mcp-config','--mcp-config',config,'--allowedTools',toolName,'--no-session-persistence'];
        const child=spawn('claude.exe',args,{cwd:repo,windowsHide:true,timeout:30000,
            env:{...env,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+provider.address().port,ANTHROPIC_API_KEY:'fixture-only-transport-key'}});
        let output='';
        child.stdout.on('data',bytes=>{output+=bytes;});
        child.stderr.on('data',bytes=>{output+=bytes;});
        const [code]=await once(child,'close');
        assert.ok(!output.includes(ledgerToken));
        assert.equal(code,0,output);
        assert.ok(toolDiscovered,'Claude did not send the MCP tool definition to the fixture transport');
        assert.ok(resultReceived,'Claude did not return the actual MCP marker in a tool result');
    } finally { await new Promise(resolve=>provider.close(resolve)); }
}

test('Windows Claude project registration reads real ChatLedger context without mutating the fixture',
    { skip: !checkout || process.platform !== 'win32', timeout: 120000 }, async t => {
    const fixture = process.env.CHATLEDGER_TEST_DATA_DIR;
    const temp = fs.realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT);
    const realData = fs.realpathSync(fixture);
    assert.match(path.relative(temp, realData), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
    assert.match(process.env.DATABASE_URL, /^postgresql:\/\/fixture:[a-f0-9]{64}@127\.0\.0\.1:\d+\/postgres$/);
    process.env.DOTENV_CONFIG_PATH = os.devNull;
    const ledgerRequire = createRequire(path.join(checkout, 'package.json'));
    ledgerRequire('tsx/cjs');
    const { pool } = ledgerRequire('./services/api/src/db.ts');
    t.after(() => pool.end());
    assert.equal(fs.realpathSync((await pool.query('SHOW data_directory')).rows[0].data_directory), realData);

    const token = randomBytes(32).toString('base64url');
    const owner = randomUUID() + '@fixture.invalid';
    process.env.CHATLEDGER_LOCAL_TOKEN = token;
    process.env.CHATLEDGER_OWNER_EMAIL = owner;
    process.env.CHATLEDGER_OWNER_NAME = 'Claude MCP fixture';
    await pool.query('INSERT INTO users(email,display_name) VALUES ($1,$2)', [owner,'Claude MCP fixture']);
    const app = ledgerRequire('./services/api/src/server.ts').default;
    const requests = [];
    let oversized = false;
    const server = http.createServer((req,res) => {
        requests.push({ method:req.method, url:req.url });
        if (oversized) return res.end(JSON.stringify({text:'x'.repeat(17000)}));
        app(req,res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.address().port;
    async function request(url, body, status = 200) {
        const response = await fetch(origin + '/framer/v1' + url, {
            method:body === undefined ? 'GET' : 'POST',
            headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json', 'Idempotency-Key':randomUUID() },
            ...(body !== undefined && body !== null && { body:JSON.stringify(body) }),
        });
        assert.equal(response.status,status,url);
        return response.json();
    }
    const marker = 'CLAUDE-MCP-' + randomUUID();
    const {project} = await request('/projects',{name:'Scoped fixture'},201);
    const {project:other} = await request('/projects',{name:'Foreign fixture'},201);
    const scope = '/projects/' + project.id;
    const {task} = await request(scope+'/tasks',{title:'Review fixture',acceptanceCriteria:'Read the recorded marker'},201);
    const {task:prereq} = await request(scope+'/tasks',{title:'Preparation'},201);
    const {task:foreign} = await request('/projects/'+other.id+'/tasks',{title:'Forbidden fixture task'},201);
    await request(scope+'/tasks/'+task.id+'/dependencies',{dependsOnTaskId:prereq.id},201);
    await request(scope+'/decisions',{title:marker,rationale:'Fixture-only marker',taskId:task.id},201);
    const {revision} = await request(scope+'/checkpoints',null);
    const apiTask=await request(scope+'/tasks/'+task.id+'/context');
    const runId=randomUUID();
    await request(scope+'/tasks/'+task.id+'/run-evidence',{
        runId,mode:'managed-local-verified',outcome:'completed',checkpointRevision:revision,
        reviewContextRevision:apiTask.graph.reviewContextRevision,reviewContextAlgorithm:'review-context:v2',
        artifactSha256:'c'.repeat(64),sourceSha256:'d'.repeat(64),candidateSha256:'e'.repeat(64),testSha256:'f'.repeat(64),
    });

    const repo = path.join(path.dirname(realData), 'Claude fixture');
    fs.mkdirSync(path.join(repo,'.framer'),{recursive:true});
    const {saveChatLedgerAssociation}=require('../dist/core/state/chatledger-binding.js');
    saveChatLedgerAssociation(repo,{
        origin,projectId:project.id,taskId:task.id,repositoryObserved:false,
    });
    const env = { ...process.env, LOCALAPPDATA:path.join(repo,'profile'), CLAUDE_CONFIG_DIR:path.join(repo,'claude-config'),
        CHATLEDGER_LOCAL_TOKEN:token, CHATLEDGER_ORIGIN:origin, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
        DISABLE_TELEMETRY:'1', DISABLE_ERROR_REPORTING:'1' };
    for(const name of Object.keys(env)) {
        if (/^(ANTHROPIC_|DATABASE_URL$|PG|FRAMER_PLAN_APPROVAL_KEY$|NODE_OPTIONS$|PSModulePath$)/i.test(name)) delete env[name];
    }
    const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const scriptArgs=['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',launcher];
    const register=[...scriptArgs,'-Repo',repo,'-NodeExe',process.execPath,'-AllowProviderAccess'];
    function run(file,args,overrides=env) {
        const result=spawnSync(file,args,{cwd:repo,env:overrides,encoding:'utf8',timeout:15000,windowsHide:true});
        assert.ok(!((result.stdout ?? '')+(result.stderr ?? '')).includes(token),'fixture credential appeared in command output');
        assert.ifError(result.error);
        assert.equal(result.status,0,result.stderr);
        return result.stdout;
    }
    run(powershell,register);
    const configFile=path.join(repo,'.mcp.json');
    const registeredBytes=fs.readFileSync(configFile,'utf8');
    assert.ok(!registeredBytes.includes(token));
    const config=JSON.parse(registeredBytes).mcpServers['framer-chatledger'];
    const credentialDirectory=path.join(env.LOCALAPPDATA,'Framer','ClaudeChatLedger');
    const credentials=fs.readdirSync(credentialDirectory);
    assert.equal(credentials.length,1);
    const protectedToken=fs.readFileSync(path.join(credentialDirectory,credentials[0]),'utf8');
    assert.ok(!protectedToken.includes(token));
    run(powershell,register);
    assert.equal(fs.readFileSync(configFile,'utf8'),registeredBytes);
    assert.equal(fs.readFileSync(path.join(credentialDirectory,credentials[0]),'utf8'),protectedToken);

    const snapshot = async () => (await pool.query(
        "SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM tasks t) AS tasks, "+
        "(SELECT jsonb_agg(to_jsonb(d) ORDER BY id) FROM decisions d) AS decisions, "+
        "(SELECT count(*) FROM activity_events) AS events, (SELECT count(*) FROM task_run_evidence) AS evidence")).rows[0];
    const before=await snapshot();
    const startAt=requests.length;
    const noAuth={...env};
    delete noAuth.CHATLEDGER_LOCAL_TOKEN;
    const direct={command:process.execPath,args:[cli,'mcp','--chatledger-project',project.id]};
    let client;
    async function connect(entry,environment) {
        const instance=new Client({name:'claude-fixture-verifier',version:'1.0'});
        await instance.connect(new StdioClientTransport({command:entry.command,args:entry.args,cwd:repo,env:environment,stderr:'pipe'}));
        return instance;
    }
    const read = async (name,args) => client.callTool({name,arguments:args});
    try {
        client=await connect(config,noAuth);
        const listed=(await client.listTools()).tools;
        assert.deepEqual(listed.map(tool=>tool.name).sort(),['chatledger_list_tasks','chatledger_project_context','chatledger_task_context']);
        assert.ok(listed.every(tool=>tool.annotations.readOnlyHint));
        const overview=JSON.parse((await read('chatledger_project_context',{})).content[0].text);
        assert.equal(overview.project.id,project.id);
        assert.equal(overview.linkedTaskId,task.id);
        const tasks=JSON.parse((await read('chatledger_list_tasks',{})).content[0].text);
        assert.deepEqual(tasks.items.map(item=>item.id).sort(),[task.id,prereq.id].sort());
        const text=(await read('chatledger_task_context',{})).content[0].text;
        assert.ok(Buffer.byteLength(text)<=16384 && !text.includes(token));
        const context=JSON.parse(text);
        assert.equal(context.task.id,task.id);
        assert.equal(context.dependencies.prerequisites[0].id,prereq.id);
        assert.equal(context.decisions[0].title,marker);
        assert.ok(context.recentEvidence.some(entry=>entry.runId===runId));
        assert.equal((await read('chatledger_task_context',{task_id:foreign.id})).isError,true);
        const afterForeign=requests.length;
        assert.equal((await read('chatledger_project_context',{project_id:other.id})).isError,true);
        assert.equal((await read('get_file',{path:'.mcp.json'})).isError,true);
        assert.equal(requests.length,afterForeign);
        oversized=true;
        try {
            assert.match((await read('chatledger_task_context',{})).content[0].text,/exceeds 16 KiB/);
        } finally { oversized=false; }
        const beforeRelink=requests.length;
        saveChatLedgerAssociation(repo,{origin,projectId:other.id,taskId:foreign.id,repositoryObserved:false});
        assert.match((await read('chatledger_task_context',{})).content[0].text,/workspace was relinked/);
        assert.equal(requests.length,beforeRelink);
        saveChatLedgerAssociation(repo,{origin,projectId:project.id,taskId:task.id,repositoryObserved:false});
        await client.close();
        client=await connect(direct,noAuth);
        assert.match((await read('chatledger_task_context',{})).content[0].text,/Set CHATLEDGER_LOCAL_TOKEN/);
        await client.close();
        client=await connect(direct,{...noAuth,CHATLEDGER_LOCAL_TOKEN:randomBytes(32).toString('base64url')});
        assert.match((await read('chatledger_task_context',{})).content[0].text,/HTTP 401/);
        await client.close();
        client=undefined;

        await verifyClaudeToolRoundTrip(repo,noAuth,configFile,marker,token);
        assert.deepEqual(await snapshot(),before);
        assert.ok(requests.slice(startAt).every(entry=>entry.method==='GET' && entry.url.startsWith('/framer/v1'+scope+'/')));

        await new Promise(resolve=>server.close(resolve));
        client=await connect(config,noAuth);
        assert.match((await read('chatledger_task_context',{})).content[0].text,/local service failed/);
        await client.close();
        client=undefined;
        run(powershell,[...scriptArgs,'-Mode','Remove','-Repo',repo],noAuth);
        assert.ok(!fs.existsSync(configFile) || !JSON.parse(fs.readFileSync(configFile,'utf8')).mcpServers['framer-chatledger']);
        assert.deepEqual(fs.readdirSync(credentialDirectory),[]);
        console.log('Claude Code connected to the registered stdio server. Verified the fixture marker in the actual MCP response.');
    } finally { await client?.close(); }
});
