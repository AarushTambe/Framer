import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { OllamaProvider } from '../inference/ollama';
import { canonicalJson, freezePacket, verifyPacket } from './packet-seal';
import { inspectSources, createSourceManifest, type captureSources } from './source-manifest';
import { prepareNativeDevelopment } from './native-development';
import { reviewPlan } from './plan-approval';
import { ExecutionAuthorizationStore, type ExecutionScope } from './execution-authorization';
import { RunLeaseStore } from './run-lease';
import { FixtureRunEvents } from './run-events';
import { RunBudgetStore } from './run-budget';
import { createCodingWorkspace } from './coding-workspace';
import { runCodingLoop, type CodingLoopTrace } from './coding-loop';
import { preparePodmanCheck, podmanProfileSha256, prepareMultiPodmanCheck, multiPodmanProfileSha256, assertMultiPodmanRootless } from './podman-execution';
import { verifyMultiQualification } from './native-multifile-qualification';
import { prepareTypescriptPodmanCheck, typescriptPodmanProfileSha256 } from './podman-execution';
import { assertNativeProjectCurrent, reviewedNativeProject, type NativeProjectBinding } from './native-project';

type Snapshot = ReturnType<typeof captureSources>;
type Packet = ReturnType<typeof freezePacket>;
type Bundle = ReturnType<typeof prepareNativeDevelopment>['bundle'];
type Request = {model:string; modelDigest:string; sourcePath:string; candidateSpec:string; independentSpec:string;
    editablePaths?:string[]; expectedAbsentPaths?:string[]; profileVersion?:2|3};
type Profile = Request & {profileSha256:string;candidateSpecSha256:string;independentSpecSha256:string;sourcePaths?:string[]};
const digest = /^[a-f0-9]{64}$/;

/** Narrow review contract: exactly one CommonJS file and two separate host-owned JSON oracles. */
export function prepareNativePodmanDevelopment(base:Snapshot, packet:Packet, request:Request) {
    const sealed = inspectSources(base,base.sha256).verified;
    const scope=packet.implementationPacket.repositoryFacts.nativeDevelopmentRequest;
    const multi = request.editablePaths !== undefined;
    const typescript = request.profileVersion===3;
    if (typescript && !multi) throw new Error('TypeScript requires explicit captured source and edit scope.');
    if(!multi && (request.expectedAbsentPaths || (scope && typeof scope==='object' && Object.hasOwn(scope,'expectedAbsentPaths')))) {
        throw new Error('New-file creation is limited to staging.');
    }
    const {model,modelDigest,sourcePath,candidateSpec,independentSpec} = request;
    const candidate = sealed.files.find(file=>file.path===candidateSpec);
    const independent = sealed.files.find(file=>file.path===independentSpec);
    const source = sealed.files.find(file=>file.path===sourcePath);
    if (typeof modelDigest!=='string' || !digest.test(modelDigest) || !candidate || !independent || !source || source.bytes>16384 ||
        (!multi && sealed.files.length!==3) || new Set([sourcePath,candidateSpec,independentSpec]).size!==3 ||
        candidate.sha256===independent.sha256) throw new Error('Native Podman requires one source and two distinct protected oracles.');
    const editablePaths=request.editablePaths ?? [sourcePath];
    const expectedAbsentPaths=request.expectedAbsentPaths ?? [];
    const prepared=prepareNativeDevelopment(sealed,packet,{model,editablePaths,protectedTests:[candidateSpec,independentSpec],
        ...(expectedAbsentPaths.length ? {expectedAbsentPaths} : {})});
    const profile:Profile={profileSha256:typescript?typescriptPodmanProfileSha256:multi?multiPodmanProfileSha256:podmanProfileSha256,model,modelDigest,sourcePath,
        ...(multi ? {profileVersion:typescript?3:2,editablePaths:[...editablePaths].sort(),expectedAbsentPaths:[...expectedAbsentPaths].sort(),
            sourcePaths:sealed.files.map(file=>file.path)} : {}),
        candidateSpec,candidateSpecSha256:candidate.sha256,independentSpec,independentSpecSha256:independent.sha256};
    const makeCheck=profileCheck(sealed,profile);
    makeCheck(candidateSpec,candidate.sha256);
    makeCheck(independentSpec,independent.sha256);
    const sealedPacket=freezePacket({implementationPacket:{...prepared.bundle.packet.implementationPacket,
        repositoryFacts:{...prepared.bundle.packet.implementationPacket.repositoryFacts,nativePodman:profile}}},sealed.sha256);
    const bundle={...prepared.bundle,packet:sealedPacket};
    return {bundle,profile,review:reviewPlan(bundle,{expectedRevision:sealed.sha256,expectedSha256:sealedPacket.sha256})};
}

function profileCheck(base:Snapshot, profile:Profile) {
    const check=profile.profileVersion===3 ? prepareTypescriptPodmanCheck : prepareMultiPodmanCheck;
    return (spec:string, sha256:string)=>profile.profileVersion!==undefined
        ? check(base,{entrypoint:profile.sourcePath,editablePaths:profile.editablePaths!,
            expectedAbsentPaths:profile.expectedAbsentPaths!,candidateSpec:profile.candidateSpec,independentSpec:profile.independentSpec},spec,sha256)
        : preparePodmanCheck(base,profile.sourcePath,spec,sha256);
}

type RunOptions = {
    db:Database.Database; base:Snapshot; bundle:Bundle; expectedPacketSha256:string; expectedProposalSha256:string;
    approval:unknown; approvalKey:string; authorizationKey:string;
    provider:Pick<OllamaProvider,'generate'>; signal?:AbortSignal;
    runId?:string;
    onStarted?:(runId:string)=>void;
    onCheck?:(check:{phase:string;revision:string;passed:boolean;feedback:string})=>void;
    onTrace?:(trace:CodingLoopTrace)=>void;
    qualification?:{receipt:unknown;key:string};
    project?:NativeProjectBinding;
};

export function verifyNativePodmanDevelopment(base:Snapshot, bundle:Bundle, expectedPacketSha256:string, expectedProposalSha256:string,
    allowProject=false) {
    if(!digest.test(expectedPacketSha256) || !digest.test(expectedProposalSha256)) throw new Error('Expected reviewed packet and proposal digests.');
    const sealed=inspectSources(base,base.sha256).verified;
    verifyPacket(bundle.packet,sealed.sha256,expectedPacketSha256);
    const facts=bundle.packet.implementationPacket.repositoryFacts;
    const profile=facts.nativePodman as Profile;
    if (!profile || profile.profileSha256!==(profile.profileVersion===3?typescriptPodmanProfileSha256:
        profile.profileVersion===2?multiPodmanProfileSha256:podmanProfileSha256) ||
        (profile.profileVersion!==undefined && (!Array.isArray(profile.editablePaths) || !Array.isArray(profile.expectedAbsentPaths)))) {
        throw new Error('Native Podman profile is not pinned.');
    }
    const prepared=prepareNativePodmanDevelopment(sealed,bundle.packet,profile);
    if (canonicalJson(prepared.bundle)!==canonicalJson(bundle) || prepared.review.proposalSha256!==expectedProposalSha256) {
        throw new Error('Native Podman reviewed scope differs from the captured profile.');
    }
    const projectState = bundle.packet.implementationPacket.persistentProjectState;
    const linked = ['chatLedger','chatLedgerCheckpoint','chatLedgerExecution','chatLedgerTaskContext'].some(key=>Object.hasOwn(projectState,key));
    if (linked && (!allowProject || profile.profileVersion!==3 || !Object.hasOwn(projectState,'chatLedgerExecution'))) {
        throw new Error('Project-linked native Podman execution is not enabled.');
    }
    return {base:sealed,profile:prepared.profile,review:prepared.review,project:linked?reviewedNativeProject(projectState):undefined};
}

/** Trusted local host only. Approval is supplied separately, never constructed from model output. */
export async function runNativePodmanDevelopment(options:RunOptions) {
    const {db,base,expectedPacketSha256,expectedProposalSha256}=options;
    const bundle=structuredClone(options.bundle);
    const {base:sealed,profile,project}=verifyNativePodmanDevelopment(base,bundle,expectedPacketSha256,expectedProposalSha256,options.project!==undefined);
    if (canonicalJson(project??null)!==canonicalJson(options.project??null)) {
        throw new Error('Native execution requires the exact reviewed ChatLedger project and task authority.');
    }
    const multi=profile.profileVersion!==undefined;
    const qualified=multi ? verifyMultiQualification(options.qualification?.receipt,options.qualification?.key,
        profile.profileVersion===3?'typescript':'commonjs') : undefined;
    if (qualified && (!(options.approval && typeof options.approval==='object' && 'issuedAt' in options.approval) ||
        typeof options.approval.issuedAt!=='number' || options.approval.issuedAt<qualified.acceptedAt)) {
        throw new Error('Multi-file task approval must follow accepted qualification.');
    }
    const workspace=createCodingWorkspace({base:sealed,baseSha256:sealed.sha256,packet:bundle.packet,
        packetSha256:expectedPacketSha256,approvedPaths:profile.editablePaths ?? [profile.sourcePath],
        ...(profile.expectedAbsentPaths?.length ? {approvedNewPaths:profile.expectedAbsentPaths} : {}),
        hiddenPaths:[profile.candidateSpec,profile.independentSpec]});
    const makeCheck=profileCheck(sealed,profile);
    const candidateCheck=makeCheck(profile.candidateSpec,profile.candidateSpecSha256);
    const independentCheck=makeCheck(profile.independentSpec,profile.independentSpecSha256);
    const runId=options.runId ?? randomUUID(),owner='native-podman-worker';
    const scope:ExecutionScope={ownerId:'local-owner',projectId:project?.projectId??null,
        ...(project?{taskId:project.taskId}:{}),runId,sourceRevision:sealed.sha256,
        packetSha256:expectedPacketSha256,proposalSha256:expectedProposalSha256,mode:'native-podman',operations:['native.podman']};
    const auth=new ExecutionAuthorizationStore(db,options.authorizationKey,Date.now,undefined,expectedPacketSha256,qualified?.profileSha256,project);
    const leases=new RunLeaseStore(db),budget=new RunBudgetStore(db);
    const events=new FixtureRunEvents(db);
    const signal=options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    if(project) await assertNativeProjectCurrent(project,true);
    signal.throwIfAborted();
    const permit=auth.issue(scope,{bundle,approval:options.approval,approvalKey:options.approvalKey,expiresAt:Date.now()+265000});
    const acquired=leases.acquire(runId,owner,'start',280000);
    if(acquired.status!=='applied') throw new Error('Native run lease acquisition failed.');
    const {lease}=acquired;
    let journalStarted=false,terminal:'completed'|'failed'='failed',checkpoint=0;
    try {
        auth.consume(permit,scope,owner,lease.fence);
        const initialized=budget.initialize(runId,owner,lease.fence,{wallMs:250000,toolCalls:128,modelCalls:16,
            modelTokens:16*18432,retries:0,outputBytes:1500000});
        if(initialized.status!=='created') throw new Error('Native run budget was not initialized.');
        events.append(runId,owner,lease.fence,'native-started','started');
        journalStarted=true;
        options.onStarted?.(runId);
        const guard=()=>{signal.throwIfAborted();auth.requireOperation(scope,owner,lease.fence,'native.podman');};
        let invocation=0;
        function admitInvocation(parent:AbortSignal) {
            parent.throwIfAborted();guard();
            const receipt=auth.withOperation(scope,owner,lease.fence,'native.podman',(grant,leaseExpiresAt)=>{
                if(Math.min(grant.expiresAt,leaseExpiresAt)-Date.now()<15000) throw new Error('Native invocation authorization window exhausted.');
                return budget.reserve(runId,owner,lease.fence,'podman-'+(++invocation),{
                    wallMs:15000,toolCalls:1,modelCalls:0,modelTokens:0,retries:0,outputBytes:8192});
            });
            if(receipt.status!=='reserved') throw new Error('Native container invocation budget denied.');
            const remaining=receipt.deadline-Date.now();
            if(remaining<1) throw new Error('Native container invocation reservation expired.');
            const until=performance.now()+remaining;
            const invocationSignal=AbortSignal.any([parent,AbortSignal.timeout(remaining)]);
            return {signal:invocationSignal,assertCurrent:()=>{
                invocationSignal.throwIfAborted();guard();
                if(Date.now()>=receipt.deadline || performance.now()>=until) throw new Error('Native container invocation reservation expired.');
            }};
        }
        if(multi) {
            const admitted=admitInvocation(signal);
            await assertMultiPodmanRootless(admitted.signal);
            admitted.assertCurrent();
        }
        const checks:{phase:string;revision:string;passed:boolean;feedback:string}[]=[];
        const checked=(phase:string,check:ReturnType<typeof preparePodmanCheck>)=>async(snapshot:Snapshot,parent:AbortSignal)=>{
            const result=await check(snapshot,parent,guard,admitInvocation);
            guard();
            const recorded={phase,...result};
            events.append(runId,owner,lease.fence,phase+'-'+(++checkpoint),'checkpoint',result.revision);
            checks.push(recorded);
            options.onCheck?.({...recorded});
            return result;
        };
        const baseline=await checked('baseline',candidateCheck)(sealed,AbortSignal.any([signal,AbortSignal.timeout(60000)]));
        if(baseline.passed) {
            terminal='completed';
            return {status:'baseline-already-passes' as const,runId,checks};
        }
        const result=await runCodingLoop({workspace,model:{id:profile.model,provider:{generate:async input=>{
            guard();const response=await options.provider.generate({...input,expectedModelDigest:profile.modelDigest});guard();
            if(response.capability.digest!==profile.modelDigest) throw new Error('Native model digest changed.');
            return response;
        }}},authority:{runId,owner,fence:lease.fence,budget,assertAuthorized:guard},baseline,
            protectedTest:checked('candidate',candidateCheck),independentVerify:checked('independent',independentCheck),
            capacity:'expanded',maxSteps:16,timeoutMs:multi?180000:120000,signal,checkAfterEdit:!multi,
            multiFileProgress:multi,
            allowCreation:multi && Boolean(profile.expectedAbsentPaths?.length),onTrace:options.onTrace});
        guard();
        if(result.status!=='verified-candidate') return {...result,runId,checks};
        const final=workspace.snapshot(),changes=workspace.changes();
        if(final.sha256!==result.revision || !changes.length || (!multi && (changes.length!==1 || changes[0].path!==profile.sourcePath))) {
            throw new Error('Native candidate does not match verified revision or scope.');
        }
        // Reviewable changed-file manifest only; never write back to the original repository.
        const replacement=multi ? workspace.replacementManifest() : createSourceManifest(final.files.filter(file=>file.path===profile.sourcePath));
        if(project) await assertNativeProjectCurrent(project,true);
        guard();
        terminal='completed';
        return {...result,runId,checks,baseSha256:sealed.sha256,packetSha256:expectedPacketSha256,
            proposalSha256:expectedProposalSha256,profileSha256:profile.profileSha256,modelDigest:profile.modelDigest,
            replacement,changes};
    } finally {
        try {
            if(journalStarted) events.append(runId,owner,lease.fence,'native-terminal',terminal);
        } catch(error) {
            if(terminal==='completed') throw error;
            // A failed or stale worker cannot publish a late terminal event.
        } finally {leases.release(runId,owner,lease.fence,'end');}
    }
}
