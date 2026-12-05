import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {canonicalJson} from './packet-seal';
import {assertMultiPodmanRootless,executeProjectPodman,projectPodmanArguments,windowsPodmanHost} from './podman-execution';
import {verifyRealProjectProfile} from './project-profile';
import type {ProjectSandbox,SandboxRequest} from './project-runner';
import {createSourceManifest,inspectSources,type captureSources} from './source-manifest';

const sha=/^[a-f0-9]{64}$/;
const testFile=/\.[cm]?[jt]s$/;
const relative=/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
type Manifest=ReturnType<typeof captureSources>;

export function parseProjectImageInspection(output:string) {
    const lines=output.trim().split(/\r?\n/);
    if (lines.length!==3) throw new Error('Invalid project image inspection.');
    const imageDigest=lines[0].replace(/^sha256:/,'');
    const lockfileSha256=lines[1];
    let layers:unknown;
    try {layers=JSON.parse(lines[2]);}
    catch {throw new Error('Invalid project image layer metadata.');}
    if (!sha.test(imageDigest) || !sha.test(lockfileSha256) || !Array.isArray(layers) || !layers.length || layers.length>128 ||
        layers.some(layer=>typeof layer!=='string' || !/^sha256:[a-f0-9]{64}$/.test(layer))) {
        throw new Error('Project image lacks pinned dependency metadata.');
    }
    return {rootless:true,imageDigest,lockfileSha256,dependencyLayers:layers.map(layer=>layer.slice(7) as string)};
}

interface OracleCase {entry:string;name:string;args:unknown[];expected:unknown}
export function readProjectOracle(inputs:Manifest['files'],files:ReadonlySet<string>):OracleCase[] {
    const tests:OracleCase[]=[];
    for (const input of inputs) {
        if (!input.path.endsWith('.oracle.json') || input.bytes>4096) throw new Error('Select bounded declarative host oracles.');
        let data:unknown;
        try {data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(input.contentBase64,'base64')));}
        catch {throw new Error('Invalid project oracle.');}
        const record=data as {schemaVersion?:number;cases?:unknown[]}|null;
        if (!record || Object.keys(record).length!==2 || record.schemaVersion!==1 || !Array.isArray(record.cases) ||
            record.cases.length<1 || record.cases.length+tests.length>8) throw new Error('Select one to eight host oracle cases.');
        for (const item of record.cases) {
            const row=item as OracleCase|null;
            if (!row || typeof row!=='object' || Object.keys(row).length!==4 ||
                typeof row.entry!=='string' || !relative.test(row.entry) || !row.entry.endsWith('.ts') || !files.has(row.entry) ||
                typeof row.name!=='string' || !/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(row.name) ||
                !Array.isArray(row.args) || row.args.length>8 || !Object.hasOwn(row,'expected')) {
                throw new Error('Invalid project oracle case.');
            }
            tests.push(row);
        }
    }
    if (!tests.length) throw new Error('Missing independent project oracle.');
    return tests;
}

/** Internal host adapter. The caller must supply verifiable environment evidence and a current run fence. */
export function createProjectPodmanSandbox(base:Manifest,expectedProfile:unknown,guard:{
    assertEnvironmentQualified(profileSha256:string,imageDigest:string,transportSha256:string):void;assertAuthorized():void;
}):ProjectSandbox {
    const profile=verifyRealProjectProfile(base,expectedProfile);
    const reviewed=new Map(base.files.map(file=>[file.path,file.sha256]));
    const editable=new Set(profile.editablePaths), absent=new Set(profile.expectedAbsentPaths);
    const transportSha256=createHash('sha256').update(canonicalJson({
        argv:projectPodmanArguments('framer-00000000-0000-0000-0000-000000000000',profile),
        protocol:'project-check-v1',dependencyLayerDigest:profile.dependencyLayerDigest,lockfileSha256:profile.lockfileSha256,
    })).digest('hex');
    const authorized=()=>{
        guard.assertEnvironmentQualified(profile.profileSha256,profile.imageDigest,transportSha256);
        guard.assertAuthorized();
    };
    function assertRequest(request:Omit<SandboxRequest,'argv'>) {
        if (request.imageDigest!==profile.imageDigest || request.dependencyLayerDigest!==profile.dependencyLayerDigest ||
            request.cwd!=='/workspace' || request.network!=='none' || request.readOnlyRoot!==true ||
            request.writableDependencies!==false || request.hostMounts.length!==0 ||
            request.memoryMb!==profile.memoryMb || request.pidsLimit!==profile.pidsLimit || request.timeoutMs!==profile.timeoutMs ||
            request.maxDiagnosticBytes!==profile.maxDiagnosticBytes || canonicalJson(request.env)!==canonicalJson(profile.envAllowlist)) {
            throw new Error('Project sandbox request differs from its qualified profile.');
        }
    }
    async function invoke(request:Omit<SandboxRequest,'argv'>,data:Record<string,unknown>) {
        assertRequest(request);
        const files=inspectSources(createSourceManifest([...request.files])).verified.files;
        if (files.some(file=>!relative.test(file.path) ||
            (!absent.has(file.path) && (!reviewed.has(file.path) ||
                (!editable.has(file.path) && file.sha256!==reviewed.get(file.path)))))) {
            throw new Error('Project invocation includes unreviewed files.');
        }
        const result=await executeProjectPodman(JSON.stringify({files,env:request.env,timeoutMs:request.timeoutMs,
            tsconfig:profile.tsconfigPath,...data}),profile,request.signal,authorized);
        let value:Record<string,unknown>;
        try {value=JSON.parse(result.output);}
        catch {throw new Error('Invalid project check response.');}
        if (!value || typeof value.ok!=='boolean') throw new Error('Invalid project check response.');
        return value;
    }
    return {
        async inspect(image,signal) {
            if (image!==profile.imageDigest) throw new Error('Project image differs from its qualified profile.');
            authorized();
            await assertMultiPodmanRootless(signal);
            const {wsl,...host}=windowsPodmanHost();
            const format='{{.Id}}\n{{index .Config.Labels "io.framer.lockfile-sha256"}}\n{{json .RootFS.Layers}}';
            const args=['-d','Ubuntu','--exec','/usr/bin/podman','image','inspect','--format',format,'sha256:'+image];
            const output=await new Promise<string>((resolve,reject)=>{
                execFile(wsl,args,{...host,signal,timeout:5000,maxBuffer:16384},(error,stdout,stderr)=>{
                    if (error || stderr.trim()) reject(new Error('Pinned project image inspection failed.'));
                    else resolve(stdout);
                });
            });
            authorized();
            return parseProjectImageInspection(output);
        },
        async execute(request) {
            const tests=request.phase==='candidate-test'?request.argv.slice(3):[];
            const expected=request.phase==='compile'?profile.compileArgv:[...profile.testArgv.slice(0,3),...tests];
            const captured=new Set(request.files.map(file=>file.path));
            if (canonicalJson(request.argv)!==canonicalJson(expected) ||
                (request.phase==='candidate-test' && (!tests.length || new Set(tests).size!==tests.length || tests.some(file=>{
                    const name=file.slice('/workspace/'.length);
                    return !file.startsWith('/workspace/') || !testFile.test(name) ||
                        !profile.protectedTestPaths.includes(name) || !captured.has(name);
                })))) throw new Error('Unapproved project command or test selection.');
            const value=await invoke(request,{phase:request.phase,tests});
            const raw=typeof value.diagnostics==='string'?value.diagnostics:'';
            const diagnostics=Buffer.from(raw).subarray(0,request.maxDiagnosticBytes).toString('utf8');
            return {exitCode:value.ok===true?0:1,diagnostics,cleanupConfirmed:true,
                ...(request.phase==='compile' && Array.isArray(value.compiledPaths) &&
                    value.compiledPaths.every(file=>typeof file==='string' && captured.has(file))?{compiledPaths:value.compiledPaths}:{})};
        },
        async verifyIndependent(request) {
            const captured=new Set(request.files.map(file=>file.path));
            const protectedPaths=new Set(profile.protectedTestPaths);
            if (request.files.some(file=>protectedPaths.has(file.path)) || request.oracleInputs.some(file=>
                !protectedPaths.has(file.path) || reviewed.get(file.path)!==file.sha256 ||
                createHash('sha256').update(Buffer.from(file.contentBase64,'base64')).digest('hex')!==file.sha256)) {
                throw new Error('Independent oracle does not match the reviewed protected inputs.');
            }
            for (const oracle of readProjectOracle(request.oracleInputs,captured)) {
                const {entry,name,args,expected}=oracle;
                const value=await invoke(request,{phase:'observe',entry,name,args});
                if (value.ok!==true || !Object.hasOwn(value,'observation') ||
                    canonicalJson(value.observation)!==canonicalJson(expected)) return {passed:false,cleanupConfirmed:true};
            }
            return {passed:true,cleanupConfirmed:true};
        },
    };
}
