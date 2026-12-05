import { spawn, execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalJson } from './packet-seal';
import { inspectSources, validateSourceCreations, type captureSources } from './source-manifest';
import { checkTypescriptGraph, failedTypescriptArchitectureRule, isTypescriptSource, parseTypescriptArchitecture, parseTypescriptSources } from './typescript-acceptance';
import { typescriptPodmanImage, typescriptReady, typescriptRunner } from './typescript-podman-runner';
import { projectPodmanReady, projectPodmanProgram } from './project-podman-program';
export { typescriptPodmanImage } from './typescript-podman-runner';

// Fixed initial profile: no host mounts, no project dependencies, no shell.
export const podmanImage = '98e6ef9c5dee87d59cef96a25b0f01181723ebe990154dec2025f3ddcddb4f5f';
const runner = `const fs=require('node:fs');
(async()=>{const {source,args}=JSON.parse(fs.readFileSync(0,'utf8'));
const module={exports:{}}; new Function('module','exports',source)(module,module.exports);
if(typeof module.exports!=='function') throw Error('Expected exported function');
const value=await module.exports(...args); const out=JSON.stringify(value);
if(out===undefined) throw Error('Expected JSON result'); process.stdout.write(out);})().catch(()=>{process.exitCode=1;});`;
const maxOutput = 8192;
const hostTimeoutMs = 15000;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function restrictedArguments(name: string, program: string, image=podmanImage) {
    if (!/^framer-[a-f0-9-]{36}$/.test(name)) throw new Error('Invalid container name.');
    return ['-d','Ubuntu','--exec','/usr/bin/podman','run','--name',name,'--rm','--interactive',
        '--pull=never','--network=none','--read-only','--read-only-tmpfs=false',
        '--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=16m','--user=1000:1000','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--memory=512m','--pids-limit=64','--cpus=1',
        '--timeout=10','--http-proxy=false','--image-volume=ignore','--log-driver=none',
        '--pid=private','--ipc=private','--uts=private','--cgroupns=private',image,'node','-e',program];
}

export const podmanArguments = (name: string) => restrictedArguments(name,runner);
const cleanupTimeoutMs = 2000;
const cleanupArguments = (name:string) => ['-d','Ubuntu','--exec','/usr/bin/podman','rm','--force','--ignore','--time','0',name];
const profileName = 'framer-00000000-0000-0000-0000-000000000000';
export const podmanProfileSha256 = sha(canonicalJson({profile:'commonjs-function-v1',argv:podmanArguments(profileName),
    maxOutput,hostTimeoutMs,cleanupArgv:cleanupArguments(profileName),cleanupTimeoutMs}));

const multiReady = 'framer-multifile-ready-v1\n';
const multiFilePath = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.cjs$/;
const multiLimits = {files:16,fileBytes:16384,sourceBytes:65536,changes:8,changedBytes:49152,wireBytes:112640} as const;
const multiEvaluator = [
    "const Module=require('node:module'),path=require('node:path'),fs=require('node:fs');",
    "const [root,entrypoint]=process.argv.slice(1);",
    "const {files,args}=JSON.parse(fs.readFileSync(0,'utf8'));",
    "const entry=path.join(root,entrypoint),allowed=new Set(files.map(name=>path.join(root,name)));",
    "const load=Module._load,resolve=Module._resolveFilename;",
    "const permitted=(name,parent)=>typeof name==='string'&&(name.startsWith('./')||name.startsWith('../')||(!parent&&name===entry));",
    "Module._load=function(name,parent,...rest){",
    " if(!permitted(name,parent)) throw Error('Unsupported dependency');",
    " return load.call(this,name,parent,...rest);",
    "};",
    "Module._resolveFilename=function(name,parent,...rest){",
    " if(!permitted(name,parent)) throw Error('Unsupported dependency');",
    " const target=resolve.call(this,name,parent,...rest);",
    " if(!allowed.has(target)) throw Error('Uncaptured dependency');",
    " return target;",
    "};",
    "const send=process.stdout.write.bind(process.stdout),encode=JSON.stringify;",
    "Promise.resolve().then(()=>{const fn=Module._load(entry,null,true);",
    " if(typeof fn!=='function') throw Error('Expected exported function');return fn(...args);",
    "}).then(value=>{const result=encode(value);if(result===undefined) throw Error('Expected JSON');send(result);",
    "}).catch(()=>{process.exitCode=1;});",
].join('\n');
const multiRunner = [
    "const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),vm=require('node:vm');",
    "const {spawnSync}=require('node:child_process');",
    "const send=value=>process.stdout.write(JSON.stringify(value));",
    // Readiness is emitted before stdin receives any candidate bytes. A late startup can only run this bootstrap.
    'process.stdout.write('+JSON.stringify(multiReady)+');',
    "const raw=fs.readFileSync(0);if(!raw.length) process.exit(0);",
    "if(raw.length>"+multiLimits.wireBytes+") throw Error('Input limit exceeded');",
    "const {files,entrypoint,args}=JSON.parse(raw);",
    "if(!Array.isArray(files)||files.length<1||files.length>"+multiLimits.files+"||!Array.isArray(args)) throw Error('Invalid input');",
    "const pathPattern="+multiFilePath+";",
    "const names=new Set();let size=0;",
    "for(const {path:name,contentBase64} of files){",
    " if(typeof name!=='string'||!pathPattern.test(name)||names.has(name)||typeof contentBase64!=='string') throw Error('Invalid source');",
    " const bytes=Buffer.from(contentBase64,'base64');size+=bytes.length;",
    " if(bytes.length>"+multiLimits.fileBytes+"||size>"+multiLimits.sourceBytes+"||bytes.toString('base64')!==contentBase64) throw Error('Source limit exceeded');",
    " names.add(name);",
    " const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes).replace(/^\\uFEFF/,'').replace(/^#![^\\r\\n]*/,'');",
    " try{new vm.Script(Module.wrap(text));}catch(error){if(!(error instanceof SyntaxError)) throw error;send({kind:'syntax'});process.exit(0);}",
    "}",
    "if(!names.has(entrypoint)) throw Error('Missing entry point');",
    "const root=fs.mkdtempSync('/tmp/framer-');",
    "for(const {path:name,contentBase64} of files){",
    " const target=path.join(root,name);fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});",
    " fs.writeFileSync(target,Buffer.from(contentBase64,'base64'),{flag:'wx',mode:0o600});",
    "}",
    "const child=spawnSync(process.execPath,['--permission','--allow-fs-read='+root,'-e',"+JSON.stringify(multiEvaluator)+",root,entrypoint],",
    " {cwd:root,env:{},input:JSON.stringify({files:[...names],args}),maxBuffer:"+maxOutput+",encoding:'utf8'});",
    "if(child.error?.code==='ENOBUFS'||Buffer.byteLength(child.stdout||'')+Buffer.byteLength(child.stderr||'')>"+maxOutput+"){send({kind:'overflow'});process.exit(0);}",
    "if(child.error||child.signal) throw Error('Evaluator transport failed');",
    "if(child.status!==0){send({kind:'execution'});process.exit(0);}",
    "let value;try{value=JSON.parse(child.stdout);}catch{send({kind:'invalid'});process.exit(0);}",
    "send({kind:'functional',value});",
].join('\n');

export const multiPodmanArguments = (name: string) => restrictedArguments(name,multiRunner);
const rootlessArgv = ['-d','Ubuntu','--exec','/usr/bin/podman','info','--format','{{.Host.Security.Rootless}}'];
const rootlessTimeoutMs = 5000;
export const multiPodmanProfileSha256 = sha(canonicalJson({
    profile:'commonjs-multifile-v1',argv:multiPodmanArguments(profileName),limits:multiLimits,maxOutput,hostTimeoutMs,
    cleanupArgv:cleanupArguments(profileName),cleanupTimeoutMs,startup:'release-input-after-ready',startupFallbackSeconds:10,
    rootlessArgv,rootlessTimeoutMs,
}));
export const typescriptPodmanArguments = (name:string) => restrictedArguments(name,typescriptRunner,typescriptPodmanImage);
export const typescriptPodmanProfileSha256 = sha(canonicalJson({
    profile:'typescript-ignore-v1',argv:typescriptPodmanArguments(profileName),limits:multiLimits,maxOutput,hostTimeoutMs,
    cleanupArgv:cleanupArguments(profileName),cleanupTimeoutMs,startup:'release-input-after-ready',startupFallbackSeconds:10,
    rootlessArgv,rootlessTimeoutMs,hostAcceptance:'direct-export-forwarding-ast-v1',dependencyGraph:'captured-relative-and-ignore-5.3.2-v1',
}));

export function windowsPodmanHost() {
    if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('The qualified profile requires Windows WSL.');
    const root = process.env.SystemRoot;
    if (!path.win32.isAbsolute(root)) throw new Error('Invalid Windows system directory.');
    const env = Object.fromEntries(['SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP']
        .flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]]]));
    return {wsl:path.join(root,'System32','wsl.exe'),cwd:root,env,windowsHide:true as const};
}

/** Run-local positive control with no candidate bytes. */
export async function assertMultiPodmanRootless(signal:AbortSignal) {
    signal.throwIfAborted();
    const {wsl,...host}=windowsPodmanHost();
    await new Promise<void>((resolve,reject)=>{
        execFile(wsl,rootlessArgv,{...host,signal,timeout:rootlessTimeoutMs,maxBuffer:maxOutput},(error,stdout,stderr)=>{
            if (error || stdout.trim()!=='true' || stderr.trim()!=='') {
                reject(new Error('Multi-file execution requires a successful rootless Podman preflight.'));
            } else resolve();
        });
    });
    signal.throwIfAborted();
}

/** Check the reviewed runtime and local image without starting a container or supplying candidate bytes. */
export async function assertNativePodmanReady(typescript: boolean, signal: AbortSignal) {
    await assertMultiPodmanRootless(signal);
    signal.throwIfAborted();
    const image = typescript ? typescriptPodmanImage : podmanImage;
    const {wsl,...host} = windowsPodmanHost();
    const args = ['-d','Ubuntu','--exec','/usr/bin/podman','image','inspect','--format','{{.Id}}',image];
    await new Promise<void>((resolve,reject) => {
        execFile(wsl,args,{...host,signal,timeout:5000,maxBuffer:maxOutput},(error,stdout,stderr) => {
            if (error || stdout.trim().replace(/^sha256:/,'') !== image || stderr.trim() !== '') {
                reject(new Error('The exact reviewed local Podman image could not be verified.'));
            } else resolve();
        });
    });
    signal.throwIfAborted();
}

/** Internal transport only. No permit creation or acceptance decision. The host must authorize each invocation. */
async function executePodmanProtocol(input: string, signal: AbortSignal, beforeRelease?:()=>void, typescript=false,
    protocol?: {argv:(name:string)=>string[];ready:string;timeoutMs:number;maxOutput:number;confirmExitCleanup:boolean}): Promise<{exitCode:number|null;output:string}> {
    signal.throwIfAborted();
    const multi=beforeRelease!==undefined;
    const {wsl,...host}=windowsPodmanHost();
    return new Promise((resolve,reject)=>{
        const name='framer-'+randomUUID();
        const child = spawn(wsl,(protocol?.argv ?? (typescript?typescriptPodmanArguments:multi?multiPodmanArguments:podmanArguments))(name),
            {...host,stdio:['pipe','pipe','pipe']});
        let settled=false, bytes=0, ready=!multi;
        let startup=Buffer.alloc(0);
        const readyBytes=Buffer.from(protocol?.ready ?? (typescript?typescriptReady:multiReady));
        const chunks:Buffer[]=[];
        const cleanup=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);};
        const fail=(error:Error)=>{
            if(settled)return;
            settled=true;cleanup();
            // Cleanup is a fixed, removal-only safety action, even after a permit expires.
            // Do not accept output or report cancellation until the removal command returns.
            child.kill();
            try {
                execFile(wsl,cleanupArguments(name),{...host,timeout:cleanupTimeoutMs,maxBuffer:maxOutput},failure=>{
                    if (failure) return reject(new Error(error.message+' Remote container cleanup could not be confirmed.'));
                    if (multi && !ready) {
                        return reject(new Error(error.message+' Candidate input was withheld. The container timeout bounds a late startup.'));
                    }
                    reject(error);
                });
            } catch {
                reject(new Error(error.message+' Remote container cleanup could not be confirmed.'));
            }
        };
        const abort=()=>fail(new Error('Container invocation cancelled; no result accepted.'));
        const timer=setTimeout(()=>fail(new Error('Container invocation deadline exceeded; no result accepted.')),protocol?.timeoutMs??hostTimeoutMs);
        signal.addEventListener('abort',abort,{once:true});
        child.on('error',fail);
        child.stdin.on('error',fail);
        const collect=(chunk:Buffer,stdout:boolean)=>{
            bytes+=chunk.length;
            if(bytes>(protocol?.maxOutput??maxOutput)) {fail(new Error('Container output limit exceeded.'));return;}
            if (!stdout || settled) return;
            if (ready) { chunks.push(chunk); return; }
            startup=Buffer.concat([startup,chunk]);
            const available=Math.min(readyBytes.length,startup.length);
            if (!startup.subarray(0,available).equals(readyBytes.subarray(0,available)) || startup.length>readyBytes.length) {
                fail(new Error('Container did not return the fixed startup handshake.'));
            } else if (startup.length===readyBytes.length) {
                if (signal.aborted) { abort(); return; }
                try {beforeRelease?.();}
                catch {fail(new Error('Container startup authorization expired; candidate input was withheld.'));return;}
                ready=true;
                child.stdin.end(input);
            }
        };
        child.stdout.on('data',chunk=>collect(chunk,true));
        child.stderr.on('data',chunk=>collect(chunk,false));
        child.on('close',code=>{
            if (settled) return;
            if (multi && (!ready || code!==0)) {
                fail(new Error('Container execution did not return a normal result (exit '+code+').'));
                return;
            }
            const complete=()=>{
                if (settled) return;
                settled=true;cleanup();resolve({exitCode:code,output:Buffer.concat(chunks).toString('utf8')});
            };
            if (!protocol?.confirmExitCleanup) {complete();return;}
            try {
                execFile(wsl,['-d','Ubuntu','--exec','/usr/bin/podman','container','exists',name],
                    {...host,timeout:cleanupTimeoutMs,maxBuffer:maxOutput},(error,stdout,stderr)=>{
                        if (error?.code===1 && stdout.trim()==='' && stderr.trim()==='') complete();
                        else fail(new Error('Exact project container absence could not be confirmed.'));
                    });
            } catch {fail(new Error('Exact project container absence could not be confirmed.'));}
        });
        if (signal.aborted) abort();
        if (ready && !settled) child.stdin.end(input);
    });
}

const execute=executePodmanProtocol;

export function projectPodmanArguments(name:string,limits:{imageDigest:string;memoryMb:number;pidsLimit:number;timeoutMs:number}) {
    if (!/^framer-[a-f0-9-]{36}$/.test(name) || !/^[a-f0-9]{64}$/.test(limits.imageDigest) ||
        !Number.isSafeInteger(limits.memoryMb) || limits.memoryMb<64 || limits.memoryMb>2048 ||
        !Number.isSafeInteger(limits.pidsLimit) || limits.pidsLimit<16 || limits.pidsLimit>256 ||
        !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs<1000 || limits.timeoutMs>30000) {
        throw new Error('Invalid project Podman invocation bounds.');
    }
    return ['-d','Ubuntu','--exec','/usr/bin/podman','run','--name',name,'--rm','--interactive',
        '--pull=never','--network=none','--read-only','--read-only-tmpfs=false',
        '--tmpfs','/workspace:rw,noexec,nosuid,nodev,size=32m,mode=1777',
        '--user=1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges','--cpus=1',
        '--memory='+limits.memoryMb+'m','--pids-limit='+limits.pidsLimit,'--timeout='+Math.ceil(limits.timeoutMs/1000),
        '--http-proxy=false','--image-volume=ignore','--log-driver=none','--unsetenv-all',
        '--pid=private','--ipc=private','--uts=private','--cgroupns=private',
        '--entrypoint=/usr/local/bin/node','sha256:'+limits.imageDigest,'-e',projectPodmanProgram];
}

export function executeProjectPodman(input:string,limits:Parameters<typeof projectPodmanArguments>[1],
    signal:AbortSignal,assertAuthorized:()=>void) {
    if (Buffer.byteLength(input)>3*1024*1024) throw new Error('Project input exceeds the transport envelope.');
    signal.throwIfAborted();
    assertAuthorized();
    return executePodmanProtocol(input,signal,assertAuthorized,false,{
        argv:name=>projectPodmanArguments(name,limits),ready:projectPodmanReady,timeoutMs:limits.timeoutMs,maxOutput:16384,
        confirmExitCleanup:true,
    });
}

type Snapshot = ReturnType<typeof captureSources>;
type Case = {args:unknown[]; expected:unknown};
/** Host-owned oracle; expected values are never sent into the candidate container. */
export function preparePodmanCheck(base: Snapshot, sourcePath: string, specPath: string, expectedSpecSha256: string) {
    const sealed = inspectSources(base,base.sha256).verified;
    const source = sealed.files.find(file=>file.path===sourcePath);
    const spec = sealed.files.find(file=>file.path===specPath);
    if(!source || !sourcePath.endsWith('.cjs') || !spec || !specPath.endsWith('.json') || spec.sha256!==expectedSpecSha256 || spec.bytes>8192) {
        throw new Error('Invalid pinned CommonJS acceptance inputs.');
    }
    const parsed=JSON.parse(Buffer.from(spec.contentBase64,'base64').toString('utf8'));
    if(parsed?.schemaVersion!==1 || !Array.isArray(parsed.cases) || parsed.cases.length<1 || parsed.cases.length>8 ||
        parsed.cases.some((c:Case)=>!c || !Array.isArray(c.args) || !Object.hasOwn(c,'expected') || Object.keys(c).length!==2)) {
        throw new Error('Invalid CommonJS acceptance cases.');
    }
    const cases=parsed.cases as Case[];
    return async (candidate: Snapshot, signal: AbortSignal, assertAuthorized:()=>void,
        admitInvocation?: (signal:AbortSignal)=>{signal:AbortSignal;assertCurrent:()=>void}) => {
        const current=inspectSources(candidate,candidate.sha256).verified;
        const file=current.files.find(entry=>entry.path===sourcePath);
        if(!file || file.bytes>16384 || current.files.length!==sealed.files.length || sealed.files.some(entry=>
            !current.files.some(other=>other.path===entry.path && (entry.path===sourcePath || other.sha256===entry.sha256)))) {
            throw new Error('Candidate changed protected or out-of-profile inputs.');
        }
        const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(file.contentBase64,'base64'));
        for(const [index,c] of cases.entries()) {
            signal.throwIfAborted();assertAuthorized();
            const invocation=admitInvocation?.(signal);
            const invocationSignal=invocation?.signal ?? signal;
            invocationSignal.throwIfAborted();assertAuthorized();invocation?.assertCurrent();
            const result=await execute(JSON.stringify({source:text,args:c.args}),invocationSignal);
            invocationSignal.throwIfAborted();signal.throwIfAborted();assertAuthorized();invocation?.assertCurrent();
            if(result.exitCode!==0) throw new Error('Container execution did not return a normal result.');
            let actual:string;
            try {actual=canonicalJson(JSON.parse(result.output));}
            catch {throw new Error('Container execution did not return valid JSON.');}
            const passed=actual===canonicalJson(c.expected);
            if(!passed)return {revision:current.sha256,passed:false,feedback:`Host acceptance case ${index+1} failed.`};
        }
        return {revision:current.sha256,passed:true,feedback:`Host acceptance: ${cases.length} cases passed.`};
    };
}

type MultiScope = {
    entrypoint:string;editablePaths:readonly string[];expectedAbsentPaths:readonly string[];
    candidateSpec:string;independentSpec:string;
};

function checkMultiFile(file: Snapshot['files'][number], typescript:boolean) {
    const allowed=typescript?isTypescriptSource(file.path):
        multiFilePath.test(file.path) && !file.path.split('/').some(part=>part.toLowerCase()==='node_modules');
    if (!allowed || file.bytes>multiLimits.fileBytes) throw new Error(typescript
        ? 'Expected bounded, captured TypeScript source paths.' : 'Expected bounded, captured CommonJS source paths.');
    const bytes=Buffer.from(file.contentBase64,'base64');
    if (bytes.includes(0)) throw new Error(typescript?'TypeScript source must be text without NUL bytes.':'CommonJS source must be text without NUL bytes.');
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}

/** Fixed source-only runner. Oracle paths and expected values stay on the host. */
export function prepareMultiPodmanCheck(base: Snapshot, scope: MultiScope, specPath: string, expectedSpecSha256: string):
    ReturnType<typeof preparePodmanCheck> {
    return prepareSourcePodmanCheck(base,scope,specPath,expectedSpecSha256,false);
}

export function prepareTypescriptPodmanCheck(base:Snapshot,scope:MultiScope,specPath:string,expectedSpecSha256:string):
    ReturnType<typeof preparePodmanCheck> {
    return prepareSourcePodmanCheck(base,scope,specPath,expectedSpecSha256,true);
}

function prepareSourcePodmanCheck(base:Snapshot,scope:MultiScope,specPath:string,expectedSpecSha256:string,typescript:boolean):
    ReturnType<typeof preparePodmanCheck> {
    const sealed=inspectSources(base,base.sha256).verified;
    const originals=new Map(sealed.files.map(file=>[file.path,file]));
    const {entrypoint,candidateSpec,independentSpec}=scope;
    const protectedPaths=new Set([candidateSpec,independentSpec]);
    const sources=sealed.files.filter(file=>!protectedPaths.has(file.path));
    const firstOracle=originals.get(candidateSpec),secondOracle=originals.get(independentSpec);
    const spec=originals.get(specPath);
    if (protectedPaths.size!==2 || !firstOracle || !secondOracle || firstOracle.sha256===secondOracle.sha256 ||
        ![firstOracle,secondOracle].every(file=>file.path.endsWith('.json') && file.bytes<=8192) ||
        !protectedPaths.has(specPath) || !spec || spec.sha256!==expectedSpecSha256 ||
        !sources.some(file=>file.path===entrypoint)) throw new Error('Invalid pinned multi-file acceptance inputs.');
    const editable=new Set(scope.editablePaths);
    const absent=new Set(scope.expectedAbsentPaths);
    if (editable.size!==scope.editablePaths.length || absent.size!==scope.expectedAbsentPaths.length ||
        (!editable.size && !absent.size) || editable.size+absent.size>multiLimits.changes ||
        [...editable].some(name=>!originals.has(name)||protectedPaths.has(name))) {
        throw new Error('Invalid multi-file edit scope.');
    }
    if (absent.size) validateSourceCreations(sealed,[...absent]);
    if (sources.length+absent.size>multiLimits.files || sources.reduce((size,file)=>size+file.bytes,0)>multiLimits.sourceBytes ||
        [...absent].some(name=>!(typescript?isTypescriptSource(name):multiFilePath.test(name)))) throw new Error('Multi-file source limits exceeded.');
    sources.forEach(file=>checkMultiFile(file,typescript));
    const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(spec.contentBase64,'base64')));
    const architecture=typescript?parseTypescriptArchitecture(parsed?.architecture,new Set([...sources.map(file=>file.path),...absent]),
        specPath===independentSpec):[];
    if (parsed?.schemaVersion!==1 || Object.keys(parsed).length!==(architecture.length?3:2) ||
        !Array.isArray(parsed.cases) || parsed.cases.length<1 ||
        parsed.cases.length>8 || parsed.cases.some((item:Case)=>!item || !Array.isArray(item.args) ||
            !Object.hasOwn(item,'expected') || Object.keys(item).length!==2)) {
        throw new Error('Invalid multi-file acceptance cases.');
    }
    const cases=(parsed.cases as Case[]).map(item=>({args:item.args,expected:canonicalJson(item.expected)}));
    return async (candidate, signal, assertAuthorized, admitInvocation) => {
        const current=inspectSources(candidate,candidate.sha256).verified;
        const paths=new Map(current.files.map(file=>[file.path,file]));
        if (sealed.files.some(file=>!paths.has(file.path) ||
            (!editable.has(file.path) && paths.get(file.path)?.sha256!==file.sha256)) ||
            current.files.some(file=>!originals.has(file.path)&&!absent.has(file.path))) {
            throw new Error('Candidate changed protected or out-of-profile inputs.');
        }
        const sourceFiles=current.files.filter(file=>!protectedPaths.has(file.path));
        const changed=sourceFiles.filter(file=>originals.get(file.path)?.sha256!==file.sha256);
        if (sourceFiles.reduce((size,file)=>size+file.bytes,0)>multiLimits.sourceBytes ||
            changed.reduce((size,file)=>size+file.bytes,0)>multiLimits.changedBytes) {
            throw new Error('Multi-file source limits exceeded.');
        }
        sourceFiles.forEach(file=>checkMultiFile(file,typescript));
        const files=sourceFiles.map(({path,contentBase64})=>({path,contentBase64}));
        signal.throwIfAborted();assertAuthorized();
        const parsedSources=typescript?parseTypescriptSources(files):undefined;
        if(parsedSources && !checkTypescriptGraph(parsedSources)) {
            return {revision:current.sha256,passed:false,feedback:'TypeScript dependency policy rejected an import. Use captured relative modules or ignore.'};
        }
        const failedArchitecture=parsedSources?failedTypescriptArchitectureRule(parsedSources,architecture):undefined;
        for (const [index,item] of cases.entries()) {
            const input=JSON.stringify({files,entrypoint,args:item.args});
            if (Buffer.byteLength(input)>multiLimits.wireBytes) throw new Error('Multi-file invocation input limit exceeded.');
            signal.throwIfAborted();assertAuthorized();
            const invocation=admitInvocation?.(signal);
            const invocationSignal=invocation?.signal ?? signal;
            invocationSignal.throwIfAborted();assertAuthorized();invocation?.assertCurrent();
            const result=await execute(input,invocationSignal,()=>{
                assertAuthorized();
                invocation?.assertCurrent();
            },typescript);
            invocationSignal.throwIfAborted();signal.throwIfAborted();assertAuthorized();invocation?.assertCurrent();
            if (result.exitCode!==0) throw new Error('Container execution did not return a normal result.');
            let output: {kind?:unknown;value?:unknown;diagnostics?:unknown};
            try {output=JSON.parse(result.output);}
            catch {throw new Error('Container execution did not return valid JSON.');}
            if (!output || typeof output!=='object' || Array.isArray(output)) throw new Error('Invalid multi-file result envelope.');
            if (Object.keys(output).length===1 && output.kind==='overflow') throw new Error('Container output limit exceeded.');
            if (typescript && Object.keys(output).length===2 && output.kind==='compilation') {
                return {revision:current.sha256,passed:false,feedback:compilationFeedback(output.diagnostics,paths)};
            }
            if (Object.keys(output).length===1 && output.kind==='syntax') {
                return {revision:current.sha256,passed:false,feedback:'Pinned Node syntax validation failed.'};
            }
            if (Object.keys(output).length===1 && output.kind==='execution') {
                return {revision:current.sha256,passed:false,feedback:typescript
                    ? 'The compiled TypeScript entry point did not complete normally.' : 'The captured CommonJS entry point did not complete normally.'};
            }
            if (output.kind!=='functional' || !Object.hasOwn(output,'value') || Object.keys(output).length!==2) {
                throw new Error('Invalid multi-file result envelope.');
            }
            const actual=canonicalJson(output.value);
            if (failedArchitecture!==undefined) return {revision:current.sha256,passed:false,
                feedback:'Protected architecture rule '+failedArchitecture+' rejected the exported delegation.'};
            if (actual!==item.expected) {
                return {revision:current.sha256,passed:false,feedback:'Host acceptance case '+(index+1)+' failed.'};
            }
        }
        return {revision:current.sha256,passed:true,feedback:'Host acceptance: '+cases.length+' cases passed.'};
    };
}

function compilationFeedback(value:unknown,paths:ReadonlyMap<string,unknown>) {
    if(!Array.isArray(value) || value.length>4) throw new Error('Invalid pinned compiler diagnostic envelope.');
    const diagnostics=value.map(item=>{
        if(!item || typeof item!=='object' || Array.isArray(item) || !Number.isInteger(item.code) ||
            item.code<1 || item.code>99999 || typeof item.message!=='string' || item.message.length>240 ||
            /[\x00-\x1f\x7f]/.test(item.message)) throw new Error('Invalid pinned compiler diagnostic.');
        const hasPath=Object.hasOwn(item,'path');
        if(Object.keys(item).length!==(hasPath?5:2) || hasPath &&
            (!isTypescriptSource(item.path) || !paths.has(item.path) ||
                !Number.isSafeInteger(item.line)||item.line<1||!Number.isSafeInteger(item.column)||item.column<1)) {
            throw new Error('Invalid pinned compiler diagnostic location.');
        }
        const location=hasPath?item.path+':'+item.line+':'+item.column+' ':'';
        return location+'TS'+item.code+' '+item.message;
    });
    return ('Pinned TypeScript compilation failed. '+diagnostics.join(' | ')).slice(0,1000);
}
