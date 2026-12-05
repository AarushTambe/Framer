const { spawn, spawnSync } = require('node:child_process');
const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { parseArgs } = require('node:util');

const framer = path.resolve(__dirname, '..');
const usage = 'node scripts/start-local-assisted.cjs --chatledger <checkout> --repo <source> --source <relative-file> --allow-edit <relative-file> [--acceptance-json <protected-file> | --operator-verification] [--preview-state <private-temp-directory> | --workspace-state <private-profile-directory>] [--smoke]';
const tokenPattern = /^[A-Za-z0-9_-]{43,128}$/;
const keyPattern = /^[a-f0-9]{64}$/;
const installationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const systemIdPattern = /^[0-9]{1,20}$/;
const childEnv = () => Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT',
    'LOCALAPPDATA', 'APPDATA', 'USERPROFILE'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));

function checked(command, args, cwd, env, postgres = false) {
    const run = spawnSync(command, args, { cwd, env, windowsHide: true, timeout: 60000,
        stdio: postgres ? 'inherit' : 'ignore' });
    if (run.status !== 0) throw new Error(path.basename(command) + ' failed. Review prerequisites and local fixture permissions.');
}
async function port() {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const value = server.address().port;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    return value;
}

function assertPrivatePreviewRoot(directory, temp) {
    const root = path.resolve(directory);
    if (path.dirname(root) !== temp || !/^framer-assisted-preview-[a-z0-9-]+$/i.test(path.basename(root)) ||
        !fs.lstatSync(root).isDirectory() || fs.realpathSync.native(root) !== root) {
        throw new Error('Select an existing private canonical framer-assisted-preview-* directory immediately under Windows temp.');
    }
    return root;
}

function assertPrivateWorkspaceRoot(directory) {
    const localSetting = process.env.LOCALAPPDATA ?? '';
    if (!path.isAbsolute(localSetting) || !fs.lstatSync(localSetting,{throwIfNoEntry:false})?.isDirectory()) {
        throw new Error('Permanent Framer state requires a private LocalAppData directory.');
    }
    const local = fs.realpathSync.native(localSetting);
    if (local.toLowerCase()!==path.resolve(localSetting).toLowerCase()) {
        throw new Error('Permanent Framer state requires a private LocalAppData directory without redirection.');
    }
    const root = path.resolve(directory);
    const framerRoot = path.join(local,'Framer');
    const installation = path.join(framerRoot,'assisted-v1');
    const profiles = path.join(installation,'projects');
    if (!path.isAbsolute(directory) || path.dirname(root)!==profiles ||
        !installationPattern.test(path.basename(root))) {
        throw new Error('Select an existing private permanent Framer profile under LocalAppData.');
    }
    for (const dir of [local,framerRoot,installation,profiles,root]) {
        if (!fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory() || fs.realpathSync.native(dir)!==dir) {
            throw new Error('Permanent Framer state requires canonical directories without junctions.');
        }
    }
    return root;
}

function hmac(key, domain, value) {
    return createHmac('sha256', key).update(domain + '\0').update(value).digest('hex');
}

function previewScope(directory, settings, credentials) {
    const manifestPath = path.join(directory, 'launcher.json');
    const signature = state => hmac(credentials.previewKey, 'framer-assisted-launcher-v1',
        JSON.stringify([settings, credentials.approvalKey, credentials.planToken, credentials.ledgerToken, state]));
    const entries = fs.readdirSync(directory);
    if (!entries.includes('launcher.json') && entries.length) {
        throw new Error('A new preview directory must be empty. An incomplete preview will not be adopted.');
    }
    let saved;
    if (entries.includes('launcher.json')) {
        const stat = fs.lstatSync(manifestPath);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw new Error('Invalid preview launcher identity file.');
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !keyPattern.test(parsed.signature ?? '') ||
            !timingSafeEqual(Buffer.from(parsed.signature,'hex'),Buffer.from(signature(parsed.state),'hex'))) {
            throw new Error('Preview launch scope or credentials changed.');
        }
        saved = parsed.state;
        if (!saved || saved.version !== 1 || !installationPattern.test(saved.installation) || !systemIdPattern.test(saved.systemId) ||
            !keyPattern.test(saved.configuration ?? '') ||
            !['projectId','taskId','repositoryId'].every(key=>installationPattern.test(saved[key] ?? '')) ||
            ![saved.pgPort,saved.apiPort].every(port=>Number.isInteger(port)&&port>0&&port<=65535) ||
            saved.pgPort===saved.apiPort) throw new Error('Invalid saved preview identities.');
    }
    return {
        saved,
        write(state) {
            const fd = fs.openSync(manifestPath, 'wx', 0o600);
            try {
                fs.writeFileSync(fd, JSON.stringify({state,signature:signature(state)}));
                fs.fsyncSync(fd);
            } finally { fs.closeSync(fd); }
        },
    };
}

function pgSystemId(pgBin, data, env) {
    const result = spawnSync(path.join(pgBin,'pg_controldata.exe'),[data],{
        env:{...env,LC_ALL:'C'},windowsHide:true,encoding:'utf8',timeout:10000,maxBuffer:65536,
    });
    const id = /^Database system identifier:\s*([0-9]+)\s*$/m.exec(result.stdout ?? '')?.[1];
    if (result.status!==0 || !id || !systemIdPattern.test(id)) throw new Error('Could not confirm disposable PostgreSQL identity.');
    return id;
}

function checkPreviewData(directory) {
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync.native(directory)!==directory) {
        throw new Error('Preview database must be a canonical directory.');
    }
    for (const item of fs.readdirSync(directory)) {
        const target = path.join(directory,item);
        const stat = fs.lstatSync(target);
        if (stat.isDirectory()) checkPreviewData(target);
        else if (!stat.isFile() || stat.nlink !== 1) throw new Error('Preview database contains an unsafe filesystem link.');
    }
}

function databaseConfiguration(directory) {
    const hash = createHash('sha256');
    for (const name of ['postgresql.conf','postgresql.auto.conf','pg_hba.conf','pg_ident.conf']) {
        const file = path.join(directory,name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink!==1 || stat.size>1024*1024) throw new Error('Unsafe preview database configuration.');
        hash.update(name+'\0').update(fs.readFileSync(file)).update('\0');
    }
    return hash.digest('hex');
}

async function main() {
    const { values } = parseArgs({ options: {
        chatledger: {type:'string'}, repo: {type:'string'}, source: {type:'string', multiple:true},
        'allow-edit': {type:'string', multiple:true}, 'acceptance-json': {type:'string'}, 'operator-verification':{type:'boolean'},
        'preview-state': {type:'string'}, 'workspace-state': {type:'string'},
        smoke: {type:'boolean'}, help: {type:'boolean'},
    }});
    if (values.help) { console.log(usage); return; }
    if (values['acceptance-json'] && values['operator-verification']) throw new Error('Choose one verification mode.');
    if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '22') throw new Error('Requires Windows and Node 22.');
    const permanent = values['workspace-state']!==undefined;
    if (permanent && (values['preview-state']!==undefined || !values['operator-verification'])) {
        throw new Error('A permanent workspace requires operator verification and its own state directory.');
    }
    const projectName = permanent ? process.env.FRAMER_WORKSPACE_PROJECT_NAME ?? 'Local assisted workspace' : 'Local assisted workspace';
    const initialRequirement=permanent?process.env.FRAMER_WORKSPACE_REQUIREMENT:undefined;
    delete process.env.FRAMER_WORKSPACE_REQUIREMENT;
    if(initialRequirement!==undefined&&(!initialRequirement.trim()||initialRequirement.length>2048)) {
        throw new Error('Use a nonempty workspace requirement of at most 2048 characters.');
    }
    if (permanent && (projectName.length>100 || !projectName.trim() || /[\p{Cc}\p{Cf}]/u.test(projectName))) {
        throw new Error('Use a printable permanent project name of at most 100 characters.');
    }
    if (!values.repo || !values.chatledger || !values.source?.length || !values['allow-edit']?.length ||
        values.source.some(p => p.startsWith('-')) || values['allow-edit'].some(p => !values.source.includes(p))) throw new Error(usage);
    const repo = fs.realpathSync.native(values.repo);
    const ledger = fs.realpathSync.native(values.chatledger);
    const pgToken = process.env.CHATLEDGER_LOCAL_TOKEN;
    const planToken = process.env.FRAMER_PLAN_CONTROL_TOKEN;
    if (!tokenPattern.test(pgToken ?? '') || !tokenPattern.test(planToken ?? '') || pgToken === planToken) {
        throw new Error('Set separate private CHATLEDGER_LOCAL_TOKEN and FRAMER_PLAN_CONTROL_TOKEN values of 43–128 base64url characters.');
    }
    const durable = permanent || values['preview-state']!==undefined;
    const previewKey = process.env.FRAMER_ASSISTED_PREVIEW_KEY;
    const approvalKey = durable ? process.env.FRAMER_PLAN_APPROVAL_KEY : randomBytes(32).toString('hex');
    if (durable && (!keyPattern.test(previewKey ?? '') || !keyPattern.test(approvalKey ?? '') ||
        new Set([previewKey,approvalKey,planToken,pgToken]).size!==4 ||
        (!values['operator-verification'] && !values['acceptance-json']))) {
        throw new Error('Persistent state requires an explicit verification mode and four independent stable private credentials.');
    }
    const workspaceRoot = permanent ? assertPrivateWorkspaceRoot(values['workspace-state']) : undefined;
    const env = { ...childEnv(), DOTENV_CONFIG_PATH: os.devNull };
    const prerequisites=spawnSync(process.execPath,[path.join(__dirname,'check-local-release.cjs'),framer,ledger],{
        cwd:framer,env,windowsHide:true,timeout:10000,encoding:'utf8',maxBuffer:16384,
    });
    if (prerequisites.status!==0) {
        let incompatible=false;
        try {
            incompatible=JSON.parse(prerequisites.stdout).checks.some(check=>
                check.name==='ChatLedger Framer integration files' && check.passed===false);
        } catch { /* Use the generic prerequisite error if the probe produced no report. */ }
        throw new Error(incompatible ? 'Incompatible ChatLedger checkout. Select a release with Framer API v1, readiness, control and graph.' :
            'Local release prerequisites failed. Run check-local-release.cjs for details.');
    }
    const pgBin = env.PATH.split(path.delimiter).map(p => p.replace(/^"|"$/g, '')).find(p =>
        path.isAbsolute(p) && ['pg_ctl.exe','initdb.exe','postgres.exe'].every(name => fs.existsSync(path.join(p,name))));
    if (!pgBin) throw new Error('Add the PostgreSQL bin directory to PATH.');
    const temp = fs.realpathSync.native(os.tmpdir());
    const previewRoot = values['preview-state'] ? assertPrivatePreviewRoot(values['preview-state'],temp) : undefined;
    const stateRoot = workspaceRoot ?? previewRoot;
    const fixture = stateRoot ?? fs.mkdtempSync(path.join(temp, 'framer-local-assisted-'));
    const data = path.join(fixture, 'data');
    const preview = stateRoot ? previewScope(stateRoot,{
        ...(permanent?{workspaceRoot,projectName}:{previewRoot}),repo,ledger,sources:[...values.source].sort(),editable:[...values['allow-edit']].sort(),
        acceptance:values['acceptance-json']??null,operator:values['operator-verification']===true,
    },{previewKey,approvalKey,planToken,ledgerToken:pgToken}) : undefined;
    const saved = preview?.saved;
    const installation = saved?.installation ?? randomUUID();
    const lockFile = path.join(fixture,'launcher.lock');
    const lock = preview ? fs.openSync(lockFile,'wx',0o600) : undefined;
    const pgctl = path.join(pgBin, 'pg_ctl.exe');
    const children = [];
    let halted = false;
    let stop;
    const stopping = new Promise(resolve => { stop = () => { halted = true; resolve(); }; });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('disconnect', stop);
    const onMessage = message => { if (message === 'stop-assisted-fixture' || (permanent && message === 'stop-assisted-workspace')) stop(); };
    process.on('message', onMessage);
    function service(name, args, cwd, serviceEnv, canClose=false) {
        const stdio = canClose ? ['ignore','pipe','ignore','ipc'] : ['ignore','pipe','ignore'];
        const child = spawn(process.execPath, args, { env:serviceEnv, cwd, stdio, windowsHide:true });
        const closed = once(child, 'close').then(([code, signal]) => ({name, code, signal}),
            () => { throw new Error(`Unable to start ${name}. Check the local prerequisites and relaunch.`); });
        children.push({child, closed, canClose});
        const lines = createInterface({input:child.stdout});
        const first = once(lines, 'line').then(([line]) => line);
        const ended = closed.then(() => { throw new Error(`${name} exited before readiness. Check the local prerequisites and relaunch.`); });
        return { child, closed, ready: Promise.race([first, ended, stopping.then(() => { throw new Error('Startup cancelled.'); }),
            new Promise((_,reject) => setTimeout(() => reject(new Error('Service readiness deadline exceeded.')),15000).unref())]) };
    }
    let attemptedStart = false;
    let started = false;
    let previewBuild;
    try {
        const pgPort = saved?.pgPort ?? await port();
        let apiPort = saved?.apiPort ?? await port();
        while (apiPort===pgPort) apiPort=await port();
        const password = preview ? hmac(previewKey,'framer-assisted-postgres-password-v1',installation) : randomBytes(32).toString('hex');
        if (saved) checkPreviewData(data);
        else {
            const pwfile = path.join(fixture,'init.pw');
            fs.writeFileSync(pwfile,password+'\n',{flag:'wx',mode:0o600});
            try {
                checked(path.join(pgBin,'initdb.exe'),['-D',data,'-U','fixture','-A','scram-sha-256','--pwfile='+pwfile,'--encoding=UTF8','--no-locale'],fixture,env);
            } finally { fs.unlinkSync(pwfile); }
        }
        const systemId = preview ? pgSystemId(pgBin,data,env) : undefined;
        const configuration = preview ? databaseConfiguration(data) : undefined;
        if ((saved && (systemId!==saved.systemId || configuration!==saved.configuration)) || fs.existsSync(path.join(data,'postmaster.pid'))) {
            throw new Error('Preview database identity changed or another process owns it.');
        }
        const postgresLog = path.join(fixture,'postgres.log');
        if (preview && fs.existsSync(postgresLog)) {
            const stat = fs.lstatSync(postgresLog);
            if (!stat.isFile() || stat.nlink!==1) throw new Error('Unsafe preview database log.');
        }
        attemptedStart = true;
        checked(pgctl,['-D',data,'-w','-l',postgresLog,'-o','-h 127.0.0.1 -p '+pgPort,'start'],fixture,env,true);
        started = true;
        const databaseUrl = 'postgresql://fixture:'+password+'@127.0.0.1:'+pgPort+'/postgres';
        // Verify against a clean environment in a separate process before any SQL mutation.
        const identity = "const fs=require('node:fs');const {Client}=require('pg');(async()=>{const c=new Client({connectionString:process.env.DATABASE_URL});await c.connect();try{const r=await c.query('SHOW data_directory');if(fs.realpathSync.native(r.rows[0].data_directory)!==fs.realpathSync.native(process.argv[1]))process.exitCode=1;if(process.argv[2]&&(await c.query('SELECT system_identifier::text FROM pg_control_system()')).rows[0].system_identifier!==process.argv[2])process.exitCode=1}finally{await c.end()}})().catch(()=>{process.exitCode=1})";
        const dbEnv = {...env,DATABASE_URL:databaseUrl};
        checked(process.execPath,['-e',identity,data,...(systemId?[systemId]:[])],ledger,dbEnv);
        checked(process.execPath,['--import','tsx','services/api/src/run-migration.ts'],ledger,dbEnv);
        const origin = 'http://127.0.0.1:'+apiPort;
        const api = service('ChatLedger API',['--import','tsx','services/api/src/dev.ts'],ledger,{...dbEnv,PORT:String(apiPort),
            CHATLEDGER_LOCAL_TOKEN:pgToken,CHATLEDGER_OWNER_EMAIL:'assisted@fixture.invalid',CHATLEDGER_OWNER_NAME:'Disposable local owner'});
        if ((await api.ready).trim() !== 'ChatLedger API running locally at '+origin) throw new Error('Unexpected API readiness response.');
        async function request(route, body) {
            const result = await fetch(origin+route,{ method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(3000),
                headers:{ Authorization:'Bearer '+pgToken,'Content-Type':'application/json' },body:body?JSON.stringify(body):undefined });
            if (!result.ok) throw new Error('Disposable API rejected '+route+' with HTTP '+result.status);
            return result.json();
        }
        const capabilities=await request('/framer/v1/capabilities');
        if (capabilities?.schemaVersion!==1 || capabilities.apiVersion!=='v1' ||
            capabilities.revisionAlgorithm!=='full-v2' || capabilities.baseUrl!==origin+'/framer/v1' ||
            capabilities.features?.controlUi!==true || capabilities.features?.graphCheckpoints!==true ||
            capabilities.reviewContextAlgorithm!=='review-context:v2' ||
            capabilities.features?.reviewContextFreshness!==true) {
            throw new Error('Incompatible ChatLedger API. Framer requires API v1, full-v2, review-context:v2, graph checkpoints and the control UI.');
        }
        for (const route of ['/framer/control','/framer/graph']) {
            const page=await fetch(origin+route,{redirect:'error',signal:AbortSignal.timeout(3000)});
            await page.body?.cancel();
            if (!page.ok || !page.headers.get('content-type')?.startsWith('text/html')) {
                throw new Error(`ChatLedger cannot serve ${route} (HTTP ${page.status}). Check the compatible release and installation directory.`);
            }
        }
        async function verifyReadiness(allowOwnerBootstrap=false) {
            const ready=await fetch(origin+'/framer/v1/readiness',{redirect:'error',signal:AbortSignal.timeout(3000),
                headers:{Authorization:'Bearer '+pgToken}});
            const state=await ready.json().catch(()=>null);
            if (ready.status===200 && state?.schemaVersion===1 && state.ready===true &&
                Array.isArray(state.missingMigrations) && state.missingMigrations.length===0) return;
            if (allowOwnerBootstrap && ready.status===503 && state?.schemaVersion===1 && state.ready===false &&
                state.code==='OWNER_MISSING' && Array.isArray(state.missingMigrations) && state.missingMigrations.length===0) return;
            throw new Error(`ChatLedger is not ready for Framer (HTTP ${ready.status}). Check the compatible release, schema and configured owner.`);
        }
        await verifyReadiness(!saved);
        let projectId=saved?.projectId;
        let taskId=saved?.taskId;
        const repositoryId=saved?.repositoryId??randomUUID();
        if (!saved) {
            const {project} = await request('/api/projects',{name:projectName});
            projectId=project.id;
            const {task} = await request('/api/tasks',{projectId,title:'Assisted development'});
            taskId=task.id;
            await verifyReadiness();
        }
        const context = await request('/framer/v1/projects/'+projectId+'/context');
        if (context.project?.id !== projectId) throw new Error('Disposable project health check failed.');
        if (saved) await request('/framer/v1/projects/'+projectId+'/tasks/'+taskId+'/run-evidence');
        else preview?.write({version:1,installation,systemId,configuration,pgPort,apiPort,projectId,taskId,repositoryId});
        if (preview) previewBuild=fs.mkdtempSync(path.join(temp,'framer-assisted-build-'));
        const build = previewBuild ?? path.join(fixture,'framer-build');
        checked(process.execPath,[path.join(framer,'node_modules/typescript/bin/tsc'),'-p',path.join(framer,'tsconfig.json'),'--outDir',build,'--incremental','false'],framer,env);
        const args = [path.join(build,'cli/index.js'),'plan-control',...values.source,'--chatledger-project',projectId,
            '--chatledger-navigation-origin',origin,...values['allow-edit'].flatMap(p=>['--allow-edit',p])];
        if (previewRoot) args.push('--preview-state',previewRoot);
        if (workspaceRoot) args.push('--workspace-state',workspaceRoot);
        if (values['acceptance-json']) args.push('--acceptance-json',values['acceptance-json'],
            '--evidence-task',taskId,'--observation-repository',repositoryId);
        if(values['operator-verification']) args.push('--operator-verification','--evidence-task',taskId,'--observation-repository',repositoryId);
        const plan = service('Framer planner',args,repo,{...env,NODE_PATH:path.join(framer,'node_modules'),CHATLEDGER_ORIGIN:origin,
            CHATLEDGER_LOCAL_TOKEN:pgToken,FRAMER_PLAN_CONTROL_TOKEN:planToken,FRAMER_PLAN_APPROVAL_KEY:approvalKey,
            ...(initialRequirement===undefined?{}:{FRAMER_WORKSPACE_REQUIREMENT:initialRequirement}),
            ...(preview?{FRAMER_ASSISTED_PREVIEW_KEY:previewKey}:{})},permanent);
        const ready = JSON.parse(await plan.ready);
        if (ready.mode!=='plan-review' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/.test(ready.url)) throw new Error('Unexpected Framer endpoint.');
        const page=await fetch(ready.url,{redirect:'error',signal:AbortSignal.timeout(3000)});
        if (!page.ok || !(await page.text()).includes('Framer plan control')) throw new Error('Planning page health check failed.');
        console.log(JSON.stringify({mode:permanent?'local-assisted':'disposable-assisted',planner:ready.url,projects:origin+'/framer/control',
            graph:origin+'/framer/graph',projectId,taskId,repositoryId,
            ...(preview?{persistence:permanent?'permanent-workspace':'disposable-preview',resumed:Boolean(saved)}:{})}));
        if (!values.smoke && !halted) {
            const exit = await Promise.race([stopping,api.closed,plan.closed]);
            // The disposable planner can end normally when its session timer expires.
            if (exit && !halted && (permanent || exit.name !== 'Framer planner' || exit.code !== 0 || exit.signal !== null)) {
                const status = exit.signal ? `signal ${exit.signal}` : exit.code === null ? 'no exit code' : `exit code ${exit.code}`;
                throw new Error(`${exit.name} stopped unexpectedly (${status}). Check the local prerequisites and relaunch.`);
            }
        }
    } finally {
        for (const {child,closed,canClose} of children.reverse()) {
            if (canClose && child.connected) {
                child.send('stop-assisted-workspace',()=>{});
                let deadline;
                try {
                    await Promise.race([closed.catch(()=>{}),new Promise(resolve=>{deadline=setTimeout(resolve,5000);})]);
                } finally {clearTimeout(deadline);}
            }
            if (child.exitCode===null && child.signalCode===null) child.kill();
            await closed.catch(()=>{});
        }
        if ((permanent?started:attemptedStart) && fs.existsSync(path.join(data,'postmaster.pid'))) {
            checked(pgctl,['-D',data,'-w','-m','fast','stop'],fixture,env,true);
        }
        if (!preview && path.dirname(fs.realpathSync.native(fixture))===temp && !fs.existsSync(path.join(data,'postmaster.pid'))) {
            fs.rmSync(fixture,{recursive:true});
        }
        if (previewBuild && path.dirname(fs.realpathSync.native(previewBuild))===temp) fs.rmSync(previewBuild,{recursive:true});
        if (lock!==undefined) {fs.closeSync(lock); fs.unlinkSync(lockFile);}
        process.removeListener('SIGINT',stop);
        process.removeListener('SIGTERM',stop);
        process.removeListener('disconnect',stop);
        process.removeListener('message',onMessage);
    }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
