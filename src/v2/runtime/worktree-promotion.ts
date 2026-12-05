import {createHash,createHmac} from 'node:crypto';
import type Database from 'better-sqlite3';
import {canonicalJson} from './packet-seal';
import {verifyPlanApproval} from './plan-approval';
import {verifyProjectAcceptance} from './project-runner';
import {inspectSources,type captureSources} from './source-manifest';

type Manifest=ReturnType<typeof captureSources>;
type Acceptance=Parameters<typeof verifyProjectAcceptance>[0];
const digest=/^[a-f0-9]{64}$/;
const gitRevision=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');

export interface Target {
    id:string;
    repositoryId:string;
    revision:string;
    isolated:true;
}
export interface Image {
    /** Platform-validated path identity, including its parent chain and absence or single-link file identity. */
    identity:string;
    contentBase64:string|null;
    mode:number|null;
}
/** Each operation must atomically compare the identity, avoid following aliases and durably record its own outcome. */
export interface AtomicWorktree {
    /** Serializes live mutation and recovery across processes for the exact target. */
    withExclusive<T>(operation:()=>T):T;
    /** Durable target-level single use, shared across journal locations. */
    consumeApproval(id:string):boolean;
    inspect():Target;
    read(file:string):Image;
    assertManifest?(files:readonly [string,string][]):void;
    compareAndSwap(operation:string,file:string,before:Image,after:Pick<Image,'contentBase64'|'mode'>):Image|'conflict';
    operation(operation:string):Image|'conflict'|'not-started'|'unknown';
}
interface Scope {
    runId:string;
    target:Target;
    baseRevision:string;
    candidateRevision:string;
    candidateSha256:string;
    acceptanceSha256:string;
    diffSha256:string;
}

export function promotionApprovalKey(scope:Scope, ownerKey:string) {
    if (!digest.test(ownerKey)) throw new Error('A private promotion signing key is required.');
    return createHmac('sha256',Buffer.from(ownerKey,'hex')).update('framer:promotion-approval:v1\n')
        .update(canonicalJson(scope)).digest('hex');
}

export function renderPromotionReview(original:Manifest,updated:Manifest) {
    const base=inspectSources(original,original.sha256).verified;
    const candidate=inspectSources(updated,updated.sha256).verified;
    const before=new Map(base.files.map(file=>[file.path,file]));
    const text=(bytes:string)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
        .decode(Buffer.from(bytes,'base64'));
    return Buffer.from(canonicalJson(candidate.files.flatMap(file=>{
        const old=before.get(file.path);
        if (old?.sha256===file.sha256) return [];
        return [{path:file.path,before:old?text(old.contentBase64):null,after:text(file.contentBase64)}];
    })));
}

interface Change {file:string; before:Image; after:Pick<Image,'contentBase64'|'mode'>}
interface Row {
    ordinal:number;
    change:string;
    state:'pending'|'applying'|'applied'|'rolling-back'|'rolled-back';
    applied:string|null;
}
const same=(left:unknown,right:unknown)=>canonicalJson(left)===canonicalJson(right);
const contentDigest=(image:Image)=>image.contentBase64===null?null:sha(Buffer.from(image.contentBase64,'base64'));

export function assertPromotionDbDurable(db:Database.Database) {
    const journal=String(db.pragma('journal_mode',{simple:true}));
    if (!['delete','truncate','persist','wal'].includes(journal)) {
        throw new Error('Promotion requires crash-recoverable SQLite journal settings.');
    }
    if (db.inTransaction || Number(db.pragma('synchronous',{simple:true}))<2) {
        throw new Error('Promotion needs durable intents outside an enclosing SQLite transaction.');
    }
}

export class WorktreePromotion {
    constructor(private readonly db:Database.Database,private readonly worktree:AtomicWorktree) {
        if (db.name===':memory:' || Number(db.pragma('synchronous',{simple:true}))<2) {
            throw new Error('Promotion requires a durable private journal.');
        }
        assertPromotionDbDurable(db);
        db.exec(`
            CREATE TABLE IF NOT EXISTS project_promotion_v1 (
                id TEXT PRIMARY KEY, target TEXT NOT NULL, state TEXT NOT NULL,
                base_files TEXT NOT NULL, candidate_files TEXT NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS project_promotion_file_v1 (
                promotion TEXT NOT NULL, ordinal INTEGER NOT NULL, change TEXT NOT NULL,
                state TEXT NOT NULL, applied TEXT, PRIMARY KEY(promotion,ordinal),
                FOREIGN KEY(promotion) REFERENCES project_promotion_v1(id)
            ) STRICT;
        `);
    }

    prepare(options:{
        base:Manifest; candidate:Manifest; scope:Scope; reviewedDiff:Buffer; acceptance:Acceptance;
        acceptanceSignature:string; acceptanceKey:string; ownerKey:string; bundle:unknown; approval:unknown;
        packetSha256:string; proposalSha256:string; packetSourceRevision?:string;
    }) {
        this.assertDurableBoundary();
        const {scope}=options;
        const base=inspectSources(options.base,scope.baseRevision).verified;
        const candidate=inspectSources(options.candidate,scope.candidateRevision).verified;
        const acceptanceSha256=verifyProjectAcceptance(options.acceptance,options.acceptanceSignature,options.acceptanceKey);
        if (scope.target.isolated!==true || !gitRevision.test(scope.target.revision) ||
            !same(scope.target,this.worktree.inspect()) || options.acceptance.runId!==scope.runId ||
            options.acceptance.baseRevision!==base.sha256 || options.acceptance.candidateRevision!==candidate.sha256 ||
            scope.candidateSha256!==sha(canonicalJson(candidate)) || scope.acceptanceSha256!==acceptanceSha256 ||
            options.reviewedDiff.length>4*1024*1024 || scope.diffSha256!==sha(options.reviewedDiff) ||
            !options.reviewedDiff.equals(renderPromotionReview(base,candidate))) {
            throw new Error('Promotion inputs do not match the reviewed verified worktree changes.');
        }
        const binding={expectedRevision:options.packetSourceRevision??base.sha256,expectedSha256:options.packetSha256,
            expectedProposalSha256:options.proposalSha256,mode:'native-podman',allowNativePodman:true,
            approvalKey:promotionApprovalKey(scope,options.ownerKey)};
        verifyPlanApproval(options.bundle,options.approval,binding);
        const id=sha(canonicalJson(options.approval));
        const prior=new Map(base.files.map(file=>[file.path,file.sha256]));
        const next=new Map(candidate.files.map(file=>[file.path,file.sha256]));
        if (base.files.some(file=>!next.has(file.path))) throw new Error('Promotion does not admit file deletions.');
        const changes=candidate.files.filter(file=>file.sha256!==prior.get(file.path)).map(file=>{
            const before=this.worktree.read(file.path);
            if (contentDigest(before)!==(prior.get(file.path)??null)) throw new Error('Worktree conflicts with reviewed source.');
            return {file:file.path,before,after:{contentBase64:file.contentBase64,mode:before.mode??0o644}};
        });
        if (!same(options.acceptance.changedPaths,changes.map(change=>change.file))) {
            throw new Error('Promotion receipt does not cover the exact changed paths.');
        }
        this.assertFiles([...prior],scope.target);
        this.assertDurableBoundary();
        if (!this.worktree.consumeApproval(id)) throw new Error('Promotion approval was already consumed.');
        this.db.transaction(()=>{
            this.db.prepare("INSERT INTO project_promotion_v1 VALUES (?,?,'prepared',?,?)")
                .run(id,canonicalJson(scope.target),canonicalJson([...prior]),canonicalJson([...next]));
            const insert=this.db.prepare("INSERT INTO project_promotion_file_v1 VALUES (?,?,?,'pending',NULL)");
            changes.forEach((change,ordinal)=>insert.run(id,ordinal,canonicalJson(change)));
        }).immediate();
        return id;
    }

    private assertFiles(files:[string,string][],target:Target) {
        if (!same(target,this.worktree.inspect()) || files.some(([file,hash])=>contentDigest(this.worktree.read(file))!==hash)) {
            throw new Error('Worktree source or protected inputs conflict with review.');
        }
    }

    private assertDurableBoundary() {
        assertPromotionDbDurable(this.db);
    }

    /** A trusted host separately authorizes each invocation, including crash recovery. */
    advance(id:string,direction:'apply'|'rollback',assertAuthorized:(binding:{id:string;target:Target;direction:'apply'|'rollback'})=>void) {
        this.assertDurableBoundary();
        return this.worktree.withExclusive(()=>this.advanceExclusive(id,direction,assertAuthorized));
    }

    private advanceExclusive(id:string,direction:'apply'|'rollback',
        assertAuthorized:(binding:{id:string;target:Target;direction:'apply'|'rollback'})=>void) {
        const job=this.db.prepare('SELECT * FROM project_promotion_v1 WHERE id=?').get(id) as
            {target:string;state:string;base_files:string;candidate_files:string}|undefined;
        if (!job) throw new Error('Unknown promotion journal.');
        const setStatus=(state:string)=>this.db.prepare('UPDATE project_promotion_v1 SET state=? WHERE id=?').run(state,id);
        const target=JSON.parse(job.target) as Target;
        const guard=()=>assertAuthorized({id,target:structuredClone(target),direction});
        guard();
        if (job.state==='rolled-back' || (['conflicted','finalized'].includes(job.state) && direction==='apply')) return job.state;
        if (job.state==='rolling-back' && direction==='apply') throw new Error('Finish rollback before starting another promotion.');
        const rows=this.db.prepare('SELECT * FROM project_promotion_file_v1 WHERE promotion=? ORDER BY ordinal').all(id) as Row[];
        const paths=new Set(rows.map(row=>(JSON.parse(row.change) as Change).file));
        const base=JSON.parse(job.base_files) as [string,string][];
        const protectedFiles=base.filter(([file])=>!paths.has(file));
        const update=this.db.prepare('UPDATE project_promotion_file_v1 SET state=?,applied=? WHERE promotion=? AND ordinal=?');
        if (!same(target,this.worktree.inspect())) {setStatus('conflicted');return 'conflicted';}
        if (direction==='apply' && this.worktree.assertManifest) {
            try {
                const expected=new Map(base);
                for (const row of rows) {
                    if (row.state==='pending') continue;
                    const change=JSON.parse(row.change) as Change;
                    const observed=this.worktree.operation(id+'-'+row.ordinal+'-apply');
                    if (observed==='not-started' && row.state==='applying') continue;
                    if (typeof observed==='string' || observed.contentBase64!==change.after.contentBase64 ||
                        observed.mode!==change.after.mode || !same(observed,this.worktree.read(change.file))) {
                        throw new Error('The resumed worktree no longer matches its durable receipt.');
                    }
                    const hash=contentDigest(observed);
                    if (hash===null) expected.delete(change.file);
                    else expected.set(change.file,hash);
                }
                this.worktree.assertManifest([...expected]);
            }
            catch {setStatus('conflicted');return 'conflicted';}
        }
        setStatus(direction==='apply'?'applying':'rolling-back');
        let conflict=false;
        for (const row of direction==='apply'?rows:rows.reverse()) {
            const change=JSON.parse(row.change) as Change;
            const operation=id+'-'+row.ordinal;
            const recover=(kind:'apply'|'rollback',before:Image,after:Pick<Image,'contentBase64'|'mode'>,previous:boolean)=>{
                const opId=operation+'-'+kind;
                const prior=previous?this.worktree.operation(opId):'not-started';
                if (prior!=='not-started') return prior;
                guard();
                this.assertDurableBoundary();
                try {this.assertFiles(kind==='apply'?protectedFiles:[],target);}
                catch {return 'conflict' as const;}
                return this.worktree.compareAndSwap(opId,change.file,before,after);
            };
            let applied=row.applied===null?null:JSON.parse(row.applied) as Image;
            if ((direction==='apply' && row.state==='pending') || row.state==='applying') {
                if (direction==='rollback') {
                    const observed=this.worktree.operation(operation+'-apply');
                    if (observed==='not-started') {update.run('rolled-back',null,id,row.ordinal);continue;}
                    if (typeof observed==='string') {conflict=true;continue;}
                    applied=observed;
                } else {
                    update.run('applying',null,id,row.ordinal);
                    const outcome=recover('apply',change.before,change.after,row.state==='applying');
                    if (typeof outcome==='string') {setStatus('conflicted');return 'conflicted';}
                    update.run('applied',canonicalJson(outcome),id,row.ordinal);
                    continue;
                }
            }
            if (direction==='rollback' && applied && row.state!=='rolled-back') {
                update.run('rolling-back',canonicalJson(applied),id,row.ordinal);
                const outcome=recover('rollback',applied,change.before,row.state==='rolling-back');
                if (typeof outcome==='string') {conflict=true;continue;}
                update.run('rolled-back',null,id,row.ordinal);
            }
        }
        try {
            if (conflict) throw new Error('Worktree contains unresolved conflicts.');
            const expected=direction==='apply'?JSON.parse(job.candidate_files) as [string,string][]:base;
            this.assertFiles(expected,target);
            this.worktree.assertManifest?.(expected);
            if (direction==='apply') {
                const applied=this.db.prepare('SELECT change,applied FROM project_promotion_file_v1 WHERE promotion=?').all(id) as Row[];
                if (applied.some(row=>{
                    const change=JSON.parse(row.change) as Change;
                    const observed=row.applied===null?null:JSON.parse(row.applied) as Image;
                    return !observed || observed.contentBase64!==change.after.contentBase64 ||
                        observed.mode!==change.after.mode || !same(observed,this.worktree.read(change.file));
                })) throw new Error('Promoted file identity no longer matches its durable receipt.');
            }
            if (direction==='rollback' && rows.some(row=>{
                const change=JSON.parse(row.change) as Change;
                return change.before.contentBase64===null && this.worktree.read(change.file).contentBase64!==null;
            })) throw new Error('An expected-absent path contains concurrent work.');
        }
        catch {setStatus('conflicted');return 'conflicted';}
        const complete=direction==='apply'?'finalized':'rolled-back';
        setStatus(complete);
        return complete;
    }
}
