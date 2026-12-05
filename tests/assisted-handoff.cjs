const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { readChatLedgerAssociation, saveChatLedgerAssociation } = require('../dist/core/state/chatledger-binding');

const exec = promisify(execFile);
const launcher = path.resolve(__dirname, '../scripts/start-assisted-mcp.cjs');
const project='a2000000-0000-4000-8000-000000000001', task='a2000000-0000-4000-8000-000000000002';
const foreign='a2000000-0000-4000-8000-000000000003', id='a2000000-0000-4000-8000-000000000004';
const timestamp='2026-12-04T00:00:00.000Z';
const sha = data => createHash('sha256').update(data).digest('hex');

test('explicit assisted handoff delivery is scoped, replayable and visible in a new MCP session', async t => {
    const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'framer-assisted-handoff-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const repo=path.join(root,'repo'), ledger=path.join(root,'ledger');
    const dep=path.join(ledger,'node_modules','dotenv');
    fs.mkdirSync(path.join(repo,'.framer'),{recursive:true});
    fs.mkdirSync(dep,{recursive:true});
    const token=randomBytes(32).toString('base64url');
    // Fixture parser supplies only its generated credential. The live launcher uses ChatLedger's installed dotenv.
    fs.writeFileSync(path.join(dep,'index.js'),"exports.parse = bytes => ({ CHATLEDGER_LOCAL_TOKEN: bytes.toString().trim() });");
    fs.writeFileSync(path.join(ledger,'.env'),token+'\n');
    const records=new Map(), writes=[];
    let demoEnabled=true;
    const send=(res,status,body)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(body));
    const server=http.createServer(async (req,res)=>{
        if(req.url==='/framer/preview-demo-info') {
            return demoEnabled?send(res,200,{demo:true,projectId:project,token}):send(res,404,{});
        }
        if(req.headers.authorization!=='Bearer '+token) return send(res,401,{});
        if(req.method==='GET'&&req.url==='/framer/v1/readiness') {
            return send(res,200,{schemaVersion:1,ready:true,missingMigrations:[]});
        }
        const scope='/framer/v1/projects/'+project;
        if(req.method==='POST'&&req.url===scope+'/conversations') {
            const pieces=[];
            for await(const part of req)pieces.push(part);
            const body=JSON.parse(Buffer.concat(pieces).toString());
            const key=req.headers['idempotency-key'];
            writes.push(body);
            if(body.taskId!==task||key!==sha(body.contentExcerpt)||body.excerptSha256!==key||
                body.externalRef!=='framer-handoff:v1:'+key||body.provenance!=='framer-supplied') return send(res,400,{});
            const previous=records.get(key);
            const row=previous??{...body,id,projectId:project,linkedTaskIds:[task],trustLevel:'untrusted_data',createdAt:timestamp,updatedAt:timestamp};
            records.set(key,row);
            return send(res,previous?200:201,{schemaVersion:1,conversation:row});
        }
        if(req.method==='GET'&&req.url===scope+'/conversations?taskId='+task+'&limit=5') {
            return send(res,200,{schemaVersion:1,projectId:project,items:[...records.values()]});
        }
        if(req.method==='GET'&&req.url===scope+'/tasks/'+task+'/context') {
            return send(res,200,{
                schemaVersion:1,source:'chatledger',provenance:'canonical',capturedAt:timestamp,
                project:{id:project,name:'Disposable project',updatedAt:timestamp},
                task:{id:task,title:'Review handoff',description:null,priority:'medium',version:1,status:'Open',
                    parentTaskId:null,acceptanceCriteria:null,updatedAt:timestamp},
                graph:null,parentTask:null,subtasks:[],dependencies:{prerequisites:[],dependents:[]},logicalNodes:[],
                repositoryLinks:[],decisions:[],blockers:[],recentEvidence:[],recentActivity:[],
                recentConversations:[...records.values()].map(row=>({
                    ...row,linkScope:'task',contentExcerpt:row.contentExcerpt.slice(0,320),
                })),
                omissions:Object.fromEntries(['text','subtasks','prerequisites','dependents','logicalNodes','repositoryLinks',
                    'decisions','conversations','evidence','activity'].map(name=>[name+'Truncated',false])),
            });
        }
        return send(res,404,{});
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const origin='http://127.0.0.1:'+server.address().port;
    saveChatLedgerAssociation(repo,{origin,projectId:project,taskId:task,repositoryObserved:false});
    const {repositoryId,repositoryObserved}=readChatLedgerAssociation(repo);
    const review={
        schemaVersion:1,kind:'framer-pending-handoff',scope:{
            origin,projectId:project,taskId:task,repositoryId,repositoryObserved,workspaceSha256:sha(fs.realpathSync(repo)),
        },
        sourceArtifactSha256:'a'.repeat(64),
        handoff:{padding:'x'.repeat(100),task:{rawTask:'Retain the disposable review marker'},verification:{status:'PENDING'}},
    };
    const file=path.join(root,'review.json');
    const save=value=>{
        const bytes=JSON.stringify(value)+'\n';
        fs.writeFileSync(file,bytes);
        return sha(bytes);
    };
    const common=[launcher,'--repo',repo,'--chatledger',ledger];
    const invoke=hash=>exec(process.execPath,[...common,'--publish-disposable-handoff',file,'--confirm-handoff',hash],
        {cwd:repo,timeout:10000,windowsHide:true});
    const hash=save(review);
    await assert.rejects(invoke('0'.repeat(64)),/differ from the owner-confirmed review/);
    await assert.rejects(invoke(save({...review,scope:{...review.scope,projectId:foreign}})),/exact linked task/);
    await assert.rejects(invoke(save({...review,scope:{...review.scope,repositoryId:foreign}})),/exact linked task/);
    demoEnabled=false;
    await assert.rejects(invoke(save(review)),/only for the disposable ChatLedger preview project/);
    assert.equal(writes.length,0);
    demoEnabled=true;
    await assert.rejects(exec(process.execPath,[launcher,'--repo',root,'--chatledger',ledger,'--origin',origin,'--prepare-only'],
        {cwd:repo,timeout:10000,windowsHide:true}),/credential outside the MCP-readable workspace/);
    const first=JSON.parse((await invoke(hash)).stdout);
    const replay=JSON.parse((await invoke(hash)).stdout);
    assert.deepEqual(replay,{...first,delivery:'existing'});
    assert.equal(first.delivery,'created');
    assert.equal(first.provenance,'framer-supplied');
    assert.equal(first.taskId,task);
    assert.equal(records.size,1);
    assert.equal(writes.length,2);
    assert.deepEqual(writes[0],writes[1]);
    const client=new Client({name:'new-handoff-session',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,
        args:[...common,'--serve','--origin',origin,'--project',project],cwd:repo,stderr:'pipe'}));
    try {
        const read=await client.callTool({name:'get_project_state',arguments:{}});
        assert.equal(read.isError,undefined);
        const context=JSON.parse(read.content[0].text.split('\n')[1]);
        assert.equal(context.project.id,project);
        assert.equal(context.task.status,'Open');
        assert.equal(context.handoffs.items.length,1);
        assert.equal(context.handoffs.items[0].artifactSha256,hash);
        assert.equal(context.handoffs.items[0].trustLevel,'untrusted_data');
        assert.match(context.handoffs.items[0].excerpt,/Retain the disposable review marker/);
        assert.ok(!read.content[0].text.includes(token));
    } finally { await client.close(); }
});
