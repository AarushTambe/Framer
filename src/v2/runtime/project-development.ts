import {createHash} from 'node:crypto';
import type {OllamaProvider} from '../inference/ollama';
import {runCodingLoop,type CodingLoopTrace} from './coding-loop';
import {createCodingWorkspace} from './coding-workspace';
import {canonicalJson,verifyPacket} from './packet-seal';
import {assertNativeProjectCurrent,reviewedNativeProject} from './native-project';
import {verifyRealProjectProfile} from './project-profile';
import {prepareProjectCandidateVerification,projectProtectedInputHash,type ProjectSandbox} from './project-runner';
import {inspectSources,type captureSources} from './source-manifest';
import {createProjectPodmanSandbox} from './project-podman';
import {runNextWorkflowTask} from './workflow-orchestrator';
import {renderPromotionReview} from './worktree-promotion';
import type {WorkflowStore} from './workflow-store';

type Manifest=ReturnType<typeof captureSources>;
type Claim=NonNullable<ReturnType<WorkflowStore['claim']>>;
interface ProjectFailureDiagnostics {
    failingStage: string;
    terminalReason: string;
    steps?: number;
    changedPaths: string[];
    candidateRevision?: string;
    inferenceMs: number;
    lastActions: Array<{step:number;operation:string;outcome:string;reason?:string;path?:string;revision?:string;elapsedMs?:number}>;
}

interface TaskExecution {
    packetSha256:string;
    model:string;
    modelDigest:string;
    profileSha256:string;
    independentTestPaths:readonly string[];
}

export function projectTaskExecutionSha256(execution:TaskExecution) {
    return createHash('sha256').update('framer:project-task-execution:v1\n').update(canonicalJson(execution)).digest('hex');
}

/** The host supplies the task-specific sealed packet and qualified adapter after obtaining the signed claim. */
export async function runProjectDevelopment(options:{
    store:WorkflowStore;claim:Claim;signal:AbortSignal;initialSource?:Manifest;
    packet:unknown;profile:unknown;execution:TaskExecution;signatureKey:string;
    provider:Pick<OllamaProvider,'generate'>;sandbox?:ProjectSandbox;
    assertEnvironmentQualified:Parameters<typeof createProjectPodmanSandbox>[2]['assertEnvironmentQualified'];
    onUnverified?: (evidence:{diagnostics:ProjectFailureDiagnostics;review?:Buffer})=>void;
}) {
    const {store,claim}=options;
    const execution=Object.freeze({...options.execution,independentTestPaths:Object.freeze([...options.execution.independentTestPaths])});
    const executionSha256=projectTaskExecutionSha256(execution);
    if (claim.executionSha256!==executionSha256 ||
        !/^[a-f0-9]{64}$/.test(execution.modelDigest) || !/^[a-z\d_./:-]{1,150}$/i.test(execution.model)) {
        throw new Error('Workflow approval does not bind this exact project task and local model.');
    }
    const verifiedPredecessor=store.readVerifiedSource(claim.workflow,claim.inputRevision);
    const selected=verifiedPredecessor ?? options.initialSource;
    const base=inspectSources(selected,claim.inputRevision).verified;
    if (verifiedPredecessor && execution.packetSha256!==claim.packetSha256) {
        throw new Error('Dependent workflow task must bind the exact workflow packet.');
    }
    const packetSourceRevision=verifiedPredecessor
        ? (options.packet as {sourceRevision?:string})?.sourceRevision ?? base.sha256
        : base.sha256;
    verifyPacket(options.packet,packetSourceRevision,execution.packetSha256);
    const profile=verifyRealProjectProfile(base,options.profile);
    const protectedInputsSha256=projectProtectedInputHash(base,profile.protectedTestPaths,execution.independentTestPaths);
    if (execution.profileSha256!==profile.profileSha256 || claim.approvedProfileSha256!==profile.profileSha256 ||
        claim.approvedProtectedInputsSha256!==protectedInputsSha256 ||
        canonicalJson(claim.writePaths)!==canonicalJson([...profile.editablePaths,...profile.expectedAbsentPaths].sort())) {
        throw new Error('Workflow task scope differs from the exact project profile.');
    }
    const workspace=createCodingWorkspace({base,baseSha256:base.sha256,packet:options.packet,packetSha256:execution.packetSha256,
        approvedPaths:profile.editablePaths,hiddenPaths:profile.protectedTestPaths,
        ...(verifiedPredecessor?{packetSourceRevision}:{}),
        ...(profile.expectedAbsentPaths.length?{approvedNewPaths:profile.expectedAbsentPaths}:{})});
    const {implementationPacket}=(options.packet as {implementationPacket:{persistentProjectState:Record<string,unknown>;framerAnalysis:{
        primaryModificationSurface?:{items?:{filePath?:string}[]};
    }}});
    const projectState=implementationPacket.persistentProjectState??{};
    const project=reviewedNativeProject(projectState);
    if (!project && ['chatLedger','chatLedgerCheckpoint','chatLedgerTaskContext'].some(key=>Object.hasOwn(projectState,key))) {
        throw new Error('Linked project execution requires a complete reviewed ChatLedger binding.');
    }
    const surface=implementationPacket.framerAnalysis.primaryModificationSurface?.items;
    const preferredPaths=Array.isArray(surface)?surface.map(item=>item?.filePath)
        .filter((file):file is string=>typeof file==='string' && claim.writePaths.includes(file)).slice(0,8):[];
    const {id:runId,owner,fence}=claim;
    const binding={workflow:claim.workflow,task:claim.task,inputRevision:base.sha256,executionSha256,
        profileSha256:profile.profileSha256,protectedInputsSha256,writePaths:[...claim.writePaths]};
    const guard=()=>{options.signal.throwIfAborted();store.assertActiveAttempt(runId,owner,fence,binding);};
    guard();
    if (project) await assertNativeProjectCurrent(project,true);
    guard();
    const sandbox=options.sandbox ?? createProjectPodmanSandbox(base,profile,{
        assertAuthorized:guard,assertEnvironmentQualified:options.assertEnvironmentQualified,
    });
    const budgetFor=(phase:'candidate'|'verification')=>({
        reserve:(id:string,agent:string,epoch:number,requestId:string,maximum:Parameters<WorkflowStore['reserve']>[5])=>{
            if (id!==runId || agent!==owner || epoch!==fence) throw new Error('Workflow budget scope differs.');
            return store.reserve(runId,owner,fence,phase,requestId,maximum);
        },
    });
    let pending:{revision:string;check:ReturnType<typeof prepareProjectCandidateVerification>}|undefined;
    let receipt:Extract<Awaited<ReturnType<ReturnType<typeof prepareProjectCandidateVerification>['verifyIndependent']>>,
        {status:'verified'}>|undefined;
    let trace:CodingLoopTrace|undefined;
    let checks=0;
    let inferenceMs=0;
    const failureEvidence=(status:string)=>{
        const changedPaths=workspace.changes().map(change=>change.path);
        const candidate=changedPaths.length ? workspace.snapshot() : undefined;
        const entries=trace?.entries ?? [];
        const diagnostics:ProjectFailureDiagnostics={
            failingStage:trace?.terminal.operation ?? 'coding-loop',
            terminalReason:trace?.terminal.reason ?? status,
            steps:trace?.terminal.step,
            changedPaths,
            ...(candidate && {candidateRevision:candidate.sha256}),
            inferenceMs,
            lastActions:entries.slice(-8).map(({step,operation,outcome,reason,path,revision})=>
                ({step,operation,outcome,reason,path,revision})),
        };
        options.onUnverified?.({diagnostics,...(candidate && {review:renderPromotionReview(base,candidate)})});
        return diagnostics;
    };
    const loop=await runCodingLoop({
        workspace,model:{id:execution.model,provider:{generate:async input=>{
            guard();
            const started=performance.now();
            const reply=await options.provider.generate({...input,expectedModelDigest:execution.modelDigest})
                .finally(()=>{ inferenceMs+=Math.round(performance.now()-started); });
            guard();
            if (reply.capability.digest!==execution.modelDigest) throw new Error('Reviewed model digest changed.');
            return reply;
        }}},
        authority:{runId,owner,fence,budget:{
            reserve:(id,agent,epoch,requestId,maximum)=>{
                const verification=requestId.endsWith('-verify');
                const phase=verification?'verification':'candidate';
                const wallMs=requestId.endsWith('-model')?120000:verification||requestId.endsWith('-test')?
                    5000+profile.timeoutMs*3:1000;
                const available=store.availableWallMs(id,phase);
                const boundedAvailable=available>100?available-100:1;
                return budgetFor(phase).reserve(id,agent,epoch,requestId,
                    {...maximum,wallMs:Math.max(1,Math.min(maximum.wallMs,wallMs,boundedAvailable))});
            },
        },assertAuthorized:guard},
        protectedTest:async(candidate,signal)=>{
            pending=undefined;
            const check=prepareProjectCandidateVerification({base,candidate,profile,candidateRevision:candidate.sha256,
                checkId:(++checks).toString(36),signatureKey:options.signatureKey,
                independentTestPaths:execution.independentTestPaths,sandbox,
                signal:options.signal,
                authority:{runId,owner,fence,budget:{reserve:(id,agent,epoch,requestId,maximum)=>
                    budgetFor(requestId.startsWith('project-independent-test-')?'verification':'candidate')
                        .reserve(id,agent,epoch,requestId,maximum)},assertAuthorized:guard}});
            const tested=await check.checkCandidate(signal);
            store.recordProjectCheck(runId,owner,fence,{revision:candidate.sha256,
                phase:tested.status==='passed'?'candidate':tested.phase,passed:tested.status==='passed',
                ...(tested.status==='failed' && {diagnostics:tested.diagnostics})});
            if (tested.status==='passed') pending={revision:candidate.sha256,check};
            return {revision:candidate.sha256,passed:tested.status==='passed',
                feedback:tested.status==='passed'?'Compilation and candidate tests passed.':tested.diagnostics};
        },
        independentVerify:async(candidate,signal)=>{
            signal.throwIfAborted();
            if (pending?.revision!==candidate.sha256) throw new Error('No exact passing project candidate.');
            const next=await pending.check.verifyIndependent(signal);
            signal.throwIfAborted();
            store.recordProjectCheck(runId,owner,fence,{revision:candidate.sha256,phase:'independent-test',passed:next.status==='verified'});
            pending=undefined;
            receipt=next.status==='verified'?next:undefined;
            return {revision:candidate.sha256,passed:next.status==='verified',
                feedback:next.status==='verified'?'Independent acceptance passed.':next.diagnostics};
        },
        onTrace:value=>{trace=value;},capacity:'expanded',multiFileProgress:true,preferredPaths,
        allowCreation:profile.expectedAbsentPaths.length>0,
        checkAfterEdit:claim.writePaths.length===1,
        maxSteps:16,timeoutMs:Math.min(180000,claim.expiresAt-Date.now()),signal:options.signal,
    }).catch(error=>{
        failureEvidence('operation-failed');
        throw error;
    });
    guard();
    if (loop.status!=='verified-candidate' || !receipt) {
        return {outcome:{kind:'failed' as const},confirmCleanup:()=>true,trace,diagnostics:failureEvidence(loop.status)};
    }
    const source=workspace.snapshot();
    if (source.sha256!==loop.revision || receipt.body.candidateRevision!==source.sha256) {
        throw new Error('Exact verified project candidate changed before handoff.');
    }
    const accepted={body:receipt.body,signature:receipt.signature};
    const review=renderPromotionReview(base,source);
    if (project) await assertNativeProjectCurrent(project,true);
    guard();
    store.saveVerifiedCheckpoint(runId,owner,fence,accepted,source,options.signatureKey);
    return {outcome:{kind:'verified' as const,receipt:accepted},
        source,review,confirmCleanup:()=>true,trace};
}

export function runNextProjectDevelopment(
    options:Omit<Parameters<typeof runNextWorkflowTask>[0],'worker'> & {
        resolveExecution:(claim:Claim)=>Omit<Parameters<typeof runProjectDevelopment>[0],'store'|'claim'|'signal'|'signatureKey'>;
    },
) {
    return runNextWorkflowTask({...options,worker:({claim,signal})=>runProjectDevelopment({
        ...options.resolveExecution(claim),store:options.store,claim,signal,signatureKey:options.acceptanceKey,
    })});
}
