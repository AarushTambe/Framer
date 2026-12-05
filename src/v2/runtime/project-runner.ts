import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './packet-seal';
import { verifyRealProjectProfile } from './project-profile';
import { inspectSources, type captureSources } from './source-manifest';
import type { RunBudgetStore } from './run-budget';
import { readProjectOracle } from './project-podman';

type Manifest = ReturnType<typeof captureSources>;
type Phase = 'compile' | 'candidate-test' | 'independent-test';
const digest = /^[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** The host supplies a separately qualified transport. A project or model cannot supply it. */
export interface SandboxRequest {
    imageDigest: string; dependencyLayerDigest: string; files: Manifest['files'];
    argv: readonly string[]; cwd: '/workspace'; env: readonly string[]; network: 'none';
    readOnlyRoot: true; writableDependencies: false; hostMounts: readonly []; maxDiagnosticBytes: number;
    timeoutMs: number; memoryMb: number; pidsLimit: number; signal: AbortSignal;
}
export interface ProjectSandbox {
    inspect(image: string, signal: AbortSignal): Promise<{
        rootless: boolean; imageDigest: string; lockfileSha256: string; dependencyLayers: readonly string[];
    }>;
    execute(input: SandboxRequest & {phase:'compile'|'candidate-test'}):
        Promise<{exitCode:number;diagnostics:string;cleanupConfirmed:boolean;compiledPaths?:readonly string[]}>;
    /** The oracle stays on the trusted side. Candidate code can return observations, never the verdict. */
    verifyIndependent(input: Omit<SandboxRequest,'argv'> & {oracleInputs:Manifest['files']}):
        Promise<{passed:boolean;cleanupConfirmed:boolean}>;
}

interface VerificationBody {
    schemaVersion: 1;
    runId: string;
    baseRevision: string;
    candidateRevision: string;
    profileSha256: string;
    protectedInputsSha256: string;
    changedPaths: readonly string[];
    checks: readonly ['compile', 'candidate-test', 'independent-test'];
}

function sign(body: VerificationBody, key: string) {
    if (!digest.test(key)) throw new Error('A host verification signing key is required.');
    return createHmac('sha256', Buffer.from(key, 'hex')).update('framer:project-verification:v1\n')
        .update(canonicalJson(body)).digest();
}

export function projectProtectedInputHash(base:Manifest,protectedPaths:readonly string[],independentPaths:readonly string[]) {
    const independent=new Set(independentPaths), before=new Map(base.files.map(file=>[file.path,file.sha256]));
    if (!independent.size || independent.size!==independentPaths.length || independent.size>=protectedPaths.length ||
        [...independent].some(file=>!protectedPaths.includes(file)) || protectedPaths.some(file=>!before.has(file))) {
        throw new Error('Select distinct reviewed candidate and independent tests.');
    }
    return sha(canonicalJson(protectedPaths.map(path=>[path,before.get(path),independent.has(path)])));
}

export function verifyProjectAcceptance(body: VerificationBody, signature: string, key: string) {
    if (!body || Object.keys(body).length !== 8 || body.schemaVersion !== 1 || !id.test(body.runId) ||
        ![body.baseRevision, body.candidateRevision, body.profileSha256, body.protectedInputsSha256].every(value=>digest.test(value)) ||
        body.baseRevision===body.candidateRevision || !Array.isArray(body.changedPaths) || !body.changedPaths.length ||
        body.changedPaths.length>64 || body.changedPaths.some((file,i)=>typeof file!=='string' || !file.length ||
            file.length>512 || (i>0 && file<=body.changedPaths[i-1])) ||
        canonicalJson(body.checks)!==canonicalJson(['compile','candidate-test','independent-test']) ||
        !digest.test(signature) || !timingSafeEqual(Buffer.from(signature,'hex'),sign(body,key))) {
        throw new Error('Invalid project acceptance receipt.');
    }
    return sha(canonicalJson({body,signature}));
}

export function prepareProjectCandidateVerification(options: {
    base: Manifest; candidate: unknown; profile: unknown; candidateRevision: string; signatureKey: string;
    checkId?:string;
    independentTestPaths: readonly string[]; sandbox: ProjectSandbox; signal: AbortSignal;
    authority: { runId: string; owner: string; fence: number; budget: Pick<RunBudgetStore,'reserve'>;
        assertAuthorized(binding: {baseRevision:string;candidateRevision:string;profileSha256:string;protectedInputsSha256:string}): void };
}) {
    const {authority, sandbox} = options;
    if (!id.test(authority.runId) || !digest.test(options.signatureKey) ||
        (options.checkId!==undefined && !/^[a-z0-9]{1,5}$/.test(options.checkId))) throw new Error('Invalid project run identity.');
    const base=inspectSources(options.base,options.base.sha256).verified;
    const profile=verifyRealProjectProfile(base,options.profile);
    const candidate=inspectSources(options.candidate,options.candidateRevision).verified;
    const before=new Map(base.files.map(file=>[file.path,file.sha256]));
    const after=new Map(candidate.files.map(file=>[file.path,file.sha256]));
    const changedPaths=candidate.files.filter(file=>file.sha256!==before.get(file.path)).map(file=>file.path);
    const changedSet=new Set(changedPaths);
    const editable=new Set(profile.editablePaths), absent=new Set(profile.expectedAbsentPaths);
    if (base.sha256===candidate.sha256 || base.files.some(file=>!after.has(file.path) ||
        (after.get(file.path)!==file.sha256 && !editable.has(file.path))) ||
        candidate.files.some(file=>!before.has(file.path) && !absent.has(file.path))) {
        throw new Error('Candidate changes exceed the reviewed project scope.');
    }
    if (candidate.files.some(file=>changedSet.has(file.path) &&
        (!/\.(?:ts|tsx|mts|cts)$/i.test(file.path) || /\.d\.(?:ts|mts|cts)$/i.test(file.path) || /@ts-(?:nocheck|ignore|expect-error)/i.test(
            Buffer.from(file.contentBase64,'base64').toString('utf8'))))) {
        throw new Error('Exact project acceptance requires changed TypeScript sources without diagnostic suppression.');
    }
    const protectedPaths=new Set(profile.protectedTestPaths);
    const independent=new Set(options.independentTestPaths);
    const protectedInputsSha256=projectProtectedInputHash(base,profile.protectedTestPaths,options.independentTestPaths);
    const binding=Object.freeze({baseRevision:base.sha256,candidateRevision:candidate.sha256,
        profileSha256:profile.profileSha256,protectedInputsSha256});
    const allowed=()=>{ options.signal.throwIfAborted(); authority.assertAuthorized(binding); };
    const reserve=(stage: Phase|'image', timeoutMs: number, invocationSignal?:AbortSignal,toolCalls=1) => {
        allowed();
        invocationSignal?.throwIfAborted();
        const requestId='project-'+stage+'-'+(options.checkId?options.checkId+'-':'')+candidate.sha256;
        const receipt=authority.budget.reserve(authority.runId,authority.owner,authority.fence,requestId,{
            wallMs:timeoutMs,toolCalls,modelCalls:0,modelTokens:0,retries:0,outputBytes:profile.maxDiagnosticBytes,
        });
        if (receipt.status!=='reserved') throw new Error('Project verification budget denied.');
        const remaining=Math.min(timeoutMs,receipt.deadline-Date.now());
        if (remaining<1) throw new Error('Project verification reservation expired.');
        return AbortSignal.any([options.signal,AbortSignal.timeout(remaining),...(invocationSignal?[invocationSignal]:[])]);
    };
    const phases=['compile','candidate-test','independent-test'] as const;
    async function check(phase:Phase,invocationSignal?:AbortSignal) {
        const selected=phase==='compile'?[]:profile.protectedTestPaths.filter(file=>independent.has(file)===(phase==='independent-test'));
        const selectedPaths=new Set(selected);
        const hostChecked=phase==='independent-test'||phase==='candidate-test'&&selected.every(file=>file.endsWith('.oracle.json'));
        const files=candidate.files.filter(file=>!protectedPaths.has(file.path) ||
            (phase==='candidate-test' && !hostChecked && selectedPaths.has(file.path)));
        const oracleInputs=hostChecked?base.files.filter(file=>selectedPaths.has(file.path)):[];
        const toolCalls=hostChecked?readProjectOracle(oracleInputs,new Set(files.map(file=>file.path))).length:1;
        const signal=reserve(phase,profile.timeoutMs,invocationSignal,toolCalls);
        const request:Omit<SandboxRequest,'argv'>={imageDigest:profile.imageDigest,dependencyLayerDigest:profile.dependencyLayerDigest,
            files:structuredClone(files),cwd:profile.cwd,env:[...profile.envAllowlist],network:'none',
            readOnlyRoot:true,writableDependencies:false,hostMounts:[],
            maxDiagnosticBytes:profile.maxDiagnosticBytes,timeoutMs:profile.timeoutMs,memoryMb:profile.memoryMb,
            pidsLimit:profile.pidsLimit,signal};
        if (hostChecked) {
            const verdict=await sandbox.verifyIndependent({...request,oracleInputs:structuredClone(oracleInputs)});
            if (verdict.cleanupConfirmed!==true) throw new Error('Project sandbox cleanup could not be confirmed.');
            signal.throwIfAborted();allowed();
            if (verdict.passed!==true) return {status:'failed' as const,phase,diagnostics:phase==='independent-test'?
                'Independent project checks failed.':'Protected candidate checks failed.'};
            return {status:'passed' as const};
        }
        const argv=phase==='compile'?[...profile.compileArgv]:[...profile.testArgv.slice(0,3),...selected.map(file=>`/workspace/${file}`)];
        const result=await sandbox.execute({...request,phase,argv});
        if (result.cleanupConfirmed!==true) throw new Error('Project sandbox cleanup could not be confirmed.');
        signal.throwIfAborted(); allowed();
        if (!Number.isInteger(result.exitCode) || typeof result.diagnostics!=='string' ||
            Buffer.byteLength(result.diagnostics)>profile.maxDiagnosticBytes) throw new Error('Invalid project sandbox response.');
        if (result.exitCode!==0) return {status:'failed' as const,phase,diagnostics:result.diagnostics};
        if (phase==='candidate-test') return {status:'failed' as const,phase,
            diagnostics:'Candidate process exited successfully. Exact acceptance requires a protected host oracle for the candidate phase.'};
        if (phase==='compile' && (!Array.isArray(result.compiledPaths) ||
            changedPaths.some(file=>!result.compiledPaths!.includes(file)))) {
            throw new Error('Compilation did not cover the exact changed TypeScript sources.');
        }
        return {status:'passed' as const};
    }
    let state:'new'|'checking'|'passed'|'closed'='new';
    return {
        async checkCandidate(invocationSignal?:AbortSignal) {
            if (state!=='new') throw new Error('The candidate check cannot be repeated in this reservation.');
            state='checking';
            const preflight=reserve('image',Math.min(profile.timeoutMs,5000),invocationSignal);
            const image=await sandbox.inspect(profile.imageDigest,preflight);
            preflight.throwIfAborted(); allowed();
            if (image.rootless!==true || image.imageDigest!==profile.imageDigest ||
                image.lockfileSha256!==profile.lockfileSha256 || !image.dependencyLayers.includes(profile.dependencyLayerDigest)) {
                throw new Error('The qualified immutable project image and dependencies are unavailable.');
            }
            for (const phase of ['compile','candidate-test'] as const) {
                const result=await check(phase,invocationSignal);
                if (result.status!=='passed') {state='closed';return result;}
            }
            state='passed';
            return {status:'passed' as const};
        },
        async verifyIndependent(invocationSignal?:AbortSignal) {
            if (state!=='passed') throw new Error('Independent checks require an exact passing candidate.');
            state='closed';
            const result=await check('independent-test',invocationSignal);
            if (result.status!=='passed') return result;
            const body:VerificationBody={schemaVersion:1,runId:authority.runId,...binding,changedPaths,checks:phases};
            allowed();
            return {status:'verified' as const,body,signature:sign(body,options.signatureKey).toString('hex')};
        },
    };
}

export async function verifyRealProjectCandidate(options:Parameters<typeof prepareProjectCandidateVerification>[0]) {
    const verification=prepareProjectCandidateVerification(options);
    const candidate=await verification.checkCandidate();
    return candidate.status==='passed'?verification.verifyIndependent():candidate;
}
