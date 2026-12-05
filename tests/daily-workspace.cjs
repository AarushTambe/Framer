const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');

const repository=path.resolve(__dirname,'..');
const checkout=process.env.FRAMER_TEST_CHATLEDGER;
const playwright=process.env.CHATLEDGER_TEST_PLAYWRIGHT;
const chrome=process.env.CHATLEDGER_TEST_BROWSER;

test('daily launcher approves repository scope and reopens the same private project after shutdown', {
    skip:process.platform!=='win32'||!checkout||!playwright||!chrome,
    timeout:150000,
},async t=>{
    const temp=fs.realpathSync.native(os.tmpdir());
    const fixture=fs.mkdtempSync(path.join(temp,'framer-daily-workspace-'));
    const source=path.join(fixture,'source');
    const local=path.join(fixture,'local');
    fs.mkdirSync(path.join(source,'scripts'),{recursive:true});
    fs.mkdirSync(local);
    for(const file of ['package.json','scripts/check-local-release.cjs']) {
        fs.copyFileSync(path.join(repository,file),path.join(source,file));
    }
    fs.writeFileSync(path.join(source,'.env'),'FRAMER_TEST_SENTINEL=disposable');
    const root=path.join(local,'Framer','assisted-v1');
    const browser=await require(playwright).chromium.launch({executablePath:chrome,chromiumSandbox:true});
    let app;
    t.after(async ()=>{
        try {if(app)await app.stop();}finally{await browser.close();}
        assert.equal(path.dirname(fs.realpathSync.native(fixture)),temp);
        const profiles=path.join(root,'projects');
        if(!fs.existsSync(profiles)||fs.readdirSync(profiles).every(id=>!fs.existsSync(path.join(profiles,id,'data','postmaster.pid')))) {
            fs.rmSync(fixture,{recursive:true});
        }
    });
    async function start() {
        const child=spawn(process.execPath,[path.join(repository,'scripts','start-framer.cjs'),'--chatledger',checkout,'--no-open'],{
            cwd:repository,env:{...process.env,LOCALAPPDATA:local},stdio:['ignore','ignore','pipe','ipc'],windowsHide:true,
        });
        let stderr='';
        child.stderr.on('data',chunk=>{stderr+=chunk;});
        const closed=once(child,'close');
        const connected=once(child,'message').then(([msg])=>msg);
        const session=await Promise.race([connected,closed.then(()=>{throw new Error(stderr);})]);
        assert.equal(session.type,'framer-test-session');
        const page=await browser.newPage();
        const login=page.waitForResponse(response=>response.url()===session.url+'api/unlock');
        await page.goto(session.url+'#'+session.code);
        const response=await login;
        assert.equal(response.status(),200);
        const {token}=await response.json();
        assert.equal(new URL(page.url()).hash,'');
        function call(route,body,credential=token) {
            return fetch(session.url+'api/'+route,{method:'POST',headers:{
                Authorization:'Bearer '+credential,'Content-Type':'application/json'
            },body:JSON.stringify(body),signal:AbortSignal.timeout(25000)});
        }
        assert.equal((await call('unlock',{code:session.code},'invalid')).status,401);
        assert.equal((await call('profiles',{},'invalid')).status,401);
        return {page,token,call,async stop(){
            await page.close();
            if(child.connected)child.send('stop-framer');
            const [code]=await closed;
            assert.equal(code,0,stderr);
        }};
    }
    app=await start();
    const selected='scripts/check-local-release.cjs';
    const name='Persistent Framer acceptance';
    const requirement='Review package preflight and scripts';
    await app.page.getByLabel('Repository folder').fill(source);
    await app.page.getByLabel('Workspace name').fill(name);
    await app.page.getByRole('textbox',{name:'Development requirement',exact:true}).fill(requirement);
    await app.page.getByRole('button',{name:'Suggest source files'}).click();
    await app.page.getByRole('checkbox',{name:'Include in packet '+selected}).check();
    await app.page.getByRole('checkbox',{name:'Allow replacement '+selected}).check();
    await app.page.getByRole('checkbox',{name:'Include in packet package.json'}).check();
    assert.equal(await app.page.getByRole('checkbox',{name:/\.env/}).count(),0);
    assert.equal((await app.call('start',{repository:source,name,requirement,sources:['.env'],editable:['.env']})).status,400);
    assert.deepEqual((await (await app.call('profiles',{})).json()).profiles,[]);
    const opening=app.page.waitForResponse(response=>response.url().endsWith('/api/start'));
    await app.page.getByRole('button',{name:'Open workspace with approved scope'}).click();
    const opened=await opening;
    assert.equal(opened.status(),200);
    const profile=await opened.json();
    const initialPlanner=await browser.newPage();
    try {
        const home=await initialPlanner.goto(profile.planner);
        assert.ok(!(await home.text()).includes(requirement));
        const requirementField=initialPlanner.getByLabel('Requirement',{exact:true});
        assert.equal(await requirementField.inputValue(),'');
        await initialPlanner.getByLabel('Plan control token').fill(app.token);
        await initialPlanner.getByRole('button',{name:'Load workspace requirement'}).click();
        await initialPlanner.waitForFunction(expected=>document.getElementById('requirement').value===expected,requirement);
        assert.equal(await initialPlanner.getByRole('button',{name:'Confirm approval for the reviewed plan'}).isVisible(),false);
        assert.ok(!fs.readFileSync(path.join(root,'projects.json'),'utf8').includes(requirement));
    } finally {await initialPlanner.close();}
    const ledgerToken=(await (await app.call('ledger-access',{})).json()).token;
    assert.notEqual(ledgerToken,app.token);
    const origin=new URL(profile.projects).origin;
    async function ledger(route,body,expected=200) {
        const response=await fetch(origin+route,{method:body?'POST':'GET',headers:{
            Authorization:'Bearer '+ledgerToken,'Content-Type':'application/json'
        },...(body?{body:JSON.stringify(body)}:{})});
        assert.equal(response.status,expected,await response.clone().text());
        return response.json();
    }
    const identity=JSON.parse(fs.readFileSync(path.join(root,'projects',profile.id,'launcher.json'),'utf8')).state;
    const marker='Private startup/restart verification';
    const remembered=(await ledger('/api/tasks',{projectId:identity.projectId,title:marker},201)).task.id;
    const sealed=fs.readFileSync(path.join(root,'credential.dpapi'),'utf8');
    assert.ok(!sealed.includes(app.token)&&!sealed.includes(ledgerToken));
    await app.stop();
    assert.ok(!fs.existsSync(path.join(root,'launcher.lock')));
    assert.ok(!fs.existsSync(path.join(root,'projects',profile.id,'data','postmaster.pid')));

    app=await start();
    await app.page.getByLabel('Saved workspace').selectOption(profile.id);
    const resuming=app.page.waitForResponse(response=>response.url().endsWith('/api/start'));
    await app.page.getByRole('button',{name:'Resume workspace'}).click();
    const resumed=await resuming;
    assert.equal(resumed.status(),200);
    const resumedProfile=await resumed.json();
    assert.equal(resumedProfile.id,profile.id);
    assert.equal(resumedProfile.projects,profile.projects);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'projects',profile.id,'launcher.json'),'utf8')).state,identity);
    const planner=await browser.newPage();
    await planner.goto(resumedProfile.planner);
    assert.equal(await planner.getByRole('button',{name:'Load workspace requirement'}).isVisible(),false);
    await planner.getByLabel('Plan control token').fill(app.token);
    await planner.getByLabel('Requirement',{exact:true}).fill(requirement);
    const intake=planner.waitForResponse(response=>response.url().endsWith('/api/intake'));
    await planner.getByRole('button',{name:'Retrieve context and seal packet'}).click();
    const request=await intake;
    assert.equal(request.status(),200);
    const packet=await request.json();
    assert.ok(packet.projectContext.tasks.some(item=>item.title===marker));
    const sealedPacket=await fetch(resumedProfile.planner+'api/packet',{method:'POST',headers:{
        Authorization:'Bearer '+app.token,'Content-Type':'application/json',
    },body:JSON.stringify({packetSha256:packet.packetSha256})});
    assert.equal(sealedPacket.status,200);
    const contents=(await sealedPacket.json()).implementationPacket;
    assert.ok(contents.persistentProjectState.chatLedger.tasks.items.some(item=>item.id===remembered&&item.title===marker));
    await planner.close();
});
