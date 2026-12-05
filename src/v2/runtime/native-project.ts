import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { assertChatLedgerReady, ChatLedgerEvidenceError, configuredChatLedgerOrigin, fetchChatLedgerContext, fetchReviewedChatLedgerTaskContext,
    publishManagedRunEvidence, readChatLedgerCapabilities, readProjectRevision, reviewContextAlgorithm, type ManagedRunEvidence } from '../../core/state/chatledger-live';
import {setTimeout as delay} from 'node:timers/promises';
import { parseChatLedgerSnapshot, type ChatLedgerSnapshot } from '../../core/state/chatledger';
import { canonicalJson } from './packet-seal';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
export const nativeDigest = (bytes:string|Buffer) => createHash('sha256').update(bytes).digest('hex');
const snapshotHash = (snapshot:ChatLedgerSnapshot) => nativeDigest(canonicalJson([snapshot.project,snapshot.tasks]));

interface ProjectBindingIdentity {
    projectId: string;
    taskId: string;
    taskVersion: number;
    graphRevision: string;
    contextSha256: string;
    origin: string;
}

export type NativeProjectBinding=ProjectBindingIdentity & ({schemaVersion:1} |
    {schemaVersion:2;repositoryId:string;revisionAlgorithm:'full-v2';reviewContextRevision?:string;
        reviewContextAlgorithm?:typeof reviewContextAlgorithm});
type TaskContext=Awaited<ReturnType<typeof fetchReviewedChatLedgerTaskContext>>;

function validateBinding(value:unknown):NativeProjectBinding {
    const binding=value as NativeProjectBinding|undefined;
    if (!binding || typeof binding!=='object' ||
        (binding.schemaVersion===1 ? Object.keys(binding).length!==7 :
            binding.schemaVersion!==2 || !uuid.test(binding.repositoryId) || binding.revisionAlgorithm!=='full-v2' ||
            (Object.hasOwn(binding,'reviewContextRevision') || Object.hasOwn(binding,'reviewContextAlgorithm')
                ? Object.keys(binding).length!==11 || typeof binding.reviewContextRevision!=='string' ||
                    !digest.test(binding.reviewContextRevision) || binding.reviewContextAlgorithm!==reviewContextAlgorithm
                : Object.keys(binding).length!==9)) ||
        !uuid.test(binding.projectId) || !uuid.test(binding.taskId) ||
        !Number.isSafeInteger(binding.taskVersion) || binding.taskVersion<1 ||
        !digest.test(binding.graphRevision) || !digest.test(binding.contextSha256) ||
        typeof binding.origin!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(binding.origin)) {
        throw new Error('Invalid reviewed ChatLedger execution identity.');
    }
    return binding;
}

export function canonicalTaskExecutionContext(context:TaskContext) {
    // Historical evidence and activity can change without altering task execution authority.
    const {schemaVersion,source,provenance,project,task,graph,parentTask,subtasks,dependencies,logicalNodes,repositoryLinks,decisions,blockers,omissions}=context;
    const {textTruncated,subtasksTruncated,prerequisitesTruncated,dependentsTruncated,logicalNodesTruncated,
        repositoryLinksTruncated,decisionsTruncated}=omissions;
    return {schemaVersion,source,provenance,project,task,graph,parentTask,subtasks,dependencies,logicalNodes,repositoryLinks,decisions,blockers,
        omissions:{textTruncated,subtasksTruncated,prerequisitesTruncated,dependentsTruncated,logicalNodesTruncated,
            repositoryLinksTruncated,decisionsTruncated}};
}

export function prepareBoundNativeProject(context:TaskContext,repositoryId:string) {
    if (!context.graph || !context.task.acceptanceCriteria?.trim() || context.omissions.textTruncated ||
        context.omissions.prerequisitesTruncated || context.blockers.length || ['Done','Cancelled'].includes(context.task.status)) {
        throw new Error('The selected ChatLedger task is not ready. Check canonical criteria, blockers and omissions.');
    }
    if ((context.repositoryLinks.length || context.omissions.repositoryLinksTruncated) &&
        !context.repositoryLinks.some(link=>link.repositoryId===repositoryId)) {
        throw new Error('The canonical task does not include the saved repository in its current links.');
    }
    if (context.graph.reviewContextRevision) {
        const {omissions}=context;
        if (omissions.subtasksTruncated || omissions.dependentsTruncated || omissions.logicalNodesTruncated ||
            omissions.repositoryLinksTruncated || omissions.decisionsTruncated) {
            throw new Error('ChatLedger omitted authoritative task context. Resolve the omissions before sealing this review.');
        }
        if (context.decisions.some(decision=>!decision.status) ||
            Buffer.byteLength(canonicalJson(context.decisions.filter(decision=>decision.status==='accepted')
                .map(({title,rationale,details})=>({title,rationale,details}))))>4096) {
            throw new Error('The complete accepted ChatLedger decision guidance could not fit the bounded review.');
        }
    }
    return validateBinding({schemaVersion:2,projectId:context.project.id,taskId:context.task.id,taskVersion:context.task.version,
        graphRevision:context.graph.revision,contextSha256:nativeDigest(canonicalJson(canonicalTaskExecutionContext(context))),
        origin:configuredChatLedgerOrigin(),repositoryId,revisionAlgorithm:'full-v2',
        ...(context.graph.reviewContextRevision && {
            reviewContextRevision:context.graph.reviewContextRevision,
            reviewContextAlgorithm:context.graph.reviewContextAlgorithm,
        })});
}

export function prepareNativeProjectBinding(state:Record<string,unknown>,taskId:string) {
    const snapshot=parseChatLedgerSnapshot(state.chatLedger);
    const checkpoint=state.chatLedgerCheckpoint as {source?:string;projectId?:string;graphRevision?:string}|undefined;
    const task=snapshot.tasks.status==='available' && snapshot.tasks.items.find(item=>item.id===taskId.toLowerCase());
    if (!task || !checkpoint || checkpoint.source!=='chatledger' || checkpoint.projectId!==snapshot.project.id) {
        throw new Error('The selected task must appear in the reviewed ChatLedger project context.');
    }
    return validateBinding({schemaVersion:1,projectId:snapshot.project.id,taskId:task.id,taskVersion:task.version,
        graphRevision:checkpoint.graphRevision,contextSha256:snapshotHash(snapshot),origin:configuredChatLedgerOrigin()});
}

export function reviewedNativeProject(state:Record<string,unknown>) {
    if (!Object.hasOwn(state,'chatLedgerExecution')) return undefined;
    const binding=validateBinding(state.chatLedgerExecution);
    const expected=binding.schemaVersion===2
        ? prepareBoundNativeProject(state.chatLedgerTaskContext as TaskContext,binding.repositoryId)
        : prepareNativeProjectBinding(state,binding.taskId);
    if (canonicalJson(binding)!==canonicalJson(expected)) {
        throw new Error('ChatLedger execution identity differs from the reviewed project, task, snapshot or origin.');
    }
    return binding;
}

export async function assertNativeProjectCurrent(binding:NativeProjectBinding, requireCheckpoint=false) {
    if (configuredChatLedgerOrigin()!==binding.origin) throw new Error('The configured ChatLedger origin differs from the reviewed origin.');
    if (binding.schemaVersion===2) {
        await assertChatLedgerReady();
        const capabilities=await readChatLedgerCapabilities();
        if (binding.reviewContextRevision && (!capabilities.features.reviewContextFreshness ||
            capabilities.reviewContextAlgorithm!==reviewContextAlgorithm)) {
            throw new Error('ChatLedger no longer supplies the reviewed task context algorithm.');
        }
        const context=await fetchReviewedChatLedgerTaskContext(binding.projectId,binding.taskId);
        const current=prepareBoundNativeProject(context,binding.repositoryId);
        if (canonicalJson(current)!==canonicalJson(binding)) {
            throw new Error('The reviewed ChatLedger task or project context is stale. Prepare and approve a fresh review.');
        }
        if (requireCheckpoint) await readProjectRevision(binding.projectId,binding.graphRevision,{verifyProject:true});
        if ((await readProjectRevision(binding.projectId,undefined,{verifyProject:true})).revision!==binding.graphRevision) {
            throw new Error('The reviewed ChatLedger graph is stale. Prepare and approve a fresh review.');
        }
        return;
    }
    async function verifyGraph() {
        if ((await readProjectRevision(binding.projectId,undefined,{verifyProject:true})).revision!==binding.graphRevision) {
            throw new Error('The reviewed ChatLedger graph is stale. Prepare and approve a fresh review.');
        }
    }
    await verifyGraph();
    const context=await fetchChatLedgerContext(binding.projectId);
    const task=context.tasks.items.find(item=>item.id===binding.taskId);
    if (!task || task.version!==binding.taskVersion || snapshotHash(context)!==binding.contextSha256) {
        throw new Error('The reviewed ChatLedger project or task context is stale.');
    }
    if (requireCheckpoint) await readProjectRevision(binding.projectId,binding.graphRevision,{verifyProject:true});
    await verifyGraph();
}

type Publication = {schemaVersion:1;binding:NativeProjectBinding;evidence:ManagedRunEvidence};
function signPublication(body:Publication,key:string|undefined) {
    if (!key || !digest.test(key)) throw new Error('Load the owner-held Framer signing key privately.');
    return createHmac('sha256',Buffer.from(key,'hex')).update('framer:native-project-publication:v1\n').update(canonicalJson(body)).digest();
}

export function sealNativeProjectPublication(binding:NativeProjectBinding,evidence:ManagedRunEvidence,key:string|undefined) {
    const reviewContextRevision=binding.schemaVersion===2 ? binding.reviewContextRevision : undefined;
    const algorithm=binding.schemaVersion===2 ? binding.reviewContextAlgorithm : undefined;
    if ((evidence.reviewContextRevision!==undefined && evidence.reviewContextRevision!==reviewContextRevision) ||
        (evidence.reviewContextAlgorithm!==undefined && evidence.reviewContextAlgorithm!==algorithm)) {
        throw new Error('Evidence does not match the reviewed ChatLedger task context.');
    }
    const body:Publication={schemaVersion:1,binding,evidence:{
        ...evidence,...(reviewContextRevision && {reviewContextRevision,reviewContextAlgorithm:algorithm}),
    }};
    return {...body,signature:signPublication(body,key).toString('hex')};
}

export function verifyNativeProjectPublication(input:unknown,key:string|undefined) {
    if (!input || typeof input!=='object' || Array.isArray(input)) throw new Error('Invalid native publication intent.');
    const {signature,...body}=input as Publication & {signature:string};
    if (Object.keys(body).length!==3 || body.schemaVersion!==1 || typeof signature!=='string' || !digest.test(signature) ||
        !timingSafeEqual(Buffer.from(signature,'hex'),signPublication(body,key))) throw new Error('Invalid signed native publication intent.');
    const binding=validateBinding(body.binding), evidence=body.evidence;
    if (!evidence || evidence.outcome!=='completed' || !uuid.test(evidence.runId) ||
        evidence.checkpointRevision!==binding.graphRevision ||
        evidence.reviewContextRevision!==(binding.schemaVersion===2 ? binding.reviewContextRevision : undefined) ||
        evidence.reviewContextAlgorithm!==(binding.schemaVersion===2 ? binding.reviewContextAlgorithm : undefined) ||
        ![evidence.artifactSha256,evidence.sourceSha256,evidence.candidateSha256,evidence.testSha256].every(value=>digest.test(value))) {
        throw new Error('Invalid scoped publication evidence.');
    }
    return {binding,evidence};
}

/** Call only after the caller has authorized delivery and verified the signed artifact. */
export async function deliverNativeProjectEvidence(binding:NativeProjectBinding,evidence:ManagedRunEvidence) {
    if (evidence.checkpointRevision!==binding.graphRevision || configuredChatLedgerOrigin()!==binding.origin) {
        throw new ChatLedgerEvidenceError('scope');
    }
    if (binding.schemaVersion!==2 || !binding.reviewContextRevision || binding.reviewContextAlgorithm!==reviewContextAlgorithm) {
        throw new ChatLedgerEvidenceError('incompatible');
    }
    if (evidence.reviewContextRevision!==binding.reviewContextRevision || evidence.reviewContextAlgorithm!==binding.reviewContextAlgorithm) {
        throw new ChatLedgerEvidenceError('scope');
    }
    await assertChatLedgerReady();
    const capabilities=await readChatLedgerCapabilities();
    if (!capabilities.features.runEvidence || !capabilities.features.reviewContextFreshness ||
        capabilities.reviewContextAlgorithm!==reviewContextAlgorithm) {
        throw new ChatLedgerEvidenceError('incompatible');
    }
    // The server checks task and graph freshness in the first-delivery transaction.
    // Exact retries can confirm an earlier commit after the reviewed context changes.
    for (const backoff of [100,250]) {
        try { return await publishManagedRunEvidence(binding.projectId,binding.taskId,evidence); }
        catch (error) {
            if (!(error instanceof ChatLedgerEvidenceError) || error.disposition!=='retryable') throw error;
            await delay(backoff);
        }
    }
    return publishManagedRunEvidence(binding.projectId,binding.taskId,evidence);
}
