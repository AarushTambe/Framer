import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { PlanSession } from '../../v2/runtime/plan-session';
import { captureSources, verifySourceAbsence } from '../../v2/runtime/source-manifest';
import { prepareNativeDevelopment } from '../../v2/runtime/native-development';
import { prepareNativeStage } from '../../v2/runtime/native-staging';
import { prepareNativePodmanDevelopment, runNativePodmanDevelopment, verifyNativePodmanDevelopment } from '../../v2/runtime/native-podman';
import { approvePlan, verifyPlanApproval } from '../../v2/runtime/plan-approval';
import { canonicalJson, freezePacket, verifyPacket } from '../../v2/runtime/packet-seal';
import { assertNativePodmanReady, podmanImage, typescriptPodmanImage } from '../../v2/runtime/podman-execution';
import { OllamaProvider } from '../../v2/inference/ollama';
import { assertChatLedgerReady, captureProjectCheckpoint, ChatLedgerEvidenceError, configuredChatLedgerOrigin, fetchChatLedgerContext,
    fetchReviewedChatLedgerTaskContext, readChatLedgerCapabilities, readProjectRevision, reviewContextAlgorithm } from '../../core/state/chatledger-live';
import { assertChatLedgerRepositoryScope, chatLedgerReviewDigests, noteChatLedgerSync, readChatLedgerAssociation,
    rememberChatLedgerReview } from '../../core/state/chatledger-binding';
import { parseChatLedgerSnapshot, type ChatLedgerSnapshot } from '../../core/state/chatledger';
import { acceptMultiQualification, verifyMultiQualification } from '../../v2/runtime/native-multifile-qualification';
import { assertNativeProjectCurrent, deliverNativeProjectEvidence, nativeDigest, prepareBoundNativeProject, prepareNativeProjectBinding, reviewedNativeProject, sealNativeProjectPublication,
    verifyNativeProjectPublication, type NativeProjectBinding } from '../../v2/runtime/native-project';
import type { CodingLoopTrace } from '../../v2/runtime/coding-loop';

export function privateDevelopPath(repo: string, destination: string) {
    destination = path.resolve(destination);
    const parent = fs.realpathSync.native(path.dirname(destination));
    const name=path.basename(destination);
    if (!name || /[\x00-\x1f<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name)) {
        throw new Error('Choose an ordinary development artifact filename.');
    }
    const output = path.join(parent,name);
    const relative = path.relative(repo,output);
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep))) {
        throw new Error('Save private development artifacts outside the source checkout.');
    }
    return output;
}

function writePrivate(file: string, data: string) {
    fs.writeFileSync(file,data,{flag:'wx',mode:0o600});
}

function assertDisposableMultifile(repo:string) {
    const temp=fs.realpathSync.native(os.tmpdir());
    if (path.relative(temp,path.dirname(repo))!=='' ||
        !/^framer-multi-disposable-[a-f0-9-]{36}$/.test(path.basename(repo)) ||
        fs.lstatSync(path.join(repo,'.git'),{throwIfNoEntry:false})) {
        throw new Error('Multi-file execution requires a disposable qualification checkout under the system temporary directory.');
    }
}

export function developAcceptMultifileQualification(root:string, evidence:string, options:{
    output:string;evidenceSha256:string;confirmQualification?:boolean;typescript?:boolean;
}) {
    if (!options.confirmQualification) throw new Error('Review the live qualification evidence and explicitly confirm its acceptance.');
    const repo=fs.realpathSync.native(root);
    const filename=privateDevelopPath(repo,evidence);
    const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|(fs.constants.O_NOFOLLOW??0));
    let tap:string;
    try {
        const details=fs.fstatSync(fd);
        if (!details.isFile() || details.nlink!==1 || details.size>128*1024) throw new Error('Expected a bounded live TAP log.');
        const bytes=Buffer.alloc(details.size+1);
        const read=fs.readSync(fd,bytes,0,bytes.length,0);
        if (read!==details.size) throw new Error('Qualification evidence changed while reading.');
        tap=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,read));
    } finally {fs.closeSync(fd);}
    const receipt=acceptMultiQualification(tap,options.evidenceSha256,process.env.FRAMER_PLAN_APPROVAL_KEY,
        options.typescript?'typescript':'commonjs');
    const output=privateDevelopPath(repo,options.output);
    writePrivate(output,canonicalJson(receipt));
    console.log(JSON.stringify({status:'multifile-qualification-accepted',output,profileSha256:receipt.profileSha256}));
}

export async function developPrepare(root: string, requirement: string|undefined, options: {
    source: string[]; allowEdit: string[]; protectedTest: string[]; acceptance: string[];
    model: string; output: string; chatledgerProject?: string;
    modelDigest?: string; candidateSpec?: string; independentSpec?: string;
    allowCreate?: string[]; entrypoint?:string; typescript?:boolean; chatledgerTask?:string;
    linked?:boolean;standalone?:boolean;captureCheckpoint?:boolean;
}) {
    const repo = fs.realpathSync.native(root);
    const manual=Boolean(options.chatledgerProject || options.chatledgerTask);
    if ((options.standalone && (options.linked || manual || options.captureCheckpoint)) || (options.linked && manual)) {
        throw new Error('Choose the saved ChatLedger association, explicit legacy IDs, or standalone mode.');
    }
    const association=!manual && !options.standalone ? readChatLedgerAssociation(repo) : undefined;
    if ((options.linked || options.captureCheckpoint) && !association) throw new Error('Select a ChatLedger project and task with develop link first.');
    let linkedContext:Awaited<ReturnType<typeof fetchReviewedChatLedgerTaskContext>>|undefined;
    let linkedBinding:NativeProjectBinding|undefined;
    if (association) {
        if (!options.typescript) throw new Error('The saved ChatLedger association requires the TypeScript profile. Use --standalone for local-only work.');
        if (configuredChatLedgerOrigin()!==association.origin) throw new Error('ChatLedger origin differs from the saved association.');
        await assertChatLedgerReady();
        const capabilities=await readChatLedgerCapabilities();
        linkedContext=await fetchReviewedChatLedgerTaskContext(association.projectId,association.taskId);
        if ((capabilities.features.reviewContextFreshness || linkedContext.graph?.reviewContextRevision) &&
            (capabilities.reviewContextAlgorithm!==reviewContextAlgorithm || !capabilities.features.reviewContextFreshness ||
                linkedContext.graph?.reviewContextAlgorithm!==reviewContextAlgorithm)) {
            throw new Error('ChatLedger did not supply the advertised authoritative task context.');
        }
        assertChatLedgerRepositoryScope(association,linkedContext.repositoryLinks);
        linkedBinding=prepareBoundNativeProject(linkedContext,association.repositoryId);
        requirement??=[linkedContext.task.title,linkedContext.task.description].filter(Boolean).join('\n');
        options={...options,chatledgerProject:association.projectId,chatledgerTask:association.taskId,
            acceptance:[linkedContext.task.acceptanceCriteria!,...options.acceptance.filter(item=>item!==linkedContext?.task.acceptanceCriteria)]};
    }
    if (!requirement?.trim()) throw new Error('Provide a development requirement or select a canonical ChatLedger task.');
    const output = privateDevelopPath(repo,options.output);
    const base = captureSources(repo,options.source);
    const expectedAbsentPaths=options.allowCreate?.length ? options.allowCreate : undefined;
    if ((!options.allowEdit.length && !expectedAbsentPaths) || !options.protectedTest.length || !options.acceptance.length ||
        options.allowEdit.some(file=>!options.source.includes(file)) ||
        options.protectedTest.some(file=>!options.source.includes(file)||options.allowEdit.includes(file))) {
        throw new Error('Select editable files and disjoint protected tests from --source, and provide acceptance criteria.');
    }
    const {model,modelDigest,candidateSpec,independentSpec,entrypoint}=options;
    if(options.typescript && !entrypoint) throw new Error('TypeScript requires --entrypoint and an explicit captured scope.');
    if(options.chatledgerTask && (!options.typescript || !options.chatledgerProject)) {
        throw new Error('A ChatLedger task requires the TypeScript profile and an explicitly selected project.');
    }
    if(options.typescript && options.chatledgerProject && !options.chatledgerTask) {
        throw new Error('Project-linked TypeScript requires an explicitly selected ChatLedger task.');
    }
    const nativeRequested=[modelDigest,candidateSpec,independentSpec,entrypoint].some(value=>value!==undefined);
    if(expectedAbsentPaths && nativeRequested && !entrypoint) throw new Error('New-file creation requires staging or the multi-file profile.');
    if(entrypoint) assertDisposableMultifile(repo);
    if (nativeRequested && (!modelDigest || !candidateSpec || !independentSpec || (!entrypoint && options.allowEdit.length!==1) ||
        options.protectedTest.length!==2 || !options.protectedTest.includes(candidateSpec) ||
        !options.protectedTest.includes(independentSpec))) {
        throw new Error('Native Podman requires --model-digest, one --allow-edit and two distinct protected specs selected with --candidate-spec and --independent-spec.');
    }
    if(expectedAbsentPaths) verifySourceAbsence(repo,base,expectedAbsentPaths);
    const session = new PlanSession(repo, options.source, randomBytes(32).toString('hex'),options.chatledgerProject);
    try {
        const project = options.chatledgerProject;
        const projectRevision = project === undefined ? undefined :
            await readProjectRevision(project,undefined,{verifyProject:true});
        const draft = await session.intake(requirement,options.acceptance);
        if (draft.sourceRevision !== base.sha256) throw new Error('The selected source changed during preparation.');
        let packet=session.packet(draft.packetSha256);
        let projectBinding:NativeProjectBinding|undefined;
        let projectContext: {source:'chatledger';projectId:string;graphRevision:string;tasksStatus:'available'|'unavailable'} | undefined;
        if (project !== undefined && projectRevision !== undefined) {
            const current = await readProjectRevision(project,undefined,{verifyProject:true});
            if (current.revision !== projectRevision.revision) {
                throw new Error('The selected ChatLedger project changed during preparation. Prepare again.');
            }
            const state = packet.implementationPacket.persistentProjectState;
            const snapshot = state.chatLedger as ChatLedgerSnapshot | undefined;
            if (!snapshot || snapshot.project.id !== project.toLowerCase()) {
                throw new Error('The selected ChatLedger context is unavailable or belongs to a different project.');
            }
            const checkpoint = {source:'chatledger' as const,projectId:snapshot.project.id,graphRevision:current.revision};
            const scoped={...state,chatLedgerCheckpoint:checkpoint};
            if(options.chatledgerTask) {
                if (linkedBinding && linkedBinding.graphRevision!==current.revision) {
                    throw new Error('ChatLedger changed during linked task preparation. Prepare a fresh review.');
                }
                if (linkedBinding && options.captureCheckpoint && (await captureProjectCheckpoint(project))!==linkedBinding.graphRevision) {
                    throw new Error('ChatLedger changed before checkpoint capture. Prepare a fresh review.');
                }
                if (!linkedBinding) await assertChatLedgerReady();
                projectBinding=linkedBinding ?? prepareNativeProjectBinding(scoped,options.chatledgerTask);
                await assertNativeProjectCurrent(projectBinding,true);
            }
            packet=freezePacket({implementationPacket:{...packet.implementationPacket,
                persistentProjectState:{...scoped,...(projectBinding?{chatLedgerExecution:projectBinding}:{}),
                    ...(linkedContext?{chatLedgerTaskContext:{...linkedContext,recentActivity:linkedContext.recentActivity.map(
                        ({eventType,occurredAt})=>({eventType,occurredAt}))}}:{})}}},base.sha256);
            projectContext={...checkpoint,tasksStatus:snapshot.tasks.status};
        }
        const native = modelDigest && candidateSpec && independentSpec
            ? prepareNativePodmanDevelopment(base,packet,{model,modelDigest,sourcePath:entrypoint ?? options.allowEdit[0],
                candidateSpec,independentSpec,...(entrypoint?{editablePaths:options.allowEdit,expectedAbsentPaths}: {}),
                ...(options.typescript?{profileVersion:3}: {})})
            : undefined;
        const prepared=native ?? prepareNativeDevelopment(base,packet,{
            model,editablePaths:options.allowEdit,protectedTests:options.protectedTest,expectedAbsentPaths,
        });
        if (captureSources(repo,options.source).sha256 !== base.sha256) {
            throw new Error('The selected source changed during preparation.');
        }
        if(expectedAbsentPaths) verifySourceAbsence(repo,base,expectedAbsentPaths);
        if (association) {
            if (fs.lstatSync(output,{throwIfNoEntry:false})) throw new Error('Choose a new private review bundle path.');
            noteChatLedgerSync(repo,association);
            // Reserve the independently reviewed identity before making a linked artifact available.
            rememberChatLedgerReview(repo,output,{sourceRevision:prepared.review.sourceRevision,packetSha256:prepared.review.packetSha256,
                proposalSha256:prepared.review.proposalSha256});
        }
        writePrivate(output,canonicalJson(prepared.bundle));
        const execution=!native || (options.chatledgerProject && !projectBinding) ? 'blocked-unqualified' :
            native.profile.profileVersion!==undefined ? 'native-multifile-qualification-and-approval-required':'native-podman-approval-required';
        console.log(JSON.stringify({status:'review-required',execution,output,
            sourceRevision:prepared.review.sourceRevision,packetSha256:prepared.review.packetSha256,
            proposalSha256:prepared.review.proposalSha256,projectId:draft.projectId,projectContext,projectBinding,
            scope:native?.profile ?? ('scope' in prepared ? prepared.scope : undefined),modelCalls:0,testsRun:0}));
    } finally {session.close();}
}

type BindingOptions = {sourceRevision:string;packetSha256:string;proposalSha256:string};
export function resolveDevelopBinding(root:string,bundle:string,options:Partial<BindingOptions>):BindingOptions {
    const {sourceRevision,packetSha256,proposalSha256}=options;
    const supplied=sourceRevision && packetSha256 && proposalSha256 ? {sourceRevision,packetSha256,proposalSha256}:undefined;
    if (!supplied && (sourceRevision || packetSha256 || proposalSha256)) throw new Error('Supply all three external review digests together.');
    const record=chatLedgerReviewDigests(root,privateDevelopPath(fs.realpathSync.native(root),bundle));
    if (supplied && record && canonicalJson(supplied)!==canonicalJson(record)) {
        throw new Error('The supplied review digests differ from the recorded linked review.');
    }
    if (supplied) return supplied;
    if (!record) throw new Error('This review requires its three externally recorded digests.');
    return record;
}
const digest=/^[a-f0-9]{64}$/;
const reviewBundleLimit=4*1024*1024;

function readPrivateJson(file:string, maximum:number, expectedSha256?:string):unknown {
    const before=fs.lstatSync(file);
    if(!before.isFile() || before.nlink!==1 || before.size>maximum ||
        (process.platform!=='win32' && (before.mode & 0o077)!==0)) throw new Error('Expected a bounded ordinary private development artifact.');
    const fd=fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const opened=fs.fstatSync(fd);
        if(!opened.isFile() || opened.nlink!==1 || opened.dev!==before.dev || opened.ino!==before.ino ||
            opened.size!==before.size) throw new Error('Development artifact changed while opening it.');
        const bytes=Buffer.alloc(before.size+1);
        let offset=0;
        while(offset<bytes.length) {
            const count=fs.readSync(fd,bytes,offset,bytes.length-offset,null);
            if(count===0) break;
            offset+=count;
        }
        const after=fs.fstatSync(fd),named=fs.lstatSync(file);
        if(offset!==opened.size || after.mtimeMs!==opened.mtimeMs || after.ctimeMs!==opened.ctimeMs ||
            !named.isFile() || named.nlink!==1 || named.ino!==after.ino || named.dev!==after.dev) {
            throw new Error('Development artifact changed during read.');
        }
        if(expectedSha256!==undefined && createHash('sha256').update(bytes.subarray(0,offset)).digest('hex')!==expectedSha256) {
            throw new Error('Development artifact SHA-256 mismatch.');
        }
        try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));}
        catch {throw new Error('Development artifact is not valid UTF-8 JSON.');}
    } finally {fs.closeSync(fd);}
}

function loadNativeReview(root:string, bundleFile:string, options:BindingOptions) {
    const repo=fs.realpathSync.native(root);
    const {sourceRevision,packetSha256,proposalSha256}=options;
    if(![sourceRevision,packetSha256,proposalSha256].every(value=>digest.test(value))) {
        throw new Error('Supply the exact reviewed source, packet and proposal SHA-256 digests.');
    }
    const bundle=readPrivateJson(privateDevelopPath(repo,bundleFile),reviewBundleLimit) as ReturnType<typeof prepareNativePodmanDevelopment>['bundle'];
    verifyPacket(bundle?.packet,sourceRevision,packetSha256);
    const profile=bundle.packet.implementationPacket.repositoryFacts.nativePodman as
        ReturnType<typeof prepareNativePodmanDevelopment>['profile'] | undefined;
    if(!profile || ![profile.sourcePath,profile.candidateSpec,profile.independentSpec].every(value=>typeof value==='string')) {
        throw new Error('Bundle does not select the qualified native Podman profile.');
    }
    if(profile.profileVersion!==undefined) assertDisposableMultifile(repo);
    const paths=profile.profileVersion!==undefined ? profile.sourcePaths! : [profile.sourcePath,profile.candidateSpec,profile.independentSpec];
    const base=captureSources(repo,paths);
    const absentPaths=profile.expectedAbsentPaths;
    function assertOriginal() {
        if(captureSources(repo,paths).sha256!==sourceRevision) throw new Error('Reviewed source or protected tests changed. Prepare again.');
        if(absentPaths?.length) verifySourceAbsence(repo,base,absentPaths);
    }
    assertOriginal();
    const verified=verifyNativePodmanDevelopment(base,bundle,packetSha256,proposalSha256,true);
    return {repo,bundle,paths,assertOriginal,...verified};
}

export function developReview(root:string, bundleFile:string, options:BindingOptions & {qualification?:string}) {
    const {repo,base,bundle,profile,review,project}=loadNativeReview(root,bundleFile,options);
    if (options.qualification) loadQualification(repo,profile.profileVersion,options.qualification);
    console.log(JSON.stringify({...review,executionModes:['native-podman'],profile,project,
        ...(project?.schemaVersion===2?{taskContext:bundle.packet.implementationPacket.persistentProjectState.chatLedgerTaskContext}:{}),
        podmanImage:profile.profileVersion===3?typescriptPodmanImage:podmanImage,
        files:base.files.map(({path,sha256,bytes})=>({path,sha256,bytes}))},null,2));
}

function approvalBinding(file:string, options:BindingOptions, qualificationSignature?:string) {
    const master=process.env.FRAMER_PLAN_APPROVAL_KEY;
    if (!master || !digest.test(master)) throw new Error('Set a private FRAMER_PLAN_APPROVAL_KEY with 32 random bytes encoded as lowercase hex.');
    const keyPath=process.platform==='win32' ? file.toUpperCase() : file;
    const mac=createHmac('sha256',Buffer.from(master,'hex')).update('framer:native-cli-approval-path:v1\n').update(keyPath);
    if(qualificationSignature) mac.update('\nmultifile:').update(qualificationSignature);
    const approvalKey=mac.digest('hex');
    return {mode:'native-podman',allowNativePodman:true,approvalKey,expectedRevision:options.sourceRevision,
        expectedSha256:options.packetSha256,expectedProposalSha256:options.proposalSha256};
}

function assertUnconsumed(marker:string) {
    try { fs.lstatSync(marker); } catch(error) {
        if((error as NodeJS.ErrnoException).code==='ENOENT') return;
        throw error;
    }
    throw new Error('This approval was already consumed. Review and approve to a new path.');
}

function loadQualification(repo:string, version:2|3|undefined, file:string|undefined) {
    if (version===undefined) {
        if(file) throw new Error('The single-file profile does not accept multi-file qualification.');
        return undefined;
    }
    if (!file) throw new Error('Multi-file execution requires --qualification with accepted live evidence.');
    const key=process.env.FRAMER_PLAN_APPROVAL_KEY;
    const receipt=verifyMultiQualification(readPrivateJson(privateDevelopPath(repo,file),4096),key,
        version===3?'typescript':'commonjs');
    return {receipt,key:key!};
}

function nativeProvider() {
    return new OllamaProvider({port:Number(process.env.FRAMER_OLLAMA_PORT ?? 11434),
        cloudDisabledAttested:process.env.FRAMER_OLLAMA_NO_CLOUD==='1'});
}

async function assertNativeModel(provider:OllamaProvider, profile:ReturnType<typeof loadNativeReview>['profile'], signal?:AbortSignal) {
    const models=await provider.discover(signal);
    if (!models.some(item=>item.model===profile.model && item.digest===profile.modelDigest)) {
        throw new Error('The exact reviewed local Ollama model is unavailable.');
    }
}

async function checkNativeAdmission(review:ReturnType<typeof loadNativeReview>, provider:OllamaProvider) {
    if (review.project) await assertChatLedgerReady();
    await assertNativeModel(provider,review.profile);
    await assertNativePodmanReady(review.profile.profileVersion===3,AbortSignal.timeout(10000));
    if (review.project) await assertNativeProjectCurrent(review.project,true);
    review.assertOriginal();
}

export async function developPreflight(root:string, bundleFile:string, options:BindingOptions & {qualification?:string}) {
    const review=loadNativeReview(root,bundleFile,options);
    loadQualification(review.repo,review.profile.profileVersion,options.qualification);
    await checkNativeAdmission(review,nativeProvider());
    console.log(JSON.stringify({status:'ready',sourceRevision:review.base.sha256,profileSha256:review.profile.profileSha256,
        modelDigest:review.profile.modelDigest,podmanImage:review.profile.profileVersion===3?typescriptPodmanImage:podmanImage,
        ...(review.project && {projectId:review.project.projectId,taskId:review.project.taskId,graphRevision:review.project.graphRevision})}));
}

export async function developApprove(root:string, bundleFile:string, options:BindingOptions & {
    output:string;confirmNative?:boolean;confirmProject?:boolean;qualification?:string;
}) {
    if(!options.confirmNative) throw new Error('Review the sealed plan and pass --confirm-native to authorize this fixed local profile.');
    const {repo,bundle,profile,project,assertOriginal}=loadNativeReview(root,bundleFile,options);
    const qualification=loadQualification(repo,profile.profileVersion,options.qualification);
    if(project) {
        if(!options.confirmProject) throw new Error('Explicit --confirm-project is required for the reviewed ChatLedger task.');
        await assertNativeProjectCurrent(project,true);
        assertOriginal();
    } else if(options.confirmProject) throw new Error('The reviewed task is local-only.');
    const output=privateDevelopPath(repo,options.output);
    assertUnconsumed(output+'.consumed');
    const approval=approvePlan(bundle,approvalBinding(output,options,qualification?.receipt.signature));
    writePrivate(output,canonicalJson(approval));
    console.log(JSON.stringify({status:'approved-for-native-review-mode',output,expiresAt:approval.expiresAt}));
}

function fullReviewDiff(file:string, before:string|null, after:string) {
    function lines(value:string, prefix:string) {
        if(value==='') return {count:0,rows:[]};
        const ends=value.endsWith('\n');
        const split=(ends?value.slice(0,-1):value).split('\n');
        const rows=split.map(line=>prefix+line);
        if(!ends) rows.push('\\ No newline at end of file');
        return {count:split.length,rows};
    }
    const old=lines(before ?? '','-'),next=lines(after,'+');
    const beforeName=/\s/.test(file) ? JSON.stringify('a/'+file) : 'a/'+file;
    const afterName=/\s/.test(file) ? JSON.stringify('b/'+file) : 'b/'+file;
    const creation=before===null ? [`diff --git ${beforeName} ${afterName}`,'new file mode 100644'] : [];
    if(before===null && !after) return [...creation,''].join('\n');
    return [...creation,'--- '+(before===null?'/dev/null':beforeName),'+++ '+afterName,
        `@@ -${old.count?1:0},${old.count} +${next.count?1:0},${next.count} @@`,...old.rows,...next.rows,''].join('\n');
}

async function assertStageProjectFresh(state:Record<string,unknown>) {
    const binding=reviewedNativeProject(state);
    if (binding?.schemaVersion===2) {
        await assertNativeProjectCurrent(binding,true);
        return {source:'chatledger' as const,projectId:binding.projectId,graphRevision:binding.graphRevision};
    }
    if (Object.hasOwn(state,'chatLedgerTaskContext')) throw new Error('Task-linked staging requires its reviewed ChatLedger binding.');
    if(!Object.hasOwn(state,'chatLedger') && !Object.hasOwn(state,'chatLedgerCheckpoint')) return undefined;
    const snapshot=parseChatLedgerSnapshot(state.chatLedger);
    const checkpoint=state.chatLedgerCheckpoint as {source?:string;projectId?:string;graphRevision?:string}|undefined;
    if(!checkpoint || checkpoint.source!=='chatledger' || checkpoint.projectId!==snapshot.project.id ||
        typeof checkpoint.graphRevision!=='string' || !digest.test(checkpoint.graphRevision)) {
        throw new Error('Project-linked staging requires an intact checkpoint. Prepare the selected project again.');
    }
    const verifyRevision=async()=>{
        const current=await readProjectRevision(snapshot.project.id,undefined,{verifyProject:true});
        if(current.revision!==checkpoint.graphRevision) throw new Error('The reviewed ChatLedger graph is stale. Prepare the selected project again.');
    };
    await verifyRevision();
    const current=await fetchChatLedgerContext(snapshot.project.id);
    if(canonicalJson([current.project,current.tasks])!==canonicalJson([snapshot.project,snapshot.tasks])) {
        throw new Error('The reviewed ChatLedger context is stale. Prepare the selected project again.');
    }
    await verifyRevision();
    return {source:'chatledger' as const,projectId:snapshot.project.id,graphRevision:checkpoint.graphRevision};
}

export async function developStage(root:string, bundleFile:string, options:BindingOptions & {edits:string;editsSha256:string;output:string}) {
    const repo=fs.realpathSync.native(root);
    const output=privateDevelopPath(repo,options.output);
    const temp=fs.realpathSync(os.tmpdir());
    privateDevelopPath(repo,path.join(temp,'framer-staging-check'));
    if(!digest.test(options.editsSha256)) throw new Error('Supply the exact edit file SHA-256 digest.');
    const bundle=readPrivateJson(privateDevelopPath(repo,bundleFile),reviewBundleLimit);
    const edits=readPrivateJson(privateDevelopPath(repo,options.edits),512*1024,options.editsSha256);
    const stage=prepareNativeStage(repo,bundle,options,edits);
    const projectContext=await assertStageProjectFresh(stage.projectState);
    const originals=new Map(stage.base.files.map(entry=>[entry.path,entry]));
    const diff=stage.changed.files.map(file=>{
        const before=originals.get(file.path);
        return fullReviewDiff(file.path,before?Buffer.from(before.contentBase64,'base64').toString('utf8'):null,
            Buffer.from(file.contentBase64,'base64').toString('utf8'));
    }).join('');
    fs.mkdirSync(output,{mode:0o700});
    const {workspace}=stage.materialize();
    try {
        if(projectContext) await assertStageProjectFresh(stage.projectState);
        stage.assertOriginal();
        const candidate=path.join(output,'candidate.json'),reviewDiff=path.join(output,'review.diff');
        writePrivate(reviewDiff,diff);
        writePrivate(candidate,canonicalJson({schemaVersion:2,sourceRevision:options.sourceRevision,packetSha256:options.packetSha256,
            proposalSha256:options.proposalSha256,editsSha256:options.editsSha256,revision:stage.revision,
            changes:stage.changes,changed:stage.changed,...(projectContext?{projectContext}:{})}));
        console.log(JSON.stringify({status:'staged',execution:'blocked-unqualified',workspace,candidate,diff:reviewDiff,
            revision:stage.revision,changes:stage.changes,originalUnchanged:true,modelCalls:0,testsRun:0,projectContext}));
    } catch(error) {
        const resolved=fs.realpathSync(workspace);
        if(resolved===workspace && path.dirname(resolved)===temp && path.basename(resolved).startsWith('framer-restore-')) {
            fs.rmSync(resolved,{recursive:true});
        }
        throw error;
    }
}

type NativeRunOptions=BindingOptions & {output:string;approval:string;qualification?:string};
type Attempt=BindingOptions & {
    schemaVersion:1;runId:string;directory:string;repo:string;started:number;profileSha256:string;restartOf:string|null;
    project?:NativeProjectBinding;
};
const runUuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const preAdmissionGraceMs=300000;
function optionalPrivateJson(file:string, maximum:number) {
    if(!fs.lstatSync(file,{throwIfNoEntry:false})) return undefined;
    const value=readPrivateJson(file,maximum);
    if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error('Invalid native run metadata.');
    return value as Record<string,unknown>;
}

type ArtifactIntegrityEntry = {
    name: string;
    status: 'valid' | 'missing' | 'corrupt' | 'tampered';
    bytes?: number;
    reason?: string;
};
type ReservationSummary = { total: number; podman: number };

function readPrivateText(file: string, maximum: number) {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1 || before.size > maximum ||
        (process.platform !== 'win32' && (before.mode & 0o077) !== 0)) {
        throw new Error('Expected a bounded ordinary private development artifact.');
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
            opened.size !== before.size) {
            throw new Error('Development artifact changed while opening it.');
        }
        const bytes = Buffer.alloc(before.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
            if (count === 0) break;
            offset += count;
        }
        const after = fs.fstatSync(fd), named = fs.lstatSync(file);
        if (offset !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
            !named.isFile() || named.nlink !== 1 || named.ino !== after.ino || named.dev !== after.dev) {
            throw new Error('Development artifact changed during read.');
        }
        return { bytes: bytes.subarray(0, offset), text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)) };
    } finally { fs.closeSync(fd); }
}

function readAttemptHeader(repo: string, directory: string) {
    const requested = privateDevelopPath(repo, directory);
    const info = fs.lstatSync(requested);
    if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
        throw new Error('Select an ordinary private native run directory.');
    }
    const output = fs.realpathSync.native(requested);
    const attemptFile = path.join(output, 'attempt.json');
    const value = optionalPrivateJson(attemptFile, 16384);
    if (!value) throw new Error('Native run attempt metadata is unavailable. Only persistent attempts can be inspected or restarted.');
    const attempt = value as Attempt;
    const now = Date.now();
    if (attempt.schemaVersion !== 1 || !runUuid.test(attempt.runId) || attempt.directory !== output ||
        typeof attempt.repo !== 'string' || !path.isAbsolute(attempt.repo) ||
        !Number.isSafeInteger(attempt.started) || attempt.started < 1 || attempt.started > now ||
        ![attempt.sourceRevision, attempt.packetSha256, attempt.proposalSha256, attempt.profileSha256].every(item => digest.test(item)) ||
        (attempt.restartOf !== null && !runUuid.test(attempt.restartOf))) throw new Error('Invalid native run attempt identity.');
    return { output, attempt, now, attemptBytes: fs.lstatSync(attemptFile).size };
}

function readRunLedger(dbFile: string, runId: string) {
    let lease: { owner: string | null; fence: number; expiresAt: number } | undefined;
    let lastEvent: { kind: string; eventId: string; evidenceSha256: string | null } | undefined;
    let candidateRevision: string | undefined;
    let reservations: ReservationSummary | undefined;
    const db = new Database(dbFile, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
        const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
        if (has('runtime_lease_v1')) {
            lease = db.prepare('SELECT owner,fence,expires_at AS expiresAt FROM runtime_lease_v1 WHERE run_id=?')
                .get(runId) as typeof lease;
        }
        if (has('runtime_fixture_event_v1')) {
            lastEvent = db.prepare('SELECT kind,event_id AS eventId,evidence_sha256 AS evidenceSha256 FROM runtime_fixture_event_v1 WHERE run_id=? ORDER BY sequence DESC LIMIT 1')
                .get(runId) as typeof lastEvent;
            const row = db.prepare("SELECT evidence_sha256 AS revision FROM runtime_fixture_event_v1 WHERE run_id=? AND kind='checkpoint' AND event_id LIKE 'candidate-%' ORDER BY sequence DESC LIMIT 1")
                .get(runId) as { revision: string } | undefined;
            candidateRevision = row?.revision;
        }
        if (has('runtime_budget_receipt_v1')) {
            const totalRow = db.prepare('SELECT COUNT(*) AS total FROM runtime_budget_receipt_v1 WHERE run_id=?').get(runId) as { total: number } | undefined;
            const podmanRow = db.prepare("SELECT COUNT(*) AS podman FROM runtime_budget_receipt_v1 WHERE run_id=? AND request_id LIKE 'podman-%'").get(runId) as { podman: number } | undefined;
            reservations = { total: totalRow?.total ?? 0, podman: podmanRow?.podman ?? 0 };
        }
    } finally { db.close(); }
    if (lease && ((lease.owner !== null && lease.owner !== 'native-podman-worker') || !Number.isSafeInteger(lease.fence) ||
        lease.fence < 1 || !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt < 0)) {
        throw new Error('Invalid native run lease.');
    }
    return { lease, lastEvent, candidateRevision, reservations };
}

function inspectDevelopmentAttempt(repo: string, directory: string) {
    const { output, attempt, now } = readAttemptHeader(repo, directory);
    const evidenceFile = path.join(output, 'evidence.json');
    const evidence = optionalPrivateJson(evidenceFile, 1024 * 1024);
    if (evidence && (evidence.runId !== attempt.runId || evidence.sourceRevision !== attempt.sourceRevision ||
        evidence.packetSha256 !== attempt.packetSha256 || evidence.proposalSha256 !== attempt.proposalSha256 ||
        typeof evidence.status !== 'string')) throw new Error('Native run evidence does not match its attempt.');
    const restart = optionalPrivateJson(path.join(output, 'restart.json'), 16384);
    if (restart && (typeof restart.runId !== 'string' || !runUuid.test(restart.runId) || typeof restart.output !== 'string' ||
        !path.isAbsolute(restart.output))) throw new Error('Invalid native run restart claim.');
    const dbFile = path.join(output, 'run.sqlite');
    const dbInfo = fs.lstatSync(dbFile, { throwIfNoEntry: false });
    let lease: { owner: string | null; fence: number; expiresAt: number } | undefined;
    let lastEvent: { kind: string; eventId: string; evidenceSha256: string | null } | undefined;
    let candidateRevision: string | undefined;
    if (dbInfo) {
        if (!dbInfo.isFile() || dbInfo.nlink !== 1) throw new Error('Invalid native run ledger.');
        ({ lease, lastEvent, candidateRevision } = readRunLedger(dbFile, attempt.runId));
    }
    const eligibleAt = lease?.owner ? lease.expiresAt : attempt.started + preAdmissionGraceMs;
    const terminal = lastEvent?.kind === 'completed' || lastEvent?.kind === 'failed' || lastEvent?.kind === 'cancelled';
    const status = evidence || terminal ? 'terminal' : restart ? 'superseded' :
        now < eligibleAt ? (lease?.owner ? 'active' : 'preparing') : 'interrupted';
    return { attempt, status, stage: lastEvent?.eventId ?? 'pre-admission', eligibleAt, lease, lastEvent, candidateRevision,
        outcome: evidence?.status ?? (terminal ? lastEvent?.kind : undefined), evidence: evidence ? evidenceFile : undefined,
        candidate: evidence?.status === 'verified-candidate' ? path.join(output, 'candidate.json') : undefined,
        diff: evidence?.status === 'verified-candidate' ? path.join(output, 'review.diff') : undefined,
        restart, retainedEvidence: evidence };
}

const traceOutcomes = new Set(['observed','rejected','failed']);
const traceOperations = new Set(['model','list','search','read','replace','create','test','finish','verify']);
const checkPhases = new Set(['baseline','candidate','independent']);
const diagnosticReasons = new Set([
    'verified-candidate','baseline-already-passes','no-progress','step-limit','failed','cancelled','original-changed',
    'run-failed','invalid-action','model-envelope','repeat','check-already-run','no-changes','read-required',
    'anchor-mismatch','workspace-rejected','check-failed','ineligible-revision','budget-denied','authorization-denied',
    'deadline','operation-failed',
]);
const traceReason = (value:unknown) => typeof value==='string' && diagnosticReasons.has(value) ? value : undefined;

function runDiagnostics(evidence:Record<string,unknown>|undefined, reservations?:ReservationSummary) {
    const reservedOperations = Array.isArray(evidence?.receipts) ? evidence.receipts.length : reservations?.total;
    const reservedPodmanInvocations = Array.isArray(evidence?.receipts)
        ? evidence.receipts.filter(row => row && typeof row === 'object' && typeof (row as { requestId?: unknown }).requestId === 'string' &&
            (row as { requestId: string }).requestId.startsWith('podman-')).length
        : reservations?.podman;
    if (!evidence) {
        return reservations ? {
            reservedOperations,
            reservationVsExecution: {
                reservedOperations: reservations.total,
                reservedPodmanInvocations: reservations.podman,
                executedModelResponses: 0,
                executedActions: 0,
                executedChecks: 0,
            },
        } : undefined;
    }
    const trace = evidence.actionTrace as Partial<CodingLoopTrace>|undefined;
    const entries = Array.isArray(trace?.entries) ? trace.entries.slice(0,96) : [];
    const actions = entries.flatMap(entry=>{
        if (!entry || !Number.isSafeInteger(entry.step) || entry.step < -4 || entry.step > 24 ||
            !traceOperations.has(entry.operation) || !traceOutcomes.has(entry.outcome)) return [];
        return [{step:entry.step,operation:entry.operation,outcome:entry.outcome,reason:traceReason(entry.reason)}];
    });
    const checksRaw = Array.isArray(evidence.checks) ? evidence.checks.slice(0, 64) : [];
    const checks = checksRaw.flatMap(entry => {
        if (!entry || typeof entry !== 'object') return [];
        const row = entry as { phase?: unknown; revision?: unknown; passed?: unknown };
        if (typeof row.phase !== 'string' || !checkPhases.has(row.phase) ||
            typeof row.revision !== 'string' || !digest.test(row.revision) ||
            typeof row.passed !== 'boolean') return [];
        return [{ phase: row.phase as 'baseline' | 'candidate' | 'independent', revision: row.revision, passed: row.passed }];
    });
    const phaseSummary = (phase: 'baseline' | 'candidate' | 'independent') => {
        const items = checks.filter(item => item.phase === phase);
        const passed = items.filter(item => item.passed).length;
        return { total: items.length, passed, failed: items.length - passed };
    };
    const modelResponses = entries.filter(entry=>entry?.operation==='model' && entry.outcome==='observed');
    const reported = (value:number|undefined, maximum:number): value is number =>
        typeof value==='number' && Number.isSafeInteger(value) && value>=0 && value<=maximum;
    const input = modelResponses.map(entry=>entry.usage?.inputTokens).filter(value=>reported(value,16384));
    const output = modelResponses.map(entry=>entry.usage?.outputTokens).filter(value=>reported(value,2048));
    const usage = (counts:number[])=>({reports:counts.length,tokens:counts.reduce((sum,count)=>sum+count,0)});
    const terminal = trace?.terminal;
    const step = terminal && Number.isSafeInteger(terminal.step) && terminal.step>=-4 && terminal.step<=24 ? terminal.step : undefined;
    return {reason:traceReason(evidence.terminalReason),loopReason:traceReason(terminal?.reason),step,
        traceEntries:actions.length,traceTruncated:trace?.truncated===true || entries.length < (trace?.entries?.length ?? 0),
        lastActions:actions.slice(-5),checks,
        checkSummary:{baseline:phaseSummary('baseline'),candidate:phaseSummary('candidate'),independent:phaseSummary('independent')},
        reportedUsage:{modelResponses:modelResponses.length,input:usage(input),output:usage(output)},
        reservedOperations,
        reservationVsExecution:{
            reservedOperations: reservedOperations ?? 0,
            reservedPodmanInvocations: reservedPodmanInvocations ?? 0,
            executedModelResponses: modelResponses.length,
            executedActions: actions.length,
            executedChecks: checks.length,
        }};
}

function inspectJsonArtifact(
    file: string,
    name: string,
    maximum: number,
    validate: (value: Record<string, unknown>, rawBytes: Buffer) => string | undefined,
): { entry: ArtifactIntegrityEntry; value?: Record<string, unknown>; rawBytes?: Buffer } {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return { entry: { name, status: 'missing' } };
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
        return { entry: { name, status: 'tampered', bytes: info.size, reason: 'non-regular-file' } };
    }
    if (info.size > maximum) {
        return { entry: { name, status: 'corrupt', bytes: info.size, reason: 'oversized' } };
    }
    let rawBytes: Buffer;
    let parsed: unknown;
    try {
        const read = readPrivateText(file, maximum);
        rawBytes = read.bytes;
        parsed = JSON.parse(read.text);
    } catch {
        return { entry: { name, status: 'corrupt', bytes: info.size, reason: 'invalid-json' } };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { entry: { name, status: 'corrupt', bytes: info.size, reason: 'invalid-structure' } };
    }
    const record = parsed as Record<string, unknown>;
    const mismatch = validate(record, rawBytes);
    if (mismatch) {
        return { entry: { name, status: 'tampered', bytes: info.size, reason: mismatch } };
    }
    return { entry: { name, status: 'valid', bytes: info.size }, value: record, rawBytes };
}

export function developInspect(root:string, directory:string) {
    const repo=fs.realpathSync.native(root);
    const {output,attempt,now,attemptBytes}=readAttemptHeader(repo,directory);
    const integrity:ArtifactIntegrityEntry[]=[{name:'attempt.json',status:'valid',bytes:attemptBytes}];

    const started=inspectJsonArtifact(path.join(output,'started.json'),'started.json',16384,row=>{
        if (row.runId!==attempt.runId || row.sourceRevision!==attempt.sourceRevision ||
            row.packetSha256!==attempt.packetSha256 || row.proposalSha256!==attempt.proposalSha256) return 'run-mismatch';
    });
    integrity.push(started.entry);

    const dbFile=path.join(output,'run.sqlite');
    const dbInfo=fs.lstatSync(dbFile,{throwIfNoEntry:false});
    let lease:{owner:string|null;fence:number;expiresAt:number}|undefined;
    let lastEvent:{kind:string;eventId:string;evidenceSha256:string|null}|undefined;
    let candidateRevision:string|undefined;
    let reservations:ReservationSummary|undefined;
    if (!dbInfo) {
        integrity.push({name:'run.sqlite',status:'missing'});
    } else if (!dbInfo.isFile() || dbInfo.nlink!==1) {
        integrity.push({name:'run.sqlite',status:'tampered',bytes:dbInfo.size,reason:'non-regular-file'});
    } else {
        try {
            ({lease,lastEvent,candidateRevision,reservations}=readRunLedger(dbFile,attempt.runId));
            integrity.push({name:'run.sqlite',status:'valid',bytes:dbInfo.size});
        } catch {
            integrity.push({name:'run.sqlite',status:'corrupt',bytes:dbInfo.size,reason:'invalid-ledger'});
        }
    }

    const evidenceFile=path.join(output,'evidence.json');
    const evidenceResult=inspectJsonArtifact(evidenceFile,'evidence.json',1024*1024,row=>{
        if (row.runId!==attempt.runId || row.sourceRevision!==attempt.sourceRevision ||
            row.packetSha256!==attempt.packetSha256 || row.proposalSha256!==attempt.proposalSha256 ||
            typeof row.status!=='string') return 'run-mismatch';
    });
    integrity.push(evidenceResult.entry);
    const retainedEvidence=evidenceResult.value;

    const candidateResult=inspectJsonArtifact(path.join(output,'candidate.json'),'candidate.json',reviewBundleLimit,row=>{
        const expectedRev=retainedEvidence && typeof retainedEvidence.revision==='string' && digest.test(retainedEvidence.revision)
            ? retainedEvidence.revision : undefined;
        if (row.schemaVersion===2) {
            if (row.sourceRevision!==attempt.sourceRevision || row.packetSha256!==attempt.packetSha256 ||
                row.proposalSha256!==attempt.proposalSha256 || typeof row.revision!=='string' || !digest.test(row.revision)) return 'run-mismatch';
        } else if (row.baseSha256!==attempt.sourceRevision || typeof row.revision!=='string' || !digest.test(row.revision)) {
            return 'run-mismatch';
        }
        if (expectedRev && row.revision!==expectedRev) return 'revision-mismatch';
    });
    integrity.push(candidateResult.entry);

    const diffFile=path.join(output,'review.diff');
    const diffInfo=fs.lstatSync(diffFile,{throwIfNoEntry:false});
    let diffEntry:ArtifactIntegrityEntry;
    if (!diffInfo) diffEntry={name:'review.diff',status:'missing'};
    else if (!diffInfo.isFile() || diffInfo.nlink!==1 || (process.platform!=='win32' && (diffInfo.mode & 0o077)!==0)) {
        diffEntry={name:'review.diff',status:'tampered',bytes:diffInfo.size,reason:'non-regular-file'};
    } else if (diffInfo.size>reviewBundleLimit) {
        diffEntry={name:'review.diff',status:'corrupt',bytes:diffInfo.size,reason:'oversized'};
    } else {
        try {
            readPrivateText(diffFile,reviewBundleLimit);
            diffEntry={name:'review.diff',status:'valid',bytes:diffInfo.size};
        } catch {
            diffEntry={name:'review.diff',status:'corrupt',bytes:diffInfo.size,reason:'invalid-utf8'};
        }
    }
    integrity.push(diffEntry);

    const restartResult=inspectJsonArtifact(path.join(output,'restart.json'),'restart.json',16384,row=>{
        if (typeof row.runId!=='string' || !runUuid.test(row.runId) || typeof row.output!=='string' ||
            !path.isAbsolute(row.output)) return 'invalid-restart-claim';
    });
    integrity.push(restartResult.entry);
    const restart=restartResult.value;

    const candidateDigest=candidateResult.rawBytes ? nativeDigest(candidateResult.rawBytes) : undefined;
    const intentResult=inspectJsonArtifact(path.join(output,'project-intent.json'),'project-intent.json',16384,row=>{
        const key=process.env.FRAMER_PLAN_APPROVAL_KEY;
        if (key && digest.test(key)) {
            try {
                const verified=verifyNativeProjectPublication(row,key);
                if (verified.evidence.runId!==attempt.runId || verified.evidence.sourceSha256!==attempt.sourceRevision ||
                    !attempt.project || canonicalJson(verified.binding)!==canonicalJson(attempt.project)) return 'run-mismatch';
                if (candidateDigest && verified.evidence.artifactSha256!==candidateDigest) return 'artifact-digest-mismatch';
                return undefined;
            } catch {
                return 'invalid-signature';
            }
        }
        const ev=row.evidence as Record<string,unknown>|undefined;
        const binding=row.binding as Record<string,unknown>|undefined;
        if (row.schemaVersion!==1 || !ev || typeof ev!=='object' || !binding || typeof binding!=='object' ||
            ev.runId!==attempt.runId || ev.sourceSha256!==attempt.sourceRevision || ev.outcome!=='completed' ||
            typeof ev.artifactSha256!=='string' || !digest.test(ev.artifactSha256) ||
            !attempt.project || canonicalJson(binding)!==canonicalJson(attempt.project)) return 'run-mismatch';
        if (candidateDigest && ev.artifactSha256!==candidateDigest) return 'artifact-digest-mismatch';
    });
    integrity.push(intentResult.entry);

    const intentEvidence=intentResult.value?.evidence as {artifactSha256?:string}|undefined;
    const receiptResult=inspectJsonArtifact(path.join(output,'project-receipt.json'),'project-receipt.json',16384,row=>{
        if (row.runId!==attempt.runId || row.mode!=='managed-local-verified' ||
            !attempt.project || row.checkpointRevision!==attempt.project.graphRevision ||
            row.reviewContextRevision!==(attempt.project.schemaVersion===2 ? attempt.project.reviewContextRevision : undefined) ||
            row.reviewContextAlgorithm!==(attempt.project.schemaVersion===2 ? attempt.project.reviewContextAlgorithm : undefined) ||
            typeof row.createdAt!=='string' || !Number.isFinite(Date.parse(row.createdAt))) return 'run-mismatch';
        if (intentEvidence?.artifactSha256 && row.artifactSha256!==intentEvidence.artifactSha256) return 'artifact-digest-mismatch';
    });
    integrity.push(receiptResult.entry);
    const terminalPublication=inspectJsonArtifact(path.join(output,'project-delivery-block.json'),'project-delivery-block.json',4096,row=>{
        if (row.runId!==attempt.runId || !attempt.project ||
            !['stale','incompatible','conflict','scope','contract'].includes(String(row.reason))) return 'run-mismatch';
    });
    integrity.push(terminalPublication.entry);

    const eligibleAt=lease?.owner ? lease.expiresAt : attempt.started+preAdmissionGraceMs;
    const terminal=lastEvent?.kind==='completed' || lastEvent?.kind==='failed' || lastEvent?.kind==='cancelled';
    const status=evidenceResult.entry.status!=='missing' || terminal ? 'terminal' : restart ? 'superseded' :
        now<eligibleAt ? (lease?.owner?'active':'preparing') : 'interrupted';
    const outcome=retainedEvidence?.status ?? (terminal?lastEvent?.kind:undefined);
    const artifacts=integrity.filter(item=>item.status!=='missing' && item.bytes!==undefined).map(item=>({name:item.name,bytes:item.bytes!}));
    const valid=(name:string)=>integrity.some(item=>item.name===name && item.status==='valid');
    const sameCheckout=attempt.repo===repo;
    const nextLegalActions:string[]=[];
    if (status==='active' || status==='preparing') nextLegalActions.push('wait');
    if (status==='interrupted' && sameCheckout) nextLegalActions.push('restart-with-fresh-approval');
    if (status==='superseded') nextLegalActions.push('inspect-replacement-attempt');
    if (valid('evidence.json')) nextLegalActions.push('inspect-evidence');
    if (outcome==='verified-candidate') {
        if (valid('candidate.json') && valid('review.diff')) nextLegalActions.push('review-candidate-diff');
        if (valid('project-receipt.json')) nextLegalActions.push('inspect-publication-receipt');
        else if (sameCheckout && attempt.project && valid('project-intent.json') && valid('candidate.json') &&
            receiptResult.entry.status==='missing' && terminalPublication.entry.status==='missing') {
            nextLegalActions.push('inspect-pending-publication-intent');
        }
    } else if (status==='terminal') nextLegalActions.push('prepare-fresh-review');
    const restartEligibility={
        eligible:status==='interrupted' && sameCheckout,
        eligibleAt,
        reason:sameCheckout?status:'different-checkout',
    };
    const publication=attempt.project || intentResult.entry.status!=='missing' || receiptResult.entry.status!=='missing' ? {
        required:Boolean(attempt.project),
        pendingIntent:intentResult.entry.status==='valid' && receiptResult.entry.status==='missing' && terminalPublication.entry.status==='missing',
        ...(terminalPublication.entry.status==='valid' && receiptResult.entry.status==='missing' ? {blocked:terminalPublication.value?.reason}:{}),
        intentStatus:intentResult.entry.status,
        receiptStatus:receiptResult.entry.status,
        checkpointRevision:attempt.project?.graphRevision,
        ...(typeof receiptResult.value?.createdAt==='string' ? {createdAt:receiptResult.value.createdAt} : {}),
    } : undefined;
    console.log(JSON.stringify({
        attempt,status,stage:lastEvent?.eventId ?? 'pre-admission',eligibleAt,lease,lastEvent,candidateRevision,
        outcome,
        evidence:valid('evidence.json')?evidenceFile:undefined,
        candidate:outcome==='verified-candidate' && valid('candidate.json')?path.join(output,'candidate.json'):undefined,
        diff:outcome==='verified-candidate' && valid('review.diff')?diffFile:undefined,
        restart,
        diagnostics:runDiagnostics(retainedEvidence,reservations),
        artifacts,
        artifactIntegrity:integrity,
        restartEligibility,
        ...(publication?{publication}:{}),
        nextLegalActions,
    },null,2));
}

function requireInterrupted(repo:string, prior:string, options:BindingOptions, profileSha256:string, approvedAt:number) {
    const session=inspectDevelopmentAttempt(repo,prior);
    const {attempt,status,eligibleAt}=session;
    if(status!=='interrupted') throw new Error(`Native attempt is ${status}; only an interrupted attempt can restart.`);
    if(attempt.repo!==repo || attempt.sourceRevision!==options.sourceRevision || attempt.packetSha256!==options.packetSha256 ||
        attempt.proposalSha256!==options.proposalSha256 || attempt.profileSha256!==profileSha256) {
        throw new Error('Restart requires the exact prior checkout, source, packet, proposal and profile.');
    }
    if(approvedAt<eligibleAt) throw new Error('Restart requires a fresh approval issued after the prior attempt became interrupted.');
    return attempt;
}

export function developRestart(root:string, prior:string, bundleFile:string, options:NativeRunOptions) {
    return developRun(root,bundleFile,options,prior);
}

export async function developRun(root:string, bundleFile:string, options:NativeRunOptions, prior?:string) {
    const review=loadNativeReview(root,bundleFile,options);
    const {repo,base,bundle,profile,assertOriginal,project}=review;
    const qualification=loadQualification(repo,profile.profileVersion,options.qualification);
    const approvalFile=privateDevelopPath(repo,options.approval);
    const approval=readPrivateJson(approvalFile,4096);
    const binding=approvalBinding(approvalFile,options,qualification?.receipt.signature);
    const approved=verifyPlanApproval(bundle,approval,binding);
    if (qualification && approved.issuedAt<qualification.receipt.acceptedAt) {
        throw new Error('Multi-file task approval must follow accepted qualification.');
    }
    assertUnconsumed(approvalFile+'.consumed');
    const interrupted=prior===undefined?undefined:requireInterrupted(repo,prior,options,profile.profileSha256,approved.issuedAt);
    const provider=nativeProvider();
    await checkNativeAdmission(review,provider);
    verifyPlanApproval(bundle,approval,binding);
    assertUnconsumed(approvalFile+'.consumed');
    const destination=privateDevelopPath(repo,options.output);
    fs.mkdirSync(destination,{mode:0o700});
    const output=fs.realpathSync.native(destination);
    const evidence=path.join(output,'evidence.json'), started=Date.now();
    const runId=randomUUID();
    const attempt:Attempt={schemaVersion:1,runId,directory:output,repo,started,profileSha256:profile.profileSha256,
        sourceRevision:base.sha256,packetSha256:options.packetSha256,proposalSha256:options.proposalSha256,
        restartOf:interrupted?.runId ?? null,...(project?{project}:{})};
    writePrivate(path.join(output,'attempt.json'),canonicalJson(attempt));
    const assertAdmissionWindow=()=>{
        if(Date.now()>=started+preAdmissionGraceMs || fs.lstatSync(path.join(output,'restart.json'),{throwIfNoEntry:false})) {
            throw new Error('Native run attempt expired or was superseded before dispatch.');
        }
    };
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    const checks:{phase:string;revision:string;passed:boolean;feedback:string}[]=[];
    let actionTrace:CodingLoopTrace|undefined;
    let db:Database.Database|undefined;
    let status='failed',error:string|undefined,revision:string|undefined;
    let candidate:string|undefined,diff:string|undefined,result:Awaited<ReturnType<typeof runNativePodmanDevelopment>>|undefined;
    let originalUnchanged=false;
    process.once('SIGINT',cancel);
    try {
        await assertNativeModel(provider,profile,controller.signal);
        assertOriginal();
        verifyPlanApproval(bundle,approval,binding);
        assertAdmissionWindow();
        if(interrupted && prior!==undefined && requireInterrupted(repo,prior,options,profile.profileSha256,approved.issuedAt).runId!==interrupted.runId) {
            throw new Error('Prior run attempt identity changed before restart.');
        }
        writePrivate(approvalFile+'.consumed',canonicalJson({output,started,runId}));
        if(interrupted) writePrivate(path.join(interrupted.directory,'restart.json'),canonicalJson({runId,output}));
        db=new Database(path.join(output,'run.sqlite'));
        result=await runNativePodmanDevelopment({db,base,bundle,approval,approvalKey:binding.approvalKey,runId,
            authorizationKey:randomBytes(32).toString('hex'),provider,signal:controller.signal,qualification,project,
            expectedPacketSha256:options.packetSha256,expectedProposalSha256:options.proposalSha256,
            onStarted:()=>{
                assertAdmissionWindow();
                if(qualification) assertOriginal();
                writePrivate(path.join(output,'started.json'),canonicalJson({runId,started,
                    sourceRevision:base.sha256,packetSha256:options.packetSha256,proposalSha256:options.proposalSha256}));
            },
            onCheck:check=>checks.push(check),
            onTrace:trace=>{actionTrace=trace;}});
        assertOriginal();
        if(result.status==='verified-candidate') {
            revision=result.revision;
            const candidatePath=path.join(output,'candidate.json'),diffPath=path.join(output,'review.diff');
            const multi=profile.profileVersion!==undefined;
            writePrivate(candidatePath,canonicalJson(multi ?
                {schemaVersion:2,sourceRevision:base.sha256,packetSha256:options.packetSha256,proposalSha256:options.proposalSha256,
                    revision,changed:result.replacement,changes:result.changes} :
                {baseSha256:base.sha256,revision,replacement:result.replacement,changes:result.changes}));
            writePrivate(diffPath,result.replacement.files.map(file=>{
                const old=base.files.find(entry=>entry.path===file.path);
                return fullReviewDiff(file.path,old?Buffer.from(old.contentBase64,'base64').toString('utf8'):null,
                    Buffer.from(file.contentBase64,'base64').toString('utf8'));
            }).join(''));
            candidate=candidatePath;
            diff=diffPath;
        }
        status=result.status;
    } catch(failure) {
        error=failure instanceof Error ? failure.message : 'Native development failed.';
    } finally {
        process.removeListener('SIGINT',cancel);
        try {assertOriginal();originalUnchanged=true;} catch {originalUnchanged=false;}
        if(!originalUnchanged) {
            status='failed';
            error='Reviewed source or protected tests changed during the run.';
            candidate=diff=revision=undefined;
        }
        const ledger=db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_budget_receipt_v1'").get();
        const receipts=ledger ? (db!.prepare('SELECT request_id AS requestId, maximum FROM runtime_budget_receipt_v1 WHERE run_id=? ORDER BY request_id')
            .all(runId) as {requestId:string;maximum:string}[]).map(row=>({...row,maximum:JSON.parse(row.maximum)})) : [];
        db?.close();
        const projectIntent=project && status==='verified-candidate' && candidate && revision ? path.join(output,'project-intent.json'):undefined;
        if (projectIntent && project && candidate && revision) {
            const intent=sealNativeProjectPublication(project,{runId,outcome:'completed',checkpointRevision:project.graphRevision,
                artifactSha256:nativeDigest(fs.readFileSync(candidate)),sourceSha256:base.sha256,candidateSha256:revision,
                testSha256:nativeDigest(canonicalJson([profile.profileSha256,profile.candidateSpecSha256,profile.independentSpecSha256]))},
                process.env.FRAMER_PLAN_APPROVAL_KEY);
            writePrivate(projectIntent,canonicalJson(intent));
        }
        const summary={schemaVersion:1,status,runId,checks,revision,candidate,diff,error,originalUnchanged,evidence,
            sourceRevision:base.sha256,packetSha256:options.packetSha256,proposalSha256:options.proposalSha256,
            profile,project,projectIntent,podmanImage:profile.profileVersion===3?typescriptPodmanImage:podmanImage,elapsedMs:Date.now()-started};
        const pending=evidence+'.pending';
        const loopReason=actionTrace?.terminal.reason;
        const loopFailure=!result && loopReason && loopReason!=='verified-candidate' &&
            loopReason!=='no-progress' && loopReason!=='step-limit' ? loopReason : undefined;
        const terminalReason=!originalUnchanged?'original-changed':status!=='failed'?status:
            controller.signal.aborted?'cancelled':loopFailure ?? 'run-failed';
        writePrivate(pending,JSON.stringify({...summary,receipts,resultStatus:result?.status,terminalReason,actionTrace},null,2));
        fs.renameSync(pending,evidence);
        console.log(JSON.stringify(summary));
    }
    if(status!=='verified-candidate') process.exitCode=1;
}

function requireVerifiedPublicationContract():void {
    throw new Error('ChatLedger publication is held pending explicit owner activation of the qualified pairing.');
}

export async function developPublish(root:string, directory:string, options:{confirmProjectEvidence?:boolean}) {
    if (!options.confirmProjectEvidence) throw new Error('Explicit --confirm-project-evidence is required to publish reviewed evidence.');
    requireVerifiedPublicationContract();
    const repo=fs.realpathSync.native(root);
    const session=inspectDevelopmentAttempt(repo,directory);
    if (session.attempt.repo!==repo || session.outcome!=='verified-candidate' || !session.candidate || !session.attempt.project) {
        throw new Error('Only a verified project-linked run from this disposable checkout can publish evidence.');
    }
    const intent=readPrivateJson(path.join(session.attempt.directory,'project-intent.json'),16384);
    const {binding,evidence}=verifyNativeProjectPublication(intent,process.env.FRAMER_PLAN_APPROVAL_KEY);
    if (evidence.runId!==session.attempt.runId || evidence.sourceSha256!==session.attempt.sourceRevision ||
        canonicalJson(binding)!==canonicalJson(session.attempt.project)) throw new Error('Publication intent belongs to another run or project.');
    readPrivateJson(session.candidate,reviewBundleLimit,evidence.artifactSha256);
    const file=path.join(session.attempt.directory,'project-receipt.json');
    const blocked=path.join(session.attempt.directory,'project-delivery-block.json');
    if (optionalPrivateJson(blocked,4096)) throw new Error('The original publication was blocked and requires review.');
    const receipt=await deliverNativeProjectEvidence(binding,evidence).catch((error:unknown)=>{
        if (error instanceof ChatLedgerEvidenceError && error.disposition!=='retryable') {
            try {writePrivate(blocked,canonicalJson({runId:evidence.runId,reason:error.disposition}));}
            catch (writeError) {if ((writeError as NodeJS.ErrnoException).code!=='EEXIST') throw writeError;}
        }
        throw error;
    });
    const payload=canonicalJson(receipt);
    const existing=optionalPrivateJson(file,16384);
    if (existing) {
        if (canonicalJson(existing)!==payload) throw new Error('The stored publication receipt differs from the ChatLedger reply.');
    } else {
        // Concurrent publishers replay the same immutable server receipt.
        const pending=file+'.'+randomUUID()+'.pending';
        writePrivate(pending,payload);
        try {fs.renameSync(pending,file);}
        finally {
            if (fs.lstatSync(pending,{throwIfNoEntry:false})) fs.unlinkSync(pending);
        }
    }
    console.log(JSON.stringify({status:'published',projectId:binding.projectId,taskId:binding.taskId,receipt:file,runId:evidence.runId}));
}
