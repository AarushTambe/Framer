import {createInterface} from 'node:readline/promises';
import {createHash} from 'node:crypto';
import {assertChatLedgerReady, configuredChatLedgerOrigin, fetchChatLedgerTaskContext, listChatLedgerProjects,
    listChatLedgerProjectTasks, readChatLedgerActivity, readChatLedgerCapabilities, readChatLedgerReconciliation,
    recordChatLedgerDecision} from '../../core/state/chatledger-live';
import {assertChatLedgerRepositoryScope,noteChatLedgerSync,readChatLedgerAssociation,saveChatLedgerAssociation} from '../../core/state/chatledger-binding';

const label=(value:string)=>value.replace(/[\x00-\x1f\x7f-\x9f]/g,' ').slice(0,180);

async function choose<T>(name:string,list:readonly T[],selected:string|undefined,describe:(item:T)=>string) {
    if (!list.length) throw new Error(`The scoped ChatLedger ${name} page is empty.`);
    process.stderr.write(list.map((item,index)=>`${index+1}. ${label(describe(item))}\n`).join(''));
    let answer=selected;
    if (answer===undefined) {
        const terminal=createInterface({input:process.stdin,output:process.stderr,terminal:process.stderr.isTTY});
        try {answer=await terminal.question(`Select a ${name} by number: `);}
        finally {terminal.close();}
    }
    const index=Number(answer)-1;
    if (!/^[1-9]\d*$/.test(answer.trim()) || !Number.isSafeInteger(index) || index<0 || index>=list.length) {
        throw new Error(`Choose a displayed ChatLedger ${name} number.`);
    }
    return list[index];
}

export async function developLink(root:string,options:{changeProject?:boolean;projectNumber?:string;taskNumber?:string;
    projectOffset?:string;taskOffset?:string}) {
    const origin=configuredChatLedgerOrigin();
    await assertChatLedgerReady();
    const capabilities=await readChatLedgerCapabilities();
    const previous=readChatLedgerAssociation(root);
    if (previous && previous.origin!==origin && !options.changeProject) {
        throw new Error('ChatLedger origin differs from the saved association. Select a new project explicitly.');
    }
    let projectId:string;
    if (!previous || options.changeProject) {
        const page=await listChatLedgerProjects(50,Number(options.projectOffset??0));
        if (page.nextOffset!==null) process.stderr.write(`More projects are available with --project-offset ${page.nextOffset}.\n`);
        const project=await choose('project',page.items,options.projectNumber,item=>item.name);
        projectId=project.id;
    } else {
        if (options.projectNumber!==undefined || options.projectOffset!==undefined) throw new Error('Use --change-project to select a different project.');
        projectId=previous.projectId;
    }
    const page=await listChatLedgerProjectTasks(projectId,50,Number(options.taskOffset??0));
    if (page.nextOffset!==null) process.stderr.write(`More tasks are available with --task-offset ${page.nextOffset}.\n`);
    const task=await choose('task',page.items,options.taskNumber,item=>`${item.title} [${item.status}]`);
    const context=await fetchChatLedgerTaskContext(projectId,task.id);
    const repositories=[...new Set(context.repositoryLinks.map(link=>link.repositoryId))];
    const saved=previous?.origin===origin && previous.projectId===projectId ? previous:undefined;
    const selectedRepository=saved?.repositoryObserved ? saved.repositoryId :
        repositories.length===1 && !context.omissions.repositoryLinksTruncated?repositories[0]:saved?.repositoryId;
    if (((repositories.length>0 || saved?.repositoryObserved) && (!selectedRepository || !repositories.includes(selectedRepository))) ||
        (context.omissions.repositoryLinksTruncated && !selectedRepository)) {
        throw new Error('This task does not identify a repository selection for the saved workspace.');
    }
    const association=saveChatLedgerAssociation(root,{origin,projectId,taskId:task.id,repositoryId:selectedRepository,
        repositoryObserved:!!selectedRepository && repositories.includes(selectedRepository)});
    console.log(JSON.stringify({status:'linked',apiVersion:capabilities.apiVersion,revisionAlgorithm:capabilities.revisionAlgorithm,
        project:context.project,task:context.task,blockers:context.blockers,lastSync:association.lastSync,
        repositoryScope:association.repositoryObserved?'observed':'workspace-only',
        control:`${origin}/framer/control`}));
}

export async function developLinkStatus(root:string,options:{activity?:boolean;cursor?:string;reconciliation?:boolean;reconciliationOffset?:string}) {
    const association=readChatLedgerAssociation(root);
    if (!association) {console.log(JSON.stringify({status:'standalone'}));return;}
    try {
        if (configuredChatLedgerOrigin()!==association.origin) throw new Error('ChatLedger origin differs from the saved association.');
        await assertChatLedgerReady();
        const capabilities=await readChatLedgerCapabilities();
        const context=await fetchChatLedgerTaskContext(association.projectId,association.taskId);
        assertChatLedgerRepositoryScope(association,context.repositoryLinks);
        const activity=options.activity || options.cursor!==undefined
            ? await readChatLedgerActivity(association.projectId,{taskId:association.taskId,cursor:options.cursor}) : undefined;
        const showReconciliation=options.reconciliation || options.reconciliationOffset!==undefined;
        const selection=showReconciliation && context.repositoryLinks.find(link=>link.repositoryId===association.repositoryId);
        const reconciliation=selection ? await readChatLedgerReconciliation(association.projectId,association.repositoryId,
            selection.selectionId,Number(options.reconciliationOffset??0)) : showReconciliation?{status:'no-task-observation'}:undefined;
        const lastSync=noteChatLedgerSync(root,association);
        console.log(JSON.stringify({status:'connected',apiVersion:capabilities.apiVersion,revisionAlgorithm:capabilities.revisionAlgorithm,
            project:context.project,task:context.task,blockers:context.blockers,omissions:context.omissions,lastSync,publication:'held',
            repositoryScope:association.repositoryObserved?'observed':'workspace-only',
            ...(activity?{activity:{nextCursor:activity.nextCursor,items:activity.items.map(
                ({id,eventType,occurredAt})=>({id,eventType,occurredAt}))}}:{}),
            ...(reconciliation?{reconciliation}:{}),
            control:`${association.origin}/framer/control`}));
    } catch (error) {
        console.log(JSON.stringify({status:'linked-unavailable',lastSync:association.lastSync,publication:'held',
            reason:error instanceof Error?error.message:'ChatLedger connection unavailable.'}));
        process.exitCode=1;
    }
}

export async function developRecordDecision(root:string,title:string,options:{rationale?:string;details?:string;confirmDecision?:boolean}) {
    if (!options.confirmDecision) throw new Error('Explicit --confirm-decision is required to record this task decision.');
    const association=readChatLedgerAssociation(root);
    if (!association || configuredChatLedgerOrigin()!==association.origin) throw new Error('Select the authorized ChatLedger project and task with develop link.');
    const input={title:title.trim(),rationale:options.rationale??null,details:options.details??null};
    if (!input.title.length || input.title.length>240 || (input.rationale?.length??0)>2000 || (input.details?.length??0)>2000 ||
        Buffer.byteLength(JSON.stringify(input))>7500) throw new Error('Provide a bounded ChatLedger decision title, rationale and details.');
    await assertChatLedgerReady();
    if (!(await readChatLedgerCapabilities()).features.decisions) throw new Error('ChatLedger does not advertise decisions.');
    const context=await fetchChatLedgerTaskContext(association.projectId,association.taskId);
    assertChatLedgerRepositoryScope(association,context.repositoryLinks);
    // The same explicitly confirmed decision for the same canonical task keeps its operation key across CLI processes.
    const key=createHash('sha256').update('framer:chatledger-decision:v1\n').update(JSON.stringify([
        association.projectId,association.taskId,input,
    ])).digest('hex');
    const receipt=await recordChatLedgerDecision(association.projectId,association.taskId,input,key);
    console.log(JSON.stringify({status:'decision-recorded',receipt}));
}
