const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { createInterface } = require('node:readline');
const { parseArgs } = require('node:util');
const { page, script } = require('./assisted-workspace-page.cjs');

const repositoryRoot = path.resolve(__dirname,'..');
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const token = () => randomBytes(32).toString('base64url');
const hash = text => createHash('sha256').update(text).digest();
const same = (a,b) => typeof a==='string' && timingSafeEqual(hash(a),hash(b));
const denyNames = /^(?:node_modules|dist|build|out|coverage|vendor|target|credentials?|secrets?|tokens?|service-account|id_(?:rsa|dsa|ecdsa|ed25519))(?:\.|$)/i;
const sourceTypes = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|c|cpp|h|hpp|rb|php|swift|vue|svelte|html|css|scss|json|md|toml|ya?ml|sql)$/i;
const reserved = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const rootAcl = String.raw`
$ErrorActionPreference='Stop'
$base=[IO.Path]::GetFullPath($env:LOCALAPPDATA)
function TestDirectory([string]$path) {
    $entry=Get-Item -LiteralPath $path -Force
    if (!$entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe directory' }
}
TestDirectory $base
$parent=Join-Path $base 'Framer'
if (!(Test-Path -LiteralPath $parent)) { [void][IO.Directory]::CreateDirectory($parent) }
TestDirectory $parent
$root=Join-Path $parent 'assisted-v1'
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User
$system=[Security.Principal.SecurityIdentifier]::new('S-1-5-18')
if (!(Test-Path -LiteralPath $root)) {
    $p=[Security.AccessControl.DirectorySecurity]::new()
    $p.SetAccessRuleProtection($true,$false)
    $p.SetOwner($user)
    foreach($sid in @($user,$system)) {
        $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $p.AddAccessRule($rule)
    }
    [IO.DirectoryInfo]::new($root).Create($p)
    [Console]::Write('new')
}
TestDirectory $root
$acl=[IO.Directory]::GetAccessControl($root)
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $user) { throw 'Unsafe owner' }
$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (!$rules.Count -or @($rules | Where-Object { $_.IdentityReference -ne $user -and $_.IdentityReference -ne $system }).Count) { throw 'Unsafe access rules' }
`;
const protect = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
$entropy=[Text.Encoding]::UTF8.GetBytes('Framer assisted-v1 local credential')
$result=[Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,$scope)
[Console]::Write([Convert]::ToBase64String($result))
`;
const unprotect = protect.replace('::Protect(', '::Unprotect(');

function windowsScript(scriptBody, input) {
    const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const result=spawnSync(ps,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(scriptBody,'utf16le').toString('base64')],
        {input,encoding:'utf8',windowsHide:true,timeout:12000,maxBuffer:8192});
    if(result.status!==0) throw new Error('Windows could not verify private storage or complete the requested local action.');
    return result.stdout.trim();
}

function canonicalDirectory(directory) {
    const absolute=path.resolve(directory);
    if(!fs.lstatSync(absolute).isDirectory() || fs.realpathSync.native(absolute)!==absolute) {
        throw new Error('Use a canonical directory without a link or junction.');
    }
    return absolute;
}
function privateFile(filename) {
    const stat=fs.lstatSync(filename);
    if(!stat.isFile() || stat.nlink!==1 || stat.size>256*1024) throw new Error('Invalid private workspace file.');
    return fs.readFileSync(filename,'utf8');
}
function repository(value) {
    if(typeof value!=='string'||value.length>512||!path.isAbsolute(value)||value.startsWith('\\\\')) throw new Error('Enter an absolute local repository path.');
    const selected=canonicalDirectory(value);
    const manifests=['.git','package.json','pyproject.toml','Cargo.toml','go.mod','.sln'];
    if(!manifests.some(name=>fs.existsSync(path.join(selected,name))) &&
        !fs.readdirSync(selected,{withFileTypes:true}).some(item=>item.isFile() && /\.(?:sln|csproj)$/i.test(item.name))) {
        throw new Error('Select the root of a repository or a supported local source project.');
    }
    return selected;
}
function eligible(relative) {
    return typeof relative==='string' && relative.length<=512 && relative.normalize('NFC')===relative && relative.split('/').every(part =>
        part.length>0 && part.length<=120 && !part.startsWith('.') && !/^\s|\s$|\.$/.test(part) &&
        !/[\\:*?"<>|\x00-\x1f\x7f]/.test(part) && !denyNames.test(part) && !reserved.test(part)) &&
        (sourceTypes.test(relative) || /(?:^|\/)(?:README|Makefile|Dockerfile)$/i.test(relative)) &&
        !/\.(?:min\.js|lock\.json)$/i.test(relative);
}
function suggest(root, requirement) {
    const terms = [...new Set(requirement.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])].slice(0,32);
    const queue = [{relative:'',depth:0}];
    const candidates = [];
    let remaining = 2400;
    let omitted = false;
    for (const {relative,depth} of queue) {
        const directory=path.join(root,relative);
        if(!fs.lstatSync(directory).isDirectory() || fs.realpathSync.native(directory)!==directory) continue;
        const handle=fs.opendirSync(directory);
        try {
            let item;
            while((item=handle.readSync())!==null) {
                if(--remaining<0){omitted=true;break;}
                if(item.name.startsWith('.')||denyNames.test(item.name)) continue;
                const relativePath=relative?relative+'/'+item.name:item.name;
                if(item.isDirectory()) {
                    if(depth<6) queue.push({relative:relativePath,depth:depth+1});
                    else omitted=true;
                } else if(item.isFile()&&eligible(relativePath)) {
                    const lowered=relativePath.toLowerCase();
                    const matched=terms.filter(term=>lowered.includes(term));
                    candidates.push({path:relativePath,score:matched.length,reason:matched.length?'Matching path terms: '+matched.join(', '):'Source or project file'});
                }
            }
        } finally {handle.closeSync();}
        if(remaining<0) break;
    }
    candidates.sort((a,b)=>b.score-a.score || a.path.localeCompare(b.path));
    return {files:candidates.slice(0,20).map(({path,reason})=>({path,reason})),omitted:omitted||candidates.length>20};
}

const exact = (body,keys) => body && !Array.isArray(body) && typeof body==='object' &&
    Object.keys(body).length===keys.length && keys.every(key=>Object.hasOwn(body,key));
const requireText = (value,max) => {
    if(typeof value!=='string'||!value.trim()||value.length>max) throw new Error('Enter a value within the displayed limit.');
    return value.trim();
};

async function main() {
    const {values}=parseArgs({options:{help:{type:'boolean'},smoke:{type:'boolean'},'no-open':{type:'boolean'},chatledger:{type:'string'}}});
    if(values.help) {
        console.log('node scripts/start-framer.cjs [--chatledger <checkout>] [--no-open] [--smoke]');
        return;
    }
    if(process.platform!=='win32'||process.versions.node.split('.')[0]!=='22'||!process.env.LOCALAPPDATA) throw new Error('Framer requires Windows and Node 22.');
    const localAppData=fs.realpathSync.native(process.env.LOCALAPPDATA);
    if(localAppData.toLowerCase()!==path.resolve(process.env.LOCALAPPDATA).toLowerCase()) throw new Error('LocalAppData must be an ordinary directory.');
    process.env.LOCALAPPDATA=localAppData;
    const ledger=canonicalDirectory(fs.realpathSync.native(values.chatledger??path.join(repositoryRoot,'..','ChatLedger')));
    if(!fs.existsSync(path.join(ledger,'services/api/src/dev.ts'))) throw new Error('Select the ChatLedger checkout.');
    const created = windowsScript(rootAcl)==='new';
    const root=canonicalDirectory(path.join(process.env.LOCALAPPDATA,'Framer','assisted-v1'));
    const lock=path.join(root,'launcher.lock');
    let lockFd;
    try { lockFd=fs.openSync(lock,'wx',0o600); }
    catch { throw new Error('The local launcher is already active or its private lock needs inspection.'); }
    const projects=path.join(root,'projects');
    const secretFile=path.join(root,'credential.dpapi');
    const registry=path.join(root,'projects.json');
    let server, active;
    let changing=false, quitting=false;
    let resolveStop;
    const stopped=new Promise(resolve=>resolveStop=resolve);
    const quit=()=>{quitting=true;resolveStop();};
    const onMessage=message=>{if(message==='stop-framer') quit();};
    process.once('SIGINT',quit);process.once('SIGTERM',quit);process.once('disconnect',quit);process.on('message',onMessage);
    async function stopProject(instance=active) {
        if(!instance)return;
        if(instance.child.connected) instance.child.send('stop-assisted-workspace',()=>{});
        const [exitCode]=await Promise.race([instance.closed,new Promise((_,reject)=>
            setTimeout(()=>reject(new Error('Project shutdown is still in progress.')),65000).unref())]);
        if(active===instance) active=undefined;
        if(exitCode!==0) throw new Error('The project service reported an unsuccessful stop. Inspect the private project before reopening.');
    }
    try {
        if(created) {
            fs.mkdirSync(projects);
            fs.writeFileSync(secretFile,windowsScript(protect,randomBytes(32).toString('base64')),{flag:'wx',mode:0o600});
        }
        canonicalDirectory(projects);
        const secret=Buffer.from(windowsScript(unprotect,privateFile(secretFile)),'base64');
        if(secret.length!==32) throw new Error('Invalid local credential.');
        const hmac=(scope,value='')=>createHmac('sha256',secret).update(scope+'\0'+value);
        const chooserToken=hmac('plan-control').digest('base64url');
        const stamp=profiles=>hmac('registry',JSON.stringify(profiles)).digest('hex');
        function save(profiles) {
            const temp=path.join(root,'projects-'+randomUUID()+'.tmp');
            fs.writeFileSync(temp,JSON.stringify({profiles,signature:stamp(profiles)}),{flag:'wx',mode:0o600,flush:true});
            fs.renameSync(temp,registry);
        }
        if(created) save([]);
        const saved=JSON.parse(privateFile(registry));
        if(!Array.isArray(saved.profiles)||saved.profiles.length>64||!same(saved.signature,stamp(saved.profiles))) {
            throw new Error('The private project list failed integrity checks.');
        }
        let profiles=saved.profiles;
        let browserCode=token();
        const browserDeadline=Date.now()+120000;
        async function start(profile, initialRequirement) {
            if(active?.ready?.id===profile.id)return active.ready;
            if(active) throw new Error('Stop the active project before switching.');
            const projectHome=canonicalDirectory(path.join(projects,profile.id));
            const localEnv=Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','COMSPEC','PATHEXT','LOCALAPPDATA','APPDATA','USERPROFILE']
                .flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]]]));
            const child=spawn(process.execPath,[path.join(__dirname,'start-local-assisted.cjs'),'--chatledger',ledger,
                '--workspace-state',projectHome,'--repo',repository(profile.repository),'--operator-verification',
                ...profile.sources.flatMap(file=>['--source',file]),...profile.editable.flatMap(file=>['--allow-edit',file])],
                {cwd:repositoryRoot,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true,env:{...localEnv,
                    FRAMER_PLAN_CONTROL_TOKEN:chooserToken,CHATLEDGER_LOCAL_TOKEN:hmac('chatledger',profile.id).digest('base64url'),
                    FRAMER_PLAN_APPROVAL_KEY:hmac('approval',profile.id).digest('hex'),
                    FRAMER_ASSISTED_PREVIEW_KEY:hmac('preview',profile.id).digest('hex'),FRAMER_WORKSPACE_PROJECT_NAME:profile.name,
                    ...(initialRequirement===undefined?{}:{FRAMER_WORKSPACE_REQUIREMENT:initialRequirement})}});
            const instance={child,closed:once(child,'close').catch(()=>[1])};
            active=instance;
            child.stderr.resume();
            void instance.closed.then(()=>{if(active===instance)active=undefined;});
            const lines=createInterface({input:child.stdout});
            const localUrl=value=>typeof value==='string'&&/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/(?:framer\/(?:control|graph))?$/.test(value);
            try {
                return await Promise.race([
                    (async()=> {
                        for await(const line of lines) {
                            if(!line.startsWith('{'))continue;
                            let ready;
                            try {ready=JSON.parse(line);} catch {continue;}
                            if(ready.persistence==='permanent-workspace'&&[ready.planner,ready.projects,ready.graph].every(localUrl)) {
                                child.stdout.resume();
                                return instance.ready={id:profile.id,planner:ready.planner,projects:ready.projects,graph:ready.graph};
                            }
                        }
                        throw new Error('The project stopped during startup. Check local prerequisites and workspace integrity.');
                    })(),
                    new Promise((_,reject)=>setTimeout(()=>reject(new Error('Project startup exceeded its deadline.')),120000).unref()),
                ]);
            } catch(error) {
                if(active===instance) await stopProject(instance).catch(()=>{});
                throw error;
            }
        }
        server=http.createServer({requestTimeout:10000,headersTimeout:5000},(req,res)=>{
            res.setHeader('Cache-Control','no-store');
            res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
            res.setHeader('X-Content-Type-Options','nosniff');
            res.setHeader('Referrer-Policy','no-referrer');
            const send=(status,body,type='application/json')=>{
                if(!res.destroyed){res.writeHead(status,{'Content-Type':type});res.end(type==='application/json'?JSON.stringify(body):body);}
            };
            const host='127.0.0.1:'+req.socket.localPort;
            if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==host||
                (req.headers.origin&&req.headers.origin!=='http://'+host)) {
                req.resume();send(403,{error:'Direct local access required.'});return;
            }
            if(req.method==='GET'&&(req.url==='/'||req.url==='/ui.js')) {
                send(200,req.url==='/'?page:script,req.url==='/'?'text/html; charset=utf-8':'text/javascript; charset=utf-8');return;
            }
            const unlock=req.url==='/api/unlock';
            if(req.method!=='POST'||(!unlock && (req.headersDistinct.authorization?.length!==1||
                !same(req.headers.authorization,'Bearer '+chooserToken)))) {
                req.resume();send(401,{error:'Local authentication required.'});return;
            }
            void (async()=>{
                let size=0; const chunks=[];
                for await(const chunk of req) {
                    size+=chunk.length;
                    if(size>65536){send(413,{error:'Request too large.'});return;}
                    chunks.push(chunk);
                }
                let body;
                try {body=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {send(400,{error:'Invalid request.'});return;}
                if(unlock) {
                    if(!exact(body,['code'])||!browserCode||Date.now()>=browserDeadline||!same(body.code,browserCode)) {
                        send(401,{error:'Local sign-in expired. Relaunch Framer to sign in.'});return;
                    }
                    browserCode=undefined;
                    send(200,{token:chooserToken});return;
                }
                if(req.url==='/api/profiles'&&exact(body,[])){send(200,{profiles,active:active?.ready});return;}
                if(req.url==='/api/ledger-access'&&exact(body,[])) {
                    if(!active?.ready||changing){send(409,{error:'Start a project before opening ChatLedger.'});return;}
                    send(200,{token:hmac('chatledger',active.ready.id).digest('base64url')});return;
                }
                if(req.url==='/api/suggest'&&exact(body,['repository','requirement'])) {
                    send(200,suggest(repository(body.repository),requireText(body.requirement,2048)));return;
                }
                if(req.url==='/api/start'||req.url==='/api/stop') {
                    if(quitting||changing){send(409,{error:'Another workspace operation is in progress.'});return;}
                    changing=true;
                    try {
                        if(req.url==='/api/stop'&&exact(body,[])){await stopProject();send(200,{});return;}
                        if(req.url!=='/api/start') throw new Error('Invalid workspace operation.');
                        let profile, initialRequirement;
                        if(exact(body,['id'])&&typeof body.id==='string'&&idPattern.test(body.id)) {
                            profile=profiles.find(item=>item.id===body.id);
                            if(!profile)throw new Error('The selected project is unavailable.');
                        } else if(exact(body,['name','repository','sources','editable','requirement'])&&!active) {
                            const repositoryPath=repository(body.repository);
                            const name=requireText(body.name,100);
                            initialRequirement=requireText(body.requirement,2048);
                            if(initialRequirement.includes('\0')) throw new Error('The requirement contains an unsupported character.');
                            if(/[\x00-\x1f\x7f]/.test(name)||profiles.length>=64||
                                !Array.isArray(body.sources)||!body.sources.length||body.sources.length>64||
                                !body.sources.every(eligible)||new Set(body.sources.map(file=>file.toLowerCase())).size!==body.sources.length||
                                !Array.isArray(body.editable)||!body.editable.length||new Set(body.editable).size!==body.editable.length||
                                !body.editable.every(file=>body.sources.includes(file))) throw new Error('Approve valid source files and an explicit editable subset.');
                            let total=0;
                            const directories=new Map();
                            for(const file of body.sources) {
                                const full=path.join(repositoryPath,file);
                                const stat=fs.lstatSync(full);
                                if(!stat.isFile()||stat.nlink!==1||stat.size>256*1024||fs.realpathSync.native(full)!==full) {
                                    throw new Error('Select ordinary source files within the repository.');
                                }
                                total+=stat.size;
                                const parts=file.split('/');
                                for(let depth=1;depth<parts.length;depth++) {
                                    const folder=parts.slice(0,depth).join('/');
                                    const key=folder.toUpperCase();
                                    if(directories.has(key)&&directories.get(key)!==folder) throw new Error('Select file paths with consistent directory casing.');
                                    directories.set(key,folder);
                                }
                            }
                            if(total>2*1024*1024) throw new Error('Selected source files exceed the 2 MiB packet limit.');
                            profile={id:randomUUID(),name,repository:repositoryPath,sources:body.sources,editable:body.editable};
                            fs.mkdirSync(path.join(projects,profile.id));
                            const updated=[...profiles,profile];
                            save(updated); profiles=updated;
                        } else throw new Error('Choose a saved project or approve the new repository scope.');
                        send(200,await start(profile,initialRequirement));return;
                    } finally {changing=false;}
                }
                send(404,{error:'Unknown workspace action.'});
            })().catch(error=>send(400,{error:error.code?'The selected path or local workspace is unavailable.':error.message}));
        });
        server.listen(0,'127.0.0.1');
        await once(server,'listening');
        const address='http://127.0.0.1:'+server.address().port+'/';
        console.log(JSON.stringify({mode:'local-workspace',url:address,created}));
        if(process.send) process.send({type:'framer-test-session',url:address,...(values['no-open']?{code:browserCode}:{})});
        if(!values.smoke&&!values['no-open']) windowsScript("Start-Process ([Console]::In.ReadToEnd())",address+'#'+browserCode);
        if(!values.smoke) await stopped;
    } finally {
        if(server){server.close();server.closeAllConnections();}
        let shutdownComplete=false;
        try {await stopProject();shutdownComplete=true;} finally {
            fs.closeSync(lockFd);
            if(shutdownComplete)fs.unlinkSync(lock);
            process.removeListener('SIGINT',quit);process.removeListener('SIGTERM',quit);process.removeListener('disconnect',quit);
            process.removeListener('message',onMessage);
        }
    }
}

main().catch(error=>{console.error(error.code?'Framer could not access its private local workspace.':error.message);process.exitCode=1;});
