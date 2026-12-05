import { fetchChatLedgerContext } from '../../core/state/chatledger-live';
import type { ChatLedgerSnapshot } from '../../core/state/chatledger';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { ExecutionAuthorizationStore, type ExecutionScope } from './execution-authorization';
import { RunLeaseStore } from './run-lease';
import { ExplainEngine } from '../explain/index';
import { freezePacket, canonicalJson, verifyPacket } from './packet-seal';
import { AssistedArtifactStore } from './assisted-artifacts';
import { AssistedPersistence } from './assisted-persistence';
import { captureSources, inspectSources, restoreSources } from './source-manifest';
import { approvePlan, reviewPlan } from './plan-approval';
import { suggestWorkflow } from './workflow-advice';

type PlanInput = { schemaVersion: number; packet: ReturnType<typeof freezePacket>; proposal: unknown };
type DurableOptions = { database: Database.Database; artifacts: AssistedArtifactStore; ownerId: string; authorizationKey: string };
type SourceManifest = ReturnType<typeof captureSources>;
type RunRecord = {
    scope: ExecutionScope; packet: PlanInput['packet']; projectContents?: string;
    baseArtifact?: string; rootRevision?: string;
    handoffArtifact?: string; importExpiresAt?: number;
};
type Continuation = {runId:string;packetSha256:string;workspace?:string;sourceRevision?:string};
type SavedImport = {sha256?: string; integrated?: SourceManifest; acceptance?: {passed:boolean}};
const snapshotContents = (snapshot: ChatLedgerSnapshot | undefined) =>
    snapshot && JSON.stringify({ project: snapshot.project, tasks: snapshot.tasks });

export class PlanSession {
    private draft?: { packet: ReturnType<typeof freezePacket>; revision: string; projectContents?: string;
        workflow?: ReturnType<typeof suggestWorkflow>;
        durableSource?: {manifest:SourceManifest;rootRevision:string} };
    private pending?: { input: PlanInput; proposalSha256: string; approval?: ReturnType<typeof approvePlan> };
    private generation = 0;
    private readonly ledger: Database.Database;
    private readonly grants: ExecutionAuthorizationStore;
    private readonly leases: RunLeaseStore;
    private readonly principal: string;
    private readonly journal?: AssistedPersistence;
    private active?: { scope: ExecutionScope; fence: number };

    constructor(private repoRoot: string, private readonly paths: string[],
        private readonly approvalKey: string, private readonly projectId?: string, private readonly persistence?: DurableOptions) {
        this.ledger = persistence?.database ?? new Database(':memory:');
        const key = persistence?.authorizationKey ?? randomBytes(32).toString('hex');
        this.grants = new ExecutionAuthorizationStore(this.ledger,key);
        this.leases = new RunLeaseStore(this.ledger);
        this.principal = persistence?.ownerId ?? randomUUID();
        if (persistence) this.journal = new AssistedPersistence(this.ledger,key);
        this.ledger.exec(`
          CREATE TABLE IF NOT EXISTS assisted_dispatch (approval TEXT PRIMARY KEY, run TEXT UNIQUE, imported INTEGER NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS assisted_run_artifact_v1 (run TEXT PRIMARY KEY, digest TEXT NOT NULL) STRICT;
        `);
    }

    close() { if (this.ledger.open) this.ledger.close(); }
    get durable() { return this.journal !== undefined; }

    private store(value: unknown) {
        const bytes = Buffer.from(canonicalJson(value));
        return this.persistence!.artifacts.put(bytes,createHash('sha256').update(bytes).digest('hex')).sha256;
    }

    private read<T>(sha: string): T { return JSON.parse(this.persistence!.artifacts.read(sha).toString('utf8')) as T; }

    private durableRun(runId: string, packetSha256: string) {
        const row = this.ledger.prepare('SELECT digest FROM assisted_run_artifact_v1 WHERE run=?').get(runId) as {digest:string}|undefined;
        if (!row) throw new Error('Unknown assisted dispatch.');
        const run = this.read<RunRecord>(row.digest);
        if (run.scope.runId !== runId || run.scope.packetSha256 !== packetSha256 ||
            run.scope.ownerId !== this.principal || run.scope.projectId !== (this.projectId ?? null)) {
            throw new Error('Unknown assisted dispatch.');
        }
        verifyPacket(run.packet,run.scope.sourceRevision,packetSha256);
        const root = captureSources(this.repoRoot,this.paths);
        const rootRevision = run.rootRevision ?? run.scope.sourceRevision;
        if (root.sha256 !== rootRevision) throw new Error('The dispatched source is stale.');
        const base = run.baseArtifact ? inspectSources(this.read(run.baseArtifact),run.scope.sourceRevision).verified : root;
        return {run,base,rootRevision};
    }

    latestAssisted() {
        if (!this.journal) return undefined;
        const row = this.ledger.prepare(`
            SELECT runs.run, runs.digest, journal.import_intent AS intent, journal.import_receipt AS receipt
            FROM assisted_run_artifact_v1 AS runs JOIN assisted_journal_v1 AS journal ON journal.run=runs.run
            WHERE json_extract(journal.scope,'$.ownerId')=? AND json_extract(journal.scope,'$.projectId') IS ?
            ORDER BY runs.rowid DESC LIMIT 1
        `).get(this.principal,this.projectId??null) as {run:string;digest:string;intent:string|null;receipt:string|null}|undefined;
        if (!row) return undefined;
        const {scope,packet} = this.read<RunRecord>(row.digest);
        if (scope.runId!==row.run || scope.ownerId!==this.principal || scope.projectId!==(this.projectId??null)) {
            throw new Error('Unknown assisted dispatch.');
        }
        verifyPacket(packet,scope.sourceRevision,scope.packetSha256);
        return {runId:scope.runId,packetSha256:scope.packetSha256,
            status:row.receipt?'imported':row.intent?'import-ambiguous':'dispatched'};
    }

    private withLease<T>(scope:ExecutionScope, action:(worker:{owner:string;fence:number})=>T): T {
        const owner=randomUUID();
        const claim=this.leases.acquire(scope.runId,owner,randomUUID(),15_000);
        if (claim.status!=='applied') throw new Error('Assisted run is busy. Retry after the previous lease expires.');
        try { return action({owner,fence:claim.lease.fence}); }
        finally { this.leases.release(scope.runId,owner,claim.lease.fence,randomUUID()); }
    }

    recoverAssisted<T>(runId:string,packetSha256:string) {
        if (!this.journal) throw new Error('Durable assisted operation is unavailable.');
        const {run,base}=this.durableRun(runId,packetSha256);
        return this.withLease(run.scope,worker=>{
            const saved=this.journal!.recover(run.scope,base.sha256,worker);
            const receipt=saved.importReceipt?this.read<T>(saved.importReceipt.evidenceSha256):undefined;
            return {status:saved.importReceipt?'imported':saved.importIntent?'import-ambiguous':'dispatched',
                sourceRevision:run.scope.sourceRevision,proposalSha256:run.scope.proposalSha256,
                receipt, publicationPayloads:saved.publicationPayloads, pendingPublication:saved.pendingPublication,
                publicationReceipts:saved.publicationReceipts,
                importExpired:run.importExpiresAt!==undefined&&Date.now()>=run.importExpiresAt,
                handoffAvailable:Boolean(run.handoffArtifact&&run.importExpiresAt!==undefined&&Date.now()<run.importExpiresAt),
                continuationEnabled:this.canContinue(run.scope,saved,receipt as SavedImport|undefined)};
        });
    }

    recoverHandoff(runId:string,packetSha256:string) {
        if (!this.journal) throw new Error('Durable assisted operation is unavailable.');
        const {run,base}=this.durableRun(runId,packetSha256);
        return this.withLease(run.scope,worker=>{
            const saved=this.journal!.recover(run.scope,base.sha256,worker);
            if (!run.handoffArtifact || saved.importIntent) throw new Error('No pending assisted handoff is available.');
            return this.grants.withOperation(run.scope,worker.owner,worker.fence,'assisted.export',
                ()=>this.read<{review:PlanInput;approval:ReturnType<typeof approvePlan>}>(run.handoffArtifact!));
        });
    }

    private canContinue(scope:ExecutionScope,state:ReturnType<AssistedPersistence['recover']>,receipt?:SavedImport) {
        if (!receipt?.integrated || !receipt.sha256) return false;
        if (!state.publicationPayloads) return receipt.acceptance?.passed===true;
        if (!state.publicationReceipts.evidence || state.pendingPublication!==null) return false;
        const publication=this.read<{runId:string;mode:string;outcome:string}>(state.publicationReceipts.evidence);
        return publication.runId===scope.runId && publication.mode==='assisted-user-reported' && publication.outcome==='completed';
    }

    private durableContinuation(continuation:Continuation) {
        const {run,base,rootRevision}=this.durableRun(continuation.runId,continuation.packetSha256);
        const manifest=this.withLease(run.scope,worker=>{
            const saved=this.journal!.recover(run.scope,base.sha256,worker);
            const receipt=saved.importReceipt?this.read<SavedImport>(saved.importReceipt.evidenceSha256):undefined;
            if (!this.canContinue(run.scope,saved,receipt)) throw new Error('The assisted integration is not eligible for continuation.');
            const {verified}=inspectSources(receipt!.integrated,receipt!.sha256);
            if (canonicalJson(verified.files.map(file=>file.path))!==canonicalJson(base.files.map(file=>file.path))) {
                throw new Error('The integrated source scope is stale.');
            }
            return verified;
        });
        return {manifest,rootRevision};
    }

    async intake(requirement: string, criteria: string[], continuation?: Continuation,
        workflowRequest?: {mode:unknown;editablePaths:string[]}) {
        if (typeof requirement !== 'string' || !requirement.trim() || requirement.length > 2048 ||
            !Array.isArray(criteria) || criteria.length > 12 ||
            criteria.some(criterion => typeof criterion !== 'string' || !criterion.trim() || criterion.length > 512)) {
            throw new Error('Provide a requirement and bounded explicit acceptance criteria.');
        }
        const workflow = workflowRequest && suggestWorkflow(requirement,workflowRequest.mode,criteria.length,
            workflowRequest.editablePaths,criteria);
        const continued=this.durable && continuation ? this.durableContinuation(continuation) : undefined;
        if (continuation && !continued) {
            if (!continuation.workspace || !this.active || this.active.scope.runId !== continuation.runId ||
                this.active.scope.packetSha256 !== continuation.packetSha256) throw new Error('The assisted run is stale.');
            this.current(continuation.packetSha256);
        }
        const generation = ++this.generation;
        if (!continuation) {
            this.draft = undefined;
            this.pending = undefined;
            this.active = undefined;
        }
        const root = continued ? this.repoRoot : continuation?.workspace ?? this.repoRoot;
        const source = continued?.manifest ?? captureSources(root, this.paths);
        if (continuation && !continued && continuation.sourceRevision!==source.sha256) throw new Error('The integrated source is stale.');
        const expectedRootRevision=continued?.rootRevision??source.sha256;
        const project = this.projectId === undefined ? undefined : await fetchChatLedgerContext(this.projectId);
        if (generation !== this.generation || captureSources(root, this.paths).sha256 !== expectedRootRevision) {
            throw new Error('The planning source or request has changed.');
        }
        if (continuation && !continued) this.current(continuation.packetSha256);
        const { workspace } = restoreSources(source, source.sha256);
        try {
            const explain = new ExplainEngine(workspace).explain(requirement, {
                chatLedgerSnapshot: project,
                authoritativeSpec: criteria.length ? { authoritativeAcceptanceCriteria: criteria } : undefined,
            });
            const packet = freezePacket(explain, source.sha256);
            this.repoRoot = root;
            this.pending = this.active = undefined;
            this.draft = { packet, revision: source.sha256, projectContents: snapshotContents(project),workflow,
                durableSource:this.durable?{manifest:source,rootRevision:expectedRootRevision}:undefined };
            return { packetSha256: packet.sha256, sourceRevision: source.sha256,
                consideredFiles: source.files.map(file => file.path), projectId: project?.project.id ?? null,
                ...(workflow&&{workflow}),
                projectContext:project ? {
                    name:project.project.name, tasks:project.tasks.items.map(task=>({title:task.title,status:task.status})),
                } : null };
        } finally {
            const resolved = fs.realpathSync(workspace);
            if (resolved === workspace && path.dirname(resolved) === fs.realpathSync(os.tmpdir()) &&
                path.basename(resolved).startsWith('framer-restore-')) fs.rmSync(resolved, { recursive: true });
        }
    }

    private current(packetSha256: string) {
        if (!this.draft || this.draft.packet.sha256 !== packetSha256 ||
            captureSources(this.repoRoot, this.paths).sha256 !== (this.draft.durableSource?.rootRevision??this.draft.revision)) {
            throw new Error('The planning packet or source is stale.');
        }
        return this.draft;
    }

    packet(packetSha256: string) { return this.current(packetSha256).packet; }

    hasIntegratedRevision(workspace:string, revision:string) {
        return captureSources(workspace,this.paths).sha256===revision;
    }

    review(packetSha256: string, proposal: unknown) {
        if (this.active) throw new Error('This plan was already dispatched. Start a new intake.');
        const { packet, revision } = this.current(packetSha256);
        this.pending = undefined;
        this.active = undefined;
        const input = { schemaVersion: 1, packet, proposal };
        const review = reviewPlan(input, { expectedRevision: revision, expectedSha256: packetSha256 });
        this.pending = { input, proposalSha256: review.proposalSha256 };
        return review;
    }

    private async checkedReview(packetSha256: string, proposalSha256: string) {
        const draft = this.current(packetSha256);
        const pending = this.pending;
        if (!pending || pending.proposalSha256 !== proposalSha256) throw new Error('Review the current proposal before approving.');
        if (this.projectId !== undefined && snapshotContents(await fetchChatLedgerContext(this.projectId)) !== draft.projectContents) {
            throw new Error('The selected project context has changed.');
        }
        if (this.current(packetSha256) !== draft || this.pending !== pending) throw new Error('Review the current proposal before approving.');
        return { draft, pending };
    }

    async approve(packetSha256: string, proposalSha256: string, mode: string) {
        const { draft, pending } = await this.checkedReview(packetSha256, proposalSha256);
        if (draft.workflow && !draft.workflow.canDispatch) throw new Error('This workflow is advisory. Start an explicit implementation intake before approval.');
        if (pending !== this.pending || this.active) throw new Error('The current proposal has changed or was already dispatched.');
        const approval = approvePlan(pending.input, {
            expectedRevision: draft.revision, expectedSha256: packetSha256, expectedProposalSha256: proposalSha256,
            mode, approvalKey: this.approvalKey,
        });
        pending.approval = approval;
        return approval;
    }

    async dispatch(packetSha256: string, proposalSha256: string, approval: unknown) {
        const { draft, pending } = await this.checkedReview(packetSha256, proposalSha256);
        if (draft.workflow && !draft.workflow.canDispatch) throw new Error('This workflow is advisory. Start an explicit implementation intake before dispatch.');
        const signed = pending.approval;
        if (this.pending !== pending || this.active || !signed || signed.mode !== 'assisted' ||
            !approval || typeof approval !== 'object' || !('signature' in approval) || approval.signature !== signed.signature) {
            throw new Error('A current unused assisted approval is required.');
        }
        const scope: ExecutionScope = { mode: 'assisted', runId: randomUUID(), ownerId: this.principal,
            projectId: this.projectId ?? null, sourceRevision: draft.revision, packetSha256, proposalSha256,
            operations: ['assisted.export', 'assisted.import'] };
        const permit = this.grants.issue(scope, { bundle: pending.input, approval, approvalKey: this.approvalKey,
            expiresAt: Math.min(signed.expiresAt, Date.now() + 300_000) });
        const handoff={review:pending.input,approval:signed};
        const fence = this.ledger.transaction(() => {
            const inserted = this.ledger.prepare('INSERT OR IGNORE INTO assisted_dispatch VALUES (?, ?, 0)').run(signed.signature, scope.runId);
            if (!inserted.changes) throw new Error('The assisted approval was already dispatched.');
            const lease = this.leases.acquire(scope.runId, this.principal, 'dispatch', this.journal?15_000:300_000);
            if (lease.status !== 'applied') throw new Error('Assisted dispatch lease unavailable.');
            if (this.journal) {
                this.journal.admit(scope,draft.revision,{owner:this.principal,fence:lease.lease.fence},permit);
                const source=draft.durableSource!;
                const record = {scope,packet:draft.packet,baseArtifact:this.store(source.manifest),rootRevision:source.rootRevision,
                    handoffArtifact:this.store(handoff),importExpiresAt:permit.expiresAt,
                    ...(draft.projectContents===undefined?{}:{projectContents:draft.projectContents})};
                this.ledger.prepare('INSERT INTO assisted_run_artifact_v1 VALUES (?,?)').run(scope.runId,this.store(record));
            } else this.grants.consume(permit, scope, this.principal, lease.lease.fence);
            return lease.lease.fence;
        }).immediate();
        const bundle = this.grants.withOperation(scope, this.principal, fence, 'assisted.export',
            () => handoff);
        if (this.journal) this.leases.release(scope.runId,this.principal,fence,randomUUID());
        this.active = { scope, fence };
        return { mode: 'assisted' as const, runId: scope.runId, bundle };
    }

    async withAssistedImport<T>(runId: string, packetSha256: string, apply: (input: {
        base: ReturnType<typeof captureSources>; packet: ReturnType<typeof freezePacket>; baseSha256: string; packetSha256: string;
    }) => T, immutableInput?: unknown) {
        if (this.journal) {
            const {run}=this.durableRun(runId,packetSha256);
            if (this.projectId !== undefined && snapshotContents(await fetchChatLedgerContext(this.projectId))!==run.projectContents) {
                throw new Error('The selected project context has changed.');
            }
            const {base}=this.durableRun(runId,packetSha256);
            if (immutableInput===undefined) throw new Error('An exact assisted import identity is required.');
            const fingerprint=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
            const intent={replacementSha256:fingerprint(immutableInput),protectedSha256:fingerprint(base)};
            return this.withLease(run.scope,worker=>{
                const state=this.journal!.recover(run.scope,base.sha256,worker);
                if (state.importIntent) {
                    if (canonicalJson(state.importIntent)!==canonicalJson(intent)) throw new Error('Conflicting assisted import.');
                    if (!state.importReceipt) throw new Error('Assisted import is ambiguous. Start a new approved run.');
                    return this.read<T>(state.importReceipt.evidenceSha256);
                }
                this.grants.requireOperation(run.scope,worker.owner,worker.fence,'assisted.import');
                this.store(immutableInput);
                this.store(base);
                return this.applyDurable(run,base,worker,intent,apply);
            });
        }
        const active = this.active;
        if (!active || active.scope.runId !== runId || active.scope.packetSha256 !== packetSha256) {
            throw new Error('Unknown assisted dispatch.');
        }
        await this.checkedReview(packetSha256, active.scope.proposalSha256);
        if (this.active !== active) throw new Error('The dispatched plan has changed.');
        return this.grants.withOperation(active.scope, this.principal, active.fence, 'assisted.import', () => {
            const base = captureSources(this.repoRoot, this.paths);
            if (base.sha256 !== active.scope.sourceRevision) throw new Error('The dispatched source is stale.');
            const packet = this.current(packetSha256).packet;
            const consumed = this.ledger.prepare('UPDATE assisted_dispatch SET imported=1 WHERE run=? AND imported=0').run(runId);
            if (!consumed.changes) throw new Error('The assisted contribution was already imported.');
            return apply({ base, packet, baseSha256: base.sha256, packetSha256 });
        });
    }

    private applyDurable<T>(run:RunRecord,base:ReturnType<typeof captureSources>,worker:{owner:string;fence:number},
        intent:{replacementSha256:string;protectedSha256:string},
        apply:(input:{base:ReturnType<typeof captureSources>;packet:RunRecord['packet'];baseSha256:string;packetSha256:string})=>T) {
        this.journal!.beginImport(run.scope,base.sha256,worker,intent);
        const result=apply({base,packet:run.packet,baseSha256:base.sha256,packetSha256:run.scope.packetSha256});
        const evidenceSha256=this.store(result);
        this.journal!.recordImport(run.scope,base.sha256,worker,intent,
            {artifactSha256:intent.replacementSha256,evidenceSha256,provenance:'assisted-user-reported'});
        return result;
    }

    storePublication(value:unknown) { return this.store(value); }
    readPublication<T>(sha:string) { return this.read<T>(sha); }

    async withDurablePublication<T>(runId:string,packetSha256:string,
        action:(journal:AssistedPersistence,scope:ExecutionScope,worker:{owner:string;fence:number})=>Promise<T>) {
        if (!this.journal) throw new Error('Durable assisted operation is unavailable.');
        const {run}=this.durableRun(runId,packetSha256);
        const owner=randomUUID();
        const claim=this.leases.acquire(runId,owner,randomUUID(),60_000);
        if (claim.status!=='applied') throw new Error('Assisted run is busy.');
        try { return await action(this.journal,run.scope,{owner,fence:claim.lease.fence}); }
        finally { this.leases.release(runId,owner,claim.lease.fence,randomUUID()); }
    }
}
