import {createHash,createHmac,randomUUID} from 'node:crypto';
import type Database from 'better-sqlite3';
import {canonicalJson} from './packet-seal';
import {reviewPlan,verifyPlanApproval} from './plan-approval';
import {RunLeaseStore} from './run-lease';
import {RunBudgetStore,type RunBudgetAmounts} from './run-budget';
import {FixtureRunEvents} from './run-events';
import {verifyProjectAcceptance} from './project-runner';
import {inspectSources} from './source-manifest';

const digest=/^[a-f0-9]{64}$/;
const identifier=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
type Receipt={body:Parameters<typeof verifyProjectAcceptance>[0];signature:string};
type Prerequisite={task:string;attempt:string};
type Handoff={kind:'checkpoint-handoff';prerequisite:Prerequisite;revision:string;acceptanceSha256:string};
type Outcome={kind:'verified';receipt:Receipt}|Handoff|{kind:'recoverable-infrastructure'|'failed'|'cancelled'};
interface Attempt {
    id:string; workflow:string; task:string; previous:string|null; owner:string; fence:number;
    input:string; approval:string; profile:string; protected_inputs:string; result:string|null;
}
interface Task {id:string; status:string; scope:string; latest:string|null; attempts:number}
interface Workflow {id:string; revision:string; packet:string; proposal:string; cancelled:number}
type ApprovalRequest={workflow:string;task:string;priorAttempt:string|null;inputRevision:string;writePaths:readonly string[];
    packetSha256:string;proposalSha256:string;prerequisite?:Prerequisite};
type ApprovedScope={sha256:string;profileSha256:string;protectedInputsSha256:string;executionSha256?:string};

export function workflowTaskApprovalKey(scope:ApprovalRequest,profileSha256:string,protectedInputsSha256:string,ownerKey:string,
    executionSha256?:string) {
    if (![profileSha256,protectedInputsSha256,ownerKey].every(value=>typeof value==='string' && digest.test(value))) {
        throw new Error('Workflow approval requires exact profile and protected-input digests.');
    }
    if (executionSha256!==undefined && !digest.test(executionSha256)) throw new Error('Invalid workflow execution digest.');
    return createHmac('sha256',Buffer.from(ownerKey,'hex')).update('framer:workflow-task-approval:v1\n')
        .update(canonicalJson({scope,profileSha256,protectedInputsSha256,...(executionSha256 && {executionSha256})})).digest('hex');
}

export function verifyWorkflowTaskApproval(scope:ApprovalRequest,options:{
    bundle:unknown;approval:unknown;sourceRevision:string;profileSha256:string;protectedInputsSha256:string;ownerKey:string;
    executionSha256?:string;
}):ApprovedScope {
    const {profileSha256,protectedInputsSha256}=options;
    verifyPlanApproval(options.bundle,options.approval,{
        expectedRevision:options.sourceRevision,expectedSha256:scope.packetSha256,expectedProposalSha256:scope.proposalSha256,
        mode:'native-podman',allowNativePodman:true,
        approvalKey:workflowTaskApprovalKey(scope,profileSha256,protectedInputsSha256,options.ownerKey,options.executionSha256),
    });
    return {sha256:createHash('sha256').update(canonicalJson(options.approval)).digest('hex'),profileSha256,protectedInputsSha256,
        ...(options.executionSha256 && {executionSha256:options.executionSha256})};
}

/** A dedicated local workflow ledger. Opening it provides storage, never execution authority. */
export class WorkflowStore {
    private readonly leases:RunLeaseStore;
    private readonly budget:RunBudgetStore;
    private readonly events:FixtureRunEvents;

    constructor(private readonly db:Database.Database,private readonly clock:()=>number=Date.now) {
        if (db.pragma('foreign_keys',{simple:true})!==1) throw new Error('Workflow ledger requires SQLite foreign keys.');
        this.assertDurableBoundary();
        this.leases=new RunLeaseStore(db,clock);
        this.budget=new RunBudgetStore(db,clock);
        this.events=new FixtureRunEvents(db,clock);
        db.exec(`
            CREATE TABLE IF NOT EXISTS workflow_runs_v1 (
                id TEXT PRIMARY KEY, revision TEXT NOT NULL, packet TEXT NOT NULL, proposal TEXT NOT NULL,
                cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1))
            ) STRICT;
            CREATE TABLE IF NOT EXISTS workflow_tasks_v1 (
                workflow TEXT NOT NULL REFERENCES workflow_runs_v1(id), id TEXT NOT NULL, ordinal INTEGER NOT NULL,
                scope TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','completed','failed','cancelled','blocked')),
                latest TEXT, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(workflow,id)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS workflow_task_deps_v1 (
                workflow TEXT NOT NULL, task TEXT NOT NULL, prerequisite TEXT NOT NULL,
                PRIMARY KEY(workflow,task,prerequisite),
                FOREIGN KEY(workflow,task) REFERENCES workflow_tasks_v1(workflow,id),
                FOREIGN KEY(workflow,prerequisite) REFERENCES workflow_tasks_v1(workflow,id)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS workflow_attempts_v1 (
                id TEXT PRIMARY KEY REFERENCES runtime_lease_v1(run_id), workflow TEXT NOT NULL, task TEXT NOT NULL,
                previous TEXT REFERENCES workflow_attempts_v1(id), owner TEXT NOT NULL, fence INTEGER NOT NULL,
                input TEXT NOT NULL, approval TEXT NOT NULL UNIQUE, profile TEXT NOT NULL, protected_inputs TEXT NOT NULL, result TEXT,
                headroom TEXT NOT NULL, FOREIGN KEY(workflow,task) REFERENCES workflow_tasks_v1(workflow,id)
            ) STRICT;
            CREATE UNIQUE INDEX IF NOT EXISTS workflow_single_active_attempt_v1
                ON workflow_attempts_v1 ((1)) WHERE result IS NULL;
            CREATE TABLE IF NOT EXISTS workflow_verified_source_v1 (
                workflow TEXT NOT NULL REFERENCES workflow_runs_v1(id), revision TEXT NOT NULL,
                attempt TEXT NOT NULL REFERENCES workflow_attempts_v1(id), manifest TEXT NOT NULL,
                PRIMARY KEY(workflow,revision)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS workflow_checks_v1 (
                attempt TEXT NOT NULL REFERENCES workflow_attempts_v1(id), sequence INTEGER NOT NULL,
                revision TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('compile','candidate-test','independent-test','candidate')),
                passed INTEGER NOT NULL CHECK(passed IN (0,1)), codes TEXT NOT NULL, PRIMARY KEY(attempt,sequence)
            ) STRICT;
            CREATE TABLE IF NOT EXISTS workflow_verified_checkpoint_v1 (
                attempt TEXT PRIMARY KEY REFERENCES workflow_attempts_v1(id), receipt TEXT NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS workflow_execution_binding_v1 (
                attempt TEXT PRIMARY KEY REFERENCES workflow_attempts_v1(id), execution TEXT NOT NULL
            ) STRICT;
        `);
    }

    create(input:{id:string;bundle:unknown;sourceRevision:string;packetSha256:string;proposalSha256:string;
        scopes:Readonly<Record<string,readonly string[]>>;reviewedPaths:readonly string[]}) {
        this.assertDurableBoundary();
        const review=reviewPlan(input.bundle,{expectedRevision:input.sourceRevision,expectedSha256:input.packetSha256});
        const tasks=review.framerAnalysis.planProposal.tasks;
        if (!identifier.test(input.id) || review.proposalSha256!==input.proposalSha256 ||
            Object.keys(input.scopes).length!==tasks.length) throw new Error('Invalid reviewed workflow.');
        const folded = new Map<string,string>(), directories=new Map<string,string>();
        const reviewed=new Set(input.reviewedPaths);
        for (const file of reviewed) {
            const key=file.toUpperCase().normalize('NFC');
            if (file.normalize('NFC')!==file || !/^(?:[a-z\d_][a-z\d_.-]*\/)*[a-z\d_][a-z\d_.-]*$/i.test(file) ||
                file.split('/').some(part=>part.endsWith('.')) || folded.has(key)) throw new Error('Invalid canonical workflow scope.');
            folded.set(key,file);
        }
        for (const file of reviewed) {
            const parts=file.split('/');
            for (let i=1;i<parts.length;i++) {
                const prefix=parts.slice(0,i).join('/');
                const key=prefix.toUpperCase().normalize('NFC');
                if (folded.has(key) || (directories.has(key) && directories.get(key)!==prefix)) {
                    throw new Error('Workflow scope contains a parent alias.');
                }
                directories.set(key,prefix);
            }
        }
        this.db.transaction(()=>{
            this.db.prepare('INSERT INTO workflow_runs_v1 (id,revision,packet,proposal) VALUES (?,?,?,?)')
                .run(input.id,input.sourceRevision,input.packetSha256,input.proposalSha256);
            const insert=this.db.prepare("INSERT INTO workflow_tasks_v1 (workflow,id,ordinal,scope,status) VALUES (?,?,?,?,'pending')");
            const dependency=this.db.prepare('INSERT INTO workflow_task_deps_v1 VALUES (?,?,?)');
            tasks.forEach((task,ordinal)=>{
                const paths=input.scopes[task.id];
                if (!Object.hasOwn(input.scopes,task.id) || !Array.isArray(paths) ||
                    (!paths.length && task.dependsOn.length!==1) ||
                    new Set(paths).size!==paths.length || paths.some(path=>!reviewed.has(path))) throw new Error('Task exceeds reviewed canonical scope.');
                insert.run(input.id,task.id,ordinal,canonicalJson([...paths].sort()));
            });
            for (const task of tasks) for (const prerequisite of task.dependsOn) dependency.run(input.id,task.id,prerequisite);
        }).immediate();
    }

    claim(workflowId:string,owner:string,ttlMs:number,caps:RunBudgetAmounts,headroom:RunBudgetAmounts,
        verifyFreshApproval:(scope:ApprovalRequest)=>ApprovedScope) {
        this.assertDurableBoundary();
        return this.db.transaction(()=>{
            const workflow=this.db.prepare('SELECT * FROM workflow_runs_v1 WHERE id=?').get(workflowId) as Workflow|undefined;
            if (!workflow || workflow.cancelled || this.db.prepare('SELECT 1 FROM workflow_attempts_v1 WHERE result IS NULL').get()) return;
            const task=this.db.prepare(`SELECT t.* FROM workflow_tasks_v1 t WHERE t.workflow=? AND t.status='pending'
                AND NOT EXISTS (SELECT 1 FROM workflow_task_deps_v1 d JOIN workflow_tasks_v1 p
                ON p.workflow=d.workflow AND p.id=d.prerequisite
                WHERE d.workflow=t.workflow AND d.task=t.id AND p.status<>'completed') ORDER BY t.ordinal LIMIT 1`).get(workflowId) as Task|undefined;
            if (!task) return;
            if (caps.wallMs>ttlMs || headroom.wallMs<1 || headroom.toolCalls<1 ||
                Object.keys(caps).some(key=>!Number.isSafeInteger(headroom[key as keyof RunBudgetAmounts]) ||
                    headroom[key as keyof RunBudgetAmounts]<0 || headroom[key as keyof RunBudgetAmounts]>caps[key as keyof RunBudgetAmounts])) {
                throw new Error('Workflow budget must include verification capacity inside the lease.');
            }
            const writePaths=Object.freeze(JSON.parse(task.scope) as string[]);
            const prerequisite=writePaths.length===0 ? Object.freeze(this.directPrerequisite(workflow.id,task.id)) : undefined;
            if (prerequisite && (caps.modelCalls!==0 || caps.modelTokens!==0)) {
                throw new Error('Checkpoint handoff cannot reserve model capacity.');
            }
            const scope=Object.freeze({workflow:workflow.id,task:task.id,priorAttempt:task.latest,
                inputRevision:workflow.revision,packetSha256:workflow.packet,proposalSha256:workflow.proposal,writePaths,
                ...(prerequisite && {prerequisite})});
            const approval=verifyFreshApproval(scope);
            if (!approval || ![approval.sha256,approval.profileSha256,approval.protectedInputsSha256,
                ...(approval.executionSha256===undefined?[]:[approval.executionSha256])]
                .every(value=>typeof value==='string' && digest.test(value))) throw new Error('Fresh exact task approval is required.');
            const id=randomUUID();
            const acquired=this.leases.acquire(id,owner,'claim',ttlMs);
            if (acquired.status!=='applied') throw new Error('Workflow could not acquire its lease.');
            const fence=acquired.lease.fence;
            if (this.budget.initialize(id,owner,fence,caps).status!=='created') throw new Error('Workflow budget initialization failed.');
            this.events.append(id,owner,fence,'started','started');
            this.db.prepare('INSERT INTO workflow_attempts_v1 VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?)')
                .run(id,workflow.id,task.id,task.latest,owner,fence,workflow.revision,approval.sha256,
                    approval.profileSha256,approval.protectedInputsSha256,canonicalJson(headroom));
            if (approval.executionSha256) this.db.prepare('INSERT INTO workflow_execution_binding_v1 VALUES (?,?)')
                .run(id,approval.executionSha256);
            this.db.prepare("UPDATE workflow_tasks_v1 SET status='running',latest=?,attempts=attempts+1 WHERE workflow=? AND id=?")
                .run(id,workflow.id,task.id);
            return Object.freeze({...scope,id,owner,fence,expiresAt:acquired.lease.expiresAt,
                approvedProfileSha256:approval.profileSha256,approvedProtectedInputsSha256:approval.protectedInputsSha256,
                ...(approval.executionSha256 && {executionSha256:approval.executionSha256})});
        }).immediate();
    }

    availableWallMs(id:string,phase:'candidate'|'verification') {
        const row=this.db.prepare(`SELECT b.deadline,a.headroom FROM runtime_budget_v1 b
            JOIN workflow_attempts_v1 a ON a.id=b.run_id WHERE b.run_id=? AND a.result IS NULL`).get(id) as
            {deadline:number;headroom:string}|undefined;
        if (!row) return 0;
        const headroom=(JSON.parse(row.headroom) as RunBudgetAmounts).wallMs;
        return Math.max(0,row.deadline-Date.now()-(phase==='candidate'?headroom:0));
    }

    reserve(id:string,owner:string,fence:number,phase:'candidate'|'verification',requestId:string,maximum:RunBudgetAmounts) {
        this.assertDurableBoundary();
        if (phase!=='candidate' && phase!=='verification') throw new Error('Invalid workflow resource phase.');
        return this.leases.withOwnership(id,owner,fence,()=>{
            const attempt=this.db.prepare(`SELECT a.headroom,w.cancelled,t.scope FROM workflow_attempts_v1 a
                JOIN workflow_runs_v1 w ON w.id=a.workflow
                JOIN workflow_tasks_v1 t ON t.workflow=a.workflow AND t.id=a.task WHERE a.id=? AND a.result IS NULL`).get(id) as
                {headroom:string;cancelled:number;scope:string}|undefined;
            if (!attempt || attempt.cancelled) throw new Error('Workflow attempt cannot reserve work.');
            if (attempt.scope==='[]' && phase!=='verification') throw new Error('Checkpoint handoff only reserves verification work.');
            return this.budget.reserve(id,owner,fence,requestId,maximum,phase==='candidate'?JSON.parse(attempt.headroom):undefined);
        });
    }

    requestCancellation(workflow:string) {
        this.assertDurableBoundary();
        this.db.transaction(()=>{
            this.db.prepare('UPDATE workflow_runs_v1 SET cancelled=1 WHERE id=?').run(workflow);
            this.db.prepare("UPDATE workflow_tasks_v1 SET status='cancelled' WHERE workflow=? AND status='pending'").run(workflow);
        }).immediate();
    }

    cancellationRequested(workflow:string) {
        return this.db.prepare('SELECT 1 FROM workflow_runs_v1 WHERE id=? AND cancelled=1').get(workflow)!==undefined;
    }

    finish(id:string,owner:string,fence:number,outcome:Outcome,acceptanceKey:string,confirmCleanup:()=>boolean,source?:unknown) {
        this.assertDurableBoundary();
        if (!['verified','checkpoint-handoff','recoverable-infrastructure','failed','cancelled'].includes(outcome.kind)) {
            throw new Error('Invalid workflow outcome.');
        }
        const result=canonicalJson(outcome);
        return this.db.transaction(()=>{
            const attempt=this.attempt(id);
            if (attempt.owner!==owner || attempt.fence!==fence) throw new Error('Workflow attempt authority differs.');
            if (attempt.result!==null) {
                if (attempt.result!==result) throw new Error('Workflow terminal replay conflicts.');
                return 'replayed';
            }
            this.leases.withOwnership(id,owner,fence,()=>{
                const cancelled=this.cancellationRequested(attempt.workflow);
                if (cancelled && outcome.kind!=='cancelled') throw new Error('Workflow cancellation is pending.');
                if (!confirmCleanup()) throw new Error('Active resources have not been reconciled.');
                if (outcome.kind==='verified') {
                    const evidence=this.validateReceipt(attempt,outcome.receipt,acceptanceKey);
                    const checkpoint=this.db.prepare('SELECT receipt FROM workflow_verified_checkpoint_v1 WHERE attempt=?').get(id) as
                        {receipt:string}|undefined;
                    if (checkpoint && checkpoint.receipt!==canonicalJson(outcome.receipt)) {
                        throw new Error('Workflow completion differs from the sealed checkpoint.');
                    }
                    if (!checkpoint && source===undefined) throw new Error('Verified completion requires durable candidate bytes.');
                    if (source!==undefined) this.saveVerifiedSource(attempt,outcome.receipt,source);
                    this.requireVerifiedSource(attempt,outcome.receipt);
                    this.db.prepare('UPDATE workflow_runs_v1 SET revision=? WHERE id=?')
                        .run(outcome.receipt.body.candidateRevision,attempt.workflow);
                    this.events.append(id,owner,fence,'terminal','completed',evidence);
                } else if (outcome.kind==='checkpoint-handoff') {
                    if (source!==undefined || result!==canonicalJson(this.handoffForAttempt(attempt,acceptanceKey))) {
                        throw new Error('Checkpoint handoff differs from the approved prerequisite.');
                    }
                    this.events.append(id,owner,fence,'terminal','completed',this.handoffEvidence(attempt,outcome,acceptanceKey));
                } else {
                    if (outcome.kind==='cancelled') this.events.append(id,owner,fence,'cancel','cancel-requested');
                    this.events.append(id,owner,fence,'terminal',outcome.kind==='cancelled'?'cancelled':'failed');
                }
                this.closeAttempt(attempt,result,outcome.kind);
            });
            this.leases.release(id,owner,fence,'released');
            return 'applied';
        }).immediate();
    }

    saveVerifiedCheckpoint(id:string,owner:string,fence:number,receipt:Receipt,source:unknown,acceptanceKey:string) {
        this.assertDurableBoundary();
        this.leases.withOwnership(id,owner,fence,()=>{
            const attempt=this.attempt(id);
            if (attempt.result!==null || this.cancellationRequested(attempt.workflow)) throw new Error('Workflow attempt is closed.');
            this.validateReceipt(attempt,receipt,acceptanceKey);
            this.saveVerifiedSource(attempt,receipt,source);
            const serialized=canonicalJson(receipt);
            const prior=this.db.prepare('SELECT receipt FROM workflow_verified_checkpoint_v1 WHERE attempt=?').get(id) as
                {receipt:string}|undefined;
            if (prior && prior.receipt!==serialized) throw new Error('Verified checkpoint is already sealed.');
            if (!prior) this.db.prepare('INSERT INTO workflow_verified_checkpoint_v1 VALUES (?,?)').run(id,serialized);
        });
    }

    private validateReceipt(attempt:Attempt,receipt:Receipt,key:string) {
        const {body,signature}=receipt;
        const evidence=verifyProjectAcceptance(body,signature,key);
        const task=this.db.prepare('SELECT scope FROM workflow_tasks_v1 WHERE workflow=? AND id=?')
            .get(attempt.workflow,attempt.task) as {scope:string};
        const paths=new Set<string>(JSON.parse(task.scope));
        if (!paths.size || body.runId!==attempt.id || body.baseRevision!==attempt.input || body.profileSha256!==attempt.profile ||
            body.protectedInputsSha256!==attempt.protected_inputs || body.changedPaths.some(file=>!paths.has(file))) {
            throw new Error('Result has the wrong workflow lineage or approved scope.');
        }
        return evidence;
    }

    private saveVerifiedSource(attempt:Attempt,receipt:Receipt,source:unknown) {
        const manifest=inspectSources(source,receipt.body.candidateRevision).verified;
        this.db.prepare(`INSERT INTO workflow_verified_source_v1 (workflow,revision,attempt,manifest)
            VALUES (?,?,?,?) ON CONFLICT(workflow,revision) DO NOTHING`)
            .run(attempt.workflow,manifest.sha256,attempt.id,JSON.stringify(manifest));
    }

    private requireVerifiedSource(attempt:Attempt,receipt:Receipt) {
        const row=this.db.prepare('SELECT manifest FROM workflow_verified_source_v1 WHERE workflow=? AND revision=?')
            .get(attempt.workflow,receipt.body.candidateRevision) as {manifest:string}|undefined;
        if (!row) throw new Error('Verified checkpoint source is missing.');
        inspectSources(JSON.parse(row.manifest),receipt.body.candidateRevision);
    }

    readVerifiedSource(workflow:string,revision:string) {
        const row=this.db.prepare(`SELECT a.manifest FROM workflow_verified_source_v1 a JOIN workflow_runs_v1 w
            ON w.id=a.workflow AND w.revision=a.revision WHERE a.workflow=? AND a.revision=?`).get(workflow,revision) as
            {manifest:string}|undefined;
        return row ? inspectSources(JSON.parse(row.manifest),revision).verified : undefined;
    }

    readCompletedProjectTask(workflow:string,task:string,key:string,binding:{
        packetSha256:string;proposalSha256:string;executionSha256:string;
    }) {
        return this.db.transaction(()=>{
            const attempt=this.db.prepare(`SELECT a.* FROM workflow_tasks_v1 t
                JOIN workflow_runs_v1 w ON w.id=t.workflow
                JOIN workflow_attempts_v1 a ON a.id=t.latest AND a.workflow=t.workflow AND a.task=t.id
                JOIN workflow_execution_binding_v1 e ON e.attempt=a.id
                WHERE w.id=? AND t.id=? AND t.status='completed' AND w.cancelled=0
                AND w.packet=? AND w.proposal=? AND e.execution=?`)
                .get(workflow,task,binding.packetSha256,binding.proposalSha256,binding.executionSha256) as Attempt|undefined;
            if (!attempt?.result) return;
            const outcome=JSON.parse(attempt.result) as Outcome;
            if (outcome.kind!=='verified') return;
            this.validateReceipt(attempt,outcome.receipt,key);
            const source=this.readVerifiedSource(workflow,outcome.receipt.body.candidateRevision);
            if (source) return {receipt:outcome.receipt,source};
        }).deferred();
    }

    readTaskStatuses(workflow:string) {
        return this.db.prepare(`SELECT id,status,latest,attempts FROM workflow_tasks_v1 WHERE workflow=? ORDER BY ordinal`)
            .all(workflow) as Pick<Task,'id'|'status'|'latest'|'attempts'>[];
    }

    verifyCheckpointHandoff(id:string,owner:string,fence:number,prerequisite:Prerequisite,key:string) {
        return this.leases.withOwnership(id,owner,fence,()=>{
            const attempt=this.attempt(id);
            if (attempt.result!==null || this.cancellationRequested(attempt.workflow)) throw new Error('Workflow attempt is closed.');
            const handoff=this.handoffForAttempt(attempt,key);
            if (canonicalJson(handoff.prerequisite)!==canonicalJson(prerequisite)) {
                throw new Error('Checkpoint handoff differs from the approved prerequisite.');
            }
            return handoff;
        });
    }

    readCompletedCheckpointHandoff(workflow:string,task:string,key:string,approvalSha256?:string) {
        return this.db.transaction(()=>{
            const row=this.db.prepare("SELECT latest FROM workflow_tasks_v1 WHERE workflow=? AND id=? AND status='completed'")
                .get(workflow,task) as {latest:string}|undefined;
            if (!row) return;
            const attempt=this.attempt(row.latest);
            if (attempt.workflow!==workflow || attempt.task!==task ||
                (approvalSha256!==undefined && attempt.approval!==approvalSha256) || this.cancellationRequested(workflow)) {
                throw new Error('Completed checkpoint handoff differs from the approved attempt.');
            }
            const handoff=this.handoffForAttempt(attempt,key);
            this.assertTerminalEvidence(attempt,this.handoffEvidence(attempt,handoff,key));
            if (attempt.result!==canonicalJson(handoff)) throw new Error('Completed checkpoint handoff result differs.');
            return handoff;
        }).deferred();
    }

    private directPrerequisite(workflow:string,task:string):Prerequisite {
        const rows=this.db.prepare(`SELECT p.id AS task,p.latest AS attempt,p.status FROM workflow_task_deps_v1 d
            JOIN workflow_tasks_v1 p ON p.workflow=d.workflow AND p.id=d.prerequisite
            WHERE d.workflow=? AND d.task=?`).all(workflow,task) as (Prerequisite & {status:string})[];
        const [row]=rows;
        if (rows.length!==1 || row.status!=='completed' || !row.attempt) {
            throw new Error('Checkpoint handoff requires one completed direct prerequisite.');
        }
        return {task:row.task,attempt:row.attempt};
    }

    private handoffForAttempt(attempt:Attempt,key:string):Handoff {
        const task=this.db.prepare('SELECT scope FROM workflow_tasks_v1 WHERE workflow=? AND id=?')
            .get(attempt.workflow,attempt.task) as {scope:string};
        if (task.scope!=='[]') throw new Error('Checkpoint handoff requires an empty write scope.');
        const prerequisite=this.directPrerequisite(attempt.workflow,attempt.task);
        const previous=this.attempt(prerequisite.attempt);
        const outcome=JSON.parse(previous.result??'null') as Outcome|null;
        const execution=this.db.prepare('SELECT execution FROM workflow_execution_binding_v1 WHERE attempt=?').pluck();
        if (previous.workflow!==attempt.workflow || previous.task!==prerequisite.task || outcome?.kind!=='verified' ||
            previous.profile!==attempt.profile || previous.protected_inputs!==attempt.protected_inputs ||
            execution.get(previous.id)!==execution.get(attempt.id)) {
            throw new Error('Checkpoint handoff requires the independently verified prerequisite.');
        }
        const acceptanceSha256=this.validateReceipt(previous,outcome.receipt,key);
        this.assertTerminalEvidence(previous,acceptanceSha256);
        const checkpoint=this.db.prepare('SELECT receipt FROM workflow_verified_checkpoint_v1 WHERE attempt=?').get(previous.id) as
            {receipt:string}|undefined;
        const revision=outcome.receipt.body.candidateRevision;
        const owner=this.db.prepare('SELECT attempt FROM workflow_verified_source_v1 WHERE workflow=? AND revision=?')
            .get(attempt.workflow,revision) as {attempt:string}|undefined;
        if (revision!==attempt.input || owner?.attempt!==previous.id ||
            checkpoint?.receipt!==canonicalJson(outcome.receipt) || !this.readVerifiedSource(attempt.workflow,revision)) {
            throw new Error('Checkpoint handoff source or sealed receipt differs from the verified prerequisite.');
        }
        return {kind:'checkpoint-handoff',prerequisite,revision,acceptanceSha256};
    }

    private assertTerminalEvidence(attempt:Attempt,digest:string) {
        const event=this.events.latest(attempt.id);
        if (event?.kind!=='completed' || event.fence!==attempt.fence || event.evidenceSha256!==digest) {
            throw new Error('Checkpoint handoff terminal evidence differs.');
        }
    }

    private handoffEvidence(attempt:Attempt,handoff:Handoff,key:string) {
        return createHmac('sha256',Buffer.from(key,'hex')).update('framer:checkpoint-handoff:v1\n')
            .update(canonicalJson({workflow:attempt.workflow,task:attempt.task,attempt:attempt.id,approval:attempt.approval,handoff}))
            .digest('hex');
    }

    assertActiveAttempt(id:string,owner:string,fence:number,binding?:{
        workflow:string;task:string;inputRevision:string;executionSha256:string;
        profileSha256:string;protectedInputsSha256:string;writePaths:readonly string[];
    }) {
        this.leases.withOwnership(id,owner,fence,()=>{
            const attempt=this.attempt(id);
            if (attempt.result!==null || this.cancellationRequested(attempt.workflow)) throw new Error('Workflow attempt is closed.');
            if (binding) {
                const row=this.db.prepare('SELECT execution FROM workflow_execution_binding_v1 WHERE attempt=?').get(id) as
                    {execution:string}|undefined;
                const task=this.db.prepare('SELECT scope FROM workflow_tasks_v1 WHERE workflow=? AND id=?')
                    .get(attempt.workflow,attempt.task) as {scope:string};
                if (attempt.workflow!==binding.workflow || attempt.task!==binding.task || attempt.input!==binding.inputRevision ||
                    attempt.profile!==binding.profileSha256 || attempt.protected_inputs!==binding.protectedInputsSha256 ||
                    row?.execution!==binding.executionSha256 || task.scope!==canonicalJson(binding.writePaths)) {
                    throw new Error('Project task differs from its persisted workflow approval.');
                }
            }
        });
    }

    recordProjectCheck(id:string,owner:string,fence:number,check:{
        revision:string;phase:'compile'|'candidate-test'|'independent-test'|'candidate';passed:boolean;diagnostics?:string;
    }) {
        this.assertDurableBoundary();
        if (!digest.test(check.revision)) throw new Error('Invalid project check revision.');
        const codes=[...new Set(check.diagnostics?.slice(0,8192).match(/\bTS\d{4,6}\b/g)??[])].slice(0,12);
        this.leases.withOwnership(id,owner,fence,()=>{
            const attempt=this.attempt(id);
            if (attempt.result!==null || this.cancellationRequested(attempt.workflow)) throw new Error('Workflow attempt is closed.');
            const row=this.db.prepare('SELECT count(*) AS total FROM workflow_checks_v1 WHERE attempt=?').get(id) as {total:number};
            if (row.total>=64) throw new Error('Project check history limit reached.');
            this.db.prepare('INSERT INTO workflow_checks_v1 VALUES (?,?,?,?,?,?)')
                .run(id,row.total+1,check.revision,check.phase,Number(check.passed),JSON.stringify(codes));
        });
    }

    readProjectChecks(id:string) {
        const rows=this.db.prepare(`SELECT sequence,revision,phase,passed,codes FROM workflow_checks_v1
            WHERE attempt=? ORDER BY sequence`).all(id) as
            {sequence:number;revision:string;phase:string;passed:number;codes:string}[];
        return rows.map(row=>({...row,passed:row.passed===1,codes:JSON.parse(row.codes) as string[]}));
    }

    recoverExpired(id:string,confirmCleanup:()=>boolean,recover?:{
        acceptanceKey:string;
        authorize:(scope:{workflow:string;task:string;attempt:string;inputRevision:string;receiptSha256:string})=>boolean;
    }) {
        this.assertDurableBoundary();
        return this.db.transaction(()=>{
            const attempt=this.attempt(id);
            if (attempt.result!==null) return 'replayed';
            const active=this.db.prepare('SELECT owner,fence,expires_at FROM runtime_lease_v1 WHERE run_id=?').get(id) as
                {owner:string|null;fence:number;expires_at:number}|undefined;
            const now=this.clock();
            if (!Number.isSafeInteger(now) || !active || active.owner!==attempt.owner || active.fence!==attempt.fence ||
                active.expires_at>now || !confirmCleanup()) throw new Error('Expired attempt cleanup is unconfirmed.');
            const cancelled=this.cancellationRequested(attempt.workflow);
            if (recover && !cancelled) {
                const checkpoint=this.db.prepare('SELECT receipt FROM workflow_verified_checkpoint_v1 WHERE attempt=?').get(id) as
                    {receipt:string}|undefined;
                if (!checkpoint) throw new Error('No independently verified checkpoint can be recovered.');
                const receipt=JSON.parse(checkpoint.receipt) as Receipt;
                const receiptSha256=this.validateReceipt(attempt,receipt,recover.acceptanceKey);
                const scope={workflow:attempt.workflow,task:attempt.task,attempt:id,inputRevision:attempt.input,receiptSha256};
                if (!recover.authorize(scope)) throw new Error('Verified checkpoint recovery needs explicit authority.');
                this.requireVerifiedSource(attempt,receipt);
                const updated=this.db.prepare('UPDATE workflow_runs_v1 SET revision=? WHERE id=? AND revision=? AND cancelled=0')
                    .run(receipt.body.candidateRevision,attempt.workflow,attempt.input);
                if (updated.changes!==1) throw new Error('Workflow input changed before checkpoint recovery.');
                this.events.appendExpiredTerminal(id,attempt.owner,attempt.fence,'completed',receiptSha256);
                this.closeAttempt(attempt,canonicalJson({kind:'verified',receipt}),'verified');
                return 'applied';
            }
            const kind=cancelled?'cancelled':'failed';
            this.events.appendExpiredTerminal(id,attempt.owner,attempt.fence,kind);
            this.closeAttempt(attempt,canonicalJson({kind,reason:'expired'}),kind);
            return 'applied';
        }).immediate();
    }

    private attempt(id:string) {
        const attempt=this.db.prepare('SELECT * FROM workflow_attempts_v1 WHERE id=?').get(id) as Attempt|undefined;
        if (!attempt) throw new Error('Unknown workflow attempt.');
        return attempt;
    }

    private assertDurableBoundary() {
        if (this.db.name===':memory:' || this.db.inTransaction || Number(this.db.pragma('synchronous',{simple:true}))<2) {
            throw new Error('Workflow needs a durable ledger outside an enclosing SQLite transaction.');
        }
    }

    private closeAttempt(attempt:Attempt,result:string,kind:Outcome['kind']) {
        const task=this.db.prepare('SELECT * FROM workflow_tasks_v1 WHERE workflow=? AND id=?').get(attempt.workflow,attempt.task) as Task;
        if (task.latest!==attempt.id || task.status!=='running') throw new Error('Workflow task is not held by this attempt.');
        const status=kind==='verified' || kind==='checkpoint-handoff'?'completed':kind==='cancelled'?'cancelled':
            kind==='recoverable-infrastructure' && task.attempts===1?'pending':'failed';
        this.db.prepare('UPDATE workflow_attempts_v1 SET result=? WHERE id=?').run(result,attempt.id);
        this.db.prepare('UPDATE workflow_tasks_v1 SET status=? WHERE workflow=? AND id=?').run(status,attempt.workflow,attempt.task);
        if (status==='failed' || status==='cancelled') {
            this.db.prepare(`WITH RECURSIVE blocked(id) AS (
                SELECT task FROM workflow_task_deps_v1 WHERE workflow=? AND prerequisite=?
                UNION SELECT d.task FROM workflow_task_deps_v1 d JOIN blocked b ON b.id=d.prerequisite WHERE d.workflow=?
            ) UPDATE workflow_tasks_v1 SET status='blocked' WHERE workflow=? AND status='pending' AND id IN (SELECT id FROM blocked)`)
                .run(attempt.workflow,attempt.task,attempt.workflow,attempt.workflow);
        }
    }
}
