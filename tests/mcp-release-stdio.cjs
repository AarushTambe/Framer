const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {Client}=require('@modelcontextprotocol/sdk/client');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');

test('released MCP stdio reads bounded public UTF-8 files and denies synthetic private inputs', {timeout:15000},async()=>{
    const temp=fs.realpathSync.native(os.tmpdir());
    const workspace=fs.mkdtempSync(path.join(temp,'framer-mcp-release-'));
    const build=process.env.FRAMER_TEST_BUILD??path.resolve(__dirname,'../dist');
    const cli=path.join(build,'cli/index.js');
    const {getDb}=require(path.join(build, 'core/indexer/db.js'));
    const client=new Client({name:'framer-release-fixture',version:'1'});
    try {
        fs.writeFileSync(path.join(workspace,'public.ts'),'first\nsecond\nthird\n');
        fs.writeFileSync(path.join(workspace,'.env'),'SYNTHETIC_FIXTURE_ONLY=1');
        fs.writeFileSync(path.join(workspace,'large.ts'),Buffer.alloc(256*1024+1,65));
        fs.writeFileSync(path.join(workspace,'invalid.ts'),Buffer.from([0xff]));
        const state=path.join(workspace,'.framer');
        fs.mkdirSync(state);
        fs.writeFileSync(path.join(state,'project.md'),'Public project description');
        const db=getDb(workspace);
        try {
            const insert=db.prepare('INSERT INTO chunks (path, content, start_line, end_line, type) VALUES (?, ?, ?, ?, ?)');
            insert.run('public.ts','second',2,2,'file');
            insert.run('public.ts','second fixture stale text',2,2,'file');
            insert.run('.env','second fixture private text',1,1,'file');
        } finally {
            db.close();
        }
        await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],cwd:workspace,stderr:'pipe'}));
        const tools=(await client.listTools()).tools;
        assert.ok(tools.some(tool=>tool.name==='get_file'));
        const read=args=>client.callTool({name:'get_file',arguments:args});
        const publicFile=await read({path:path.join(workspace,'public.ts'),start_line:2,end_line:2});
        assert.equal(publicFile.isError,undefined);
        assert.equal(publicFile.content[0].text,'second');
        for(const blocked of ['.env','large.ts','invalid.ts']) {
            const response=await read({path:blocked});
            assert.equal(response.isError,true);
            assert.equal(response.content[0].text,'Error: The requested public UTF-8 source file is unavailable.');
        }
        assert.equal((await read({path:'public.ts',start_line:0,end_line:2})).isError,true);
        const call=(name,args={})=>client.callTool({name,arguments:args});
        const search=JSON.parse((await call('search_codebase',{query:'second'})).content[0].text);
        assert.deepEqual(search.map(row=>row.content),['second']);
        const context=JSON.parse((await call('generate_context',{task:'second'})).content[0].text);
        assert.equal(context.stateContent,'### project.md\nPublic project description');
        assert.deepEqual(context.chunks.map(row=>row.content),['second']);
        assert.equal((await call('get_project_state')).content[0].text,context.stateContent);
        fs.writeFileSync(path.join(state,'project.md'),Buffer.alloc(256*1024+1,65));
        for (const name of ['get_project_state','generate_context']) {
            const response=await call(name,name==='generate_context'?{task:'second'}:{});
            assert.equal(response.isError,true);
            assert.match(response.content[0].text,/unreadable metadata file/);
        }
    } finally {
        await client.close();
        if (path.dirname(fs.realpathSync.native(workspace))===temp) fs.rmSync(workspace,{recursive:true});
    }
});
