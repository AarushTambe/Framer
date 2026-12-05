const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

const launcher = path.resolve(__dirname,'../scripts/start-local-assisted.cjs');
const chatLedger = process.env.FRAMER_TEST_CHATLEDGER;

test('restartable launcher retains project knowledge and verifies saved scope before startup', {
    skip: process.platform!=='win32' || !chatLedger,
    timeout: 120_000,
}, async t => {
    const temp = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp,'framer-assisted-preview-'));
    const source = fs.mkdtempSync(path.join(temp,'framer-restart-source-'));
    fs.writeFileSync(path.join(source,'catalog.json'),'{"archive":"Old"}');
    fs.writeFileSync(path.join(source,'acceptance.json'),
        '{"schemaVersion":1,"checks":[{"path":"catalog.json","key":"archive","equals":"New"}]}');
    const tokens = {
        FRAMER_ASSISTED_PREVIEW_KEY: randomBytes(32).toString('hex'),
        FRAMER_PLAN_APPROVAL_KEY: randomBytes(32).toString('hex'),
        FRAMER_PLAN_CONTROL_TOKEN: randomBytes(32).toString('base64url'),
        CHATLEDGER_LOCAL_TOKEN: randomBytes(32).toString('base64url'),
    };
    const args = ['--chatledger',chatLedger,'--repo',source,'--source','catalog.json','--allow-edit','catalog.json',
        '--source','acceptance.json','--acceptance-json','acceptance.json','--preview-state',root];
    let active;
    async function stop() {
        if (!active) return;
        const child = active;
        active = undefined;
        if (child.process.connected) child.process.send('stop-assisted-fixture');
        const result = await child.closed;
        assert.equal(result.code,0,result.stderr);
    }
    t.after(async () => {
        await stop();
        assert.equal(path.dirname(root),temp);
        assert.equal(path.dirname(source),temp);
        // Retain any fixture whose PostgreSQL cleanup could not be verified.
        if (!fs.existsSync(path.join(root,'data','postmaster.pid'))) fs.rmSync(root,{recursive:true});
        fs.rmSync(source,{recursive:true});
    });

    function start(overrides = {}) {
        const child = spawn(process.execPath,[launcher,...args],{
            env:{...process.env,...tokens,...overrides},stdio:['ignore','pipe','pipe','ipc'],windowsHide:true,
        });
        let stderr = '';
        child.stderr.on('data',chunk=>{stderr+=chunk;});
        const closed = once(child,'close').then(([code])=>({code,stderr}));
        const lines = readline.createInterface({input:child.stdout});
        const ready = new Promise((resolve,reject)=>{
            lines.on('line',line=>{
                if (line.startsWith('{"mode":')) {
                    try {resolve(JSON.parse(line));} catch(error) {reject(error);}
                }
            });
            void closed.then(result=>reject(new Error(result.stderr||'Launcher stopped before readiness.')));
        });
        void ready.catch(()=>{});
        return {process:child,closed,ready};
    }
    async function ledger(endpoint, body) {
        const response = await fetch(endpoint,{
            method:body?'POST':'GET',headers:{Authorization:'Bearer '+tokens.CHATLEDGER_LOCAL_TOKEN,'Content-Type':'application/json'},
            body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000),redirect:'error',
        });
        assert.ok(response.ok,String(response.status));
        return response.json();
    }

    active = start();
    const initial = await active.ready;
    assert.equal(initial.persistence,'disposable-preview');
    assert.equal(initial.resumed,false);
    const origin = new URL(initial.projects).origin;
    const retained = await ledger(origin+'/api/tasks',{projectId:initial.projectId,title:'Retained restart verification context'});
    await stop();
    assert.ok(fs.existsSync(path.join(root,'launcher.json')));
    assert.ok(fs.existsSync(path.join(root,'assisted.sqlite')));
    assert.ok(!fs.existsSync(path.join(root,'launcher.lock')));
    assert.ok(!fs.existsSync(path.join(root,'data','postmaster.pid')));

    const changedCredentials = start({FRAMER_ASSISTED_PREVIEW_KEY:randomBytes(32).toString('hex')});
    const rejected = await changedCredentials.closed;
    assert.equal(rejected.code,1);
    assert.match(rejected.stderr,/scope or credentials changed/i);
    assert.ok(!fs.existsSync(path.join(root,'data','postmaster.pid')));

    const config = path.join(root,'data','postgresql.conf');
    const before = fs.readFileSync(config);
    fs.appendFileSync(config,'\n# fixture drift\n');
    try {
        const changedConfig = await start().closed;
        assert.equal(changedConfig.code,1);
        assert.match(changedConfig.stderr,/identity changed/i);
        assert.ok(!fs.existsSync(path.join(root,'data','postmaster.pid')));
    } finally {fs.writeFileSync(config,before);}

    active = start();
    const resumed = await active.ready;
    assert.equal(resumed.resumed,true);
    for (const key of ['projects','graph','projectId','taskId','repositoryId']) assert.equal(resumed[key],initial[key]);
    const context = await ledger(origin+'/framer/v1/projects/'+initial.projectId+'/context');
    assert.ok(context.tasks.items.some(item=>item.id===retained.task.id&&item.title==='Retained restart verification context'));
    const apiProcess = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
        `(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${active.process.pid} AND Name = 'node.exe'" | ` +
        `Where-Object { $_.CommandLine -match 'services/api/src/dev\\.ts' }).ProcessId`],
        {encoding:'utf8',timeout:10000,windowsHide:true});
    assert.equal(apiProcess.status,0,apiProcess.stderr);
    assert.match(apiProcess.stdout.trim(),/^[1-9][0-9]*$/);
    process.kill(Number(apiProcess.stdout.trim()));
    const unexpected = await active.closed;
    active = undefined;
    assert.equal(unexpected.code,1,unexpected.stderr);
    assert.match(unexpected.stderr,/ChatLedger API stopped unexpectedly .*relaunch/i);
    assert.ok(!fs.existsSync(path.join(root,'launcher.lock')));
    assert.ok(!fs.existsSync(path.join(root,'data','postmaster.pid')));

    active = start();
    assert.equal((await active.ready).projectId,initial.projectId);
    await stop();
});
