import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {getDb} from '../indexer/db';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest=/^[a-f0-9]{64}$/;
export interface ChatLedgerAssociation {
    origin:string;projectId:string;repositoryId:string;taskId:string;lastSync:string;repositoryObserved:0|1;
}
interface ReviewedDigests {sourceRevision:string;packetSha256:string;proposalSha256:string}

function hasObservedColumn(db:NonNullable<ReturnType<typeof getDb>>) {
    return !!db.prepare("SELECT 1 FROM pragma_table_info('chatledger_association_v1') WHERE name='repository_observed'").get();
}

export function assertChatLedgerRepositoryScope(association:ChatLedgerAssociation,links:readonly {repositoryId:string}[]) {
    if (association.repositoryObserved && !links.some(link=>link.repositoryId===association.repositoryId)) {
        throw new Error('The saved repository observation link is missing from the task context.');
    }
}

function dbFor(repo:string,readonly=true) {
    const state=path.join(fs.realpathSync.native(repo),'.framer');
    const parent=fs.lstatSync(state,{throwIfNoEntry:false});
    if (!parent && readonly) return null;
    if (!parent?.isDirectory() || fs.realpathSync.native(state)!==state) {
        throw new Error('Use an initialized Framer workspace with an ordinary .framer directory.');
    }
    for (const name of ['index.db','index.db-wal','index.db-shm','index.db-journal']) {
        const file=fs.lstatSync(path.join(state,name),{throwIfNoEntry:false});
        if (file && (!file.isFile() || file.nlink!==1)) throw new Error('Framer local state contains a redirected database file.');
    }
    return getDb(repo,{readonly});
}

export function readChatLedgerAssociation(repo:string):ChatLedgerAssociation|undefined {
    const db=dbFor(repo);
    if (!db) return;
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chatledger_association_v1'").get()) return;
        const observed=hasObservedColumn(db)?'repository_observed':'0';
        const row=db.prepare(`SELECT origin,project_id AS projectId,repository_id AS repositoryId,task_id AS taskId,
            last_sync AS lastSync,${observed} AS repositoryObserved FROM chatledger_association_v1 WHERE slot=1`)
            .get() as ChatLedgerAssociation|undefined;
        if (row && (![row.projectId,row.repositoryId,row.taskId].every(item=>uuid.test(item)) ||
            !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(row.origin) || !Number.isFinite(Date.parse(row.lastSync)) ||
            ![0,1].includes(row.repositoryObserved))) {
            throw new Error('The saved ChatLedger association is invalid.');
        }
        return row;
    } finally {db.close();}
}

/** Called only after the exact project and task have been selected and read through ChatLedger. */
export function saveChatLedgerAssociation(repo:string,input:{origin:string;projectId:string;taskId:string;repositoryId?:string;repositoryObserved:boolean}) {
    if (![input.projectId,input.taskId,...(input.repositoryId?[input.repositoryId]:[])].every(item=>uuid.test(item)) ||
        !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(input.origin)) throw new Error('Invalid ChatLedger association selection.');
    const db=dbFor(repo,false)!;
    try {
        return db.transaction(()=>{
            db.exec(`CREATE TABLE IF NOT EXISTS chatledger_association_v1 (
                slot INTEGER PRIMARY KEY CHECK(slot=1), origin TEXT NOT NULL, project_id TEXT NOT NULL,
                repository_id TEXT NOT NULL, task_id TEXT NOT NULL, last_sync TEXT NOT NULL,
                repository_observed INTEGER NOT NULL CHECK(repository_observed IN (0,1))
            ) STRICT`);
            if (!hasObservedColumn(db)) db.exec(`ALTER TABLE chatledger_association_v1 ADD COLUMN
                repository_observed INTEGER NOT NULL DEFAULT 0 CHECK(repository_observed IN (0,1))`);
            const previous=db.prepare('SELECT origin,project_id,repository_id FROM chatledger_association_v1 WHERE slot=1')
                .get() as {origin:string;project_id:string;repository_id:string}|undefined;
            const repositoryId=input.repositoryId ?? (previous?.origin===input.origin && previous.project_id===input.projectId
                ? previous.repository_id:randomUUID());
            const lastSync=new Date().toISOString();
            const repositoryObserved=input.repositoryObserved?1:0;
            db.prepare(`INSERT INTO chatledger_association_v1 VALUES (1,?,?,?,?,?,?) ON CONFLICT(slot) DO UPDATE
                SET origin=excluded.origin,project_id=excluded.project_id,repository_id=excluded.repository_id,
                    task_id=excluded.task_id,last_sync=excluded.last_sync,repository_observed=excluded.repository_observed`)
                .run(input.origin,input.projectId,repositoryId,input.taskId,lastSync,repositoryObserved);
            return {...input,repositoryId,lastSync,repositoryObserved};
        }).immediate();
    } finally {db.close();}
}

export function noteChatLedgerSync(repo:string,association:ChatLedgerAssociation) {
    const db=dbFor(repo,false)!;
    try {
        const lastSync=new Date().toISOString();
        const observed=hasObservedColumn(db)?'repository_observed':'0';
        const update=db.prepare(`UPDATE chatledger_association_v1 SET last_sync=? WHERE slot=1 AND origin=? AND project_id=?
            AND repository_id=? AND task_id=? AND ${observed}=?`).run(lastSync,association.origin,association.projectId,
                association.repositoryId,association.taskId,association.repositoryObserved);
        if (update.changes!==1) throw new Error('The saved ChatLedger association changed during synchronization.');
        return lastSync;
    } finally {db.close();}
}

export function rememberChatLedgerReview(repo:string,bundle:string,record:ReviewedDigests) {
    if (![record.sourceRevision,record.packetSha256,record.proposalSha256].every(value=>digest.test(value))) {
        throw new Error('Invalid sealed ChatLedger review identity.');
    }
    const db=dbFor(repo,false)!;
    try {
        db.exec(`CREATE TABLE IF NOT EXISTS chatledger_review_v1 (
            bundle TEXT PRIMARY KEY, source_revision TEXT NOT NULL, packet_sha256 TEXT NOT NULL, proposal_sha256 TEXT NOT NULL
        ) STRICT`);
        db.prepare('INSERT INTO chatledger_review_v1 VALUES (?,?,?,?)')
            .run(path.resolve(bundle),record.sourceRevision,record.packetSha256,record.proposalSha256);
    } finally {db.close();}
}

export function chatLedgerReviewDigests(repo:string,bundle:string):ReviewedDigests|undefined {
    const db=dbFor(repo);
    if (!db) return;
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chatledger_review_v1'").get()) return;
        const record=db.prepare(`SELECT source_revision AS sourceRevision,packet_sha256 AS packetSha256,proposal_sha256 AS proposalSha256
            FROM chatledger_review_v1 WHERE bundle=?`).get(path.resolve(bundle)) as ReviewedDigests|undefined;
        if (record && !Object.values(record).every(value=>digest.test(value))) throw new Error('The saved review identity is invalid.');
        return record;
    } finally {db.close();}
}
