import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {canonicalJson} from './packet-seal';
import {createSourceManifest, inspectSources, restoreSources} from './source-manifest';
import {createHash} from 'node:crypto';
import {assertPromotionDbDurable, type AtomicWorktree, type Image, type Target} from './worktree-promotion';

const digest=/^[a-f0-9]{64}$/;
const relative=/^(?:[\w.-]+\/)*[\w.-]+$/;
const operationId=/^[a-z0-9][a-z0-9-]{0,160}$/;
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
type Outcome=Image|'conflict';
type Entry={file:string;image:string};
const emptySha256=sha(Buffer.alloc(0));

/** An isolated worktree slot. SQLite is the sole writer of its source images. */
export function openWorktreeSnapshot(db:Database.Database,target:Target,base:unknown,baseSha256:string) {
    if (db.name===':memory:' || !path.isAbsolute(db.name) || target.isolated!==true) {
        throw new Error('Worktree snapshots require a durable private database and isolated target.');
    }
    assertPromotionDbDurable(db);
    const database=fs.realpathSync.native(db.name);
    const stat=fs.lstatSync(database);
    if (database!==path.resolve(db.name) || !stat.isFile() || stat.nlink!==1) throw new Error('Use an ordinary snapshot database.');
    const slot=canonicalJson(target);
    const source=inspectSources(base,baseSha256).verified;
    db.exec(`CREATE TABLE IF NOT EXISTS promotion_snapshot_v1 (slot TEXT PRIMARY KEY, base TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS promotion_snapshot_file_v1 (
            slot TEXT NOT NULL, file TEXT NOT NULL, image TEXT NOT NULL, PRIMARY KEY(slot,file)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS promotion_snapshot_receipt_v1 (
            slot TEXT NOT NULL, id TEXT NOT NULL, request TEXT NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY(slot,id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS promotion_snapshot_approval_v1 (
            slot TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(slot,id)
        ) STRICT`);
    const imageRow=db.prepare('SELECT image FROM promotion_snapshot_file_v1 WHERE slot=? AND file=?');
    const images=db.prepare('SELECT file,image FROM promotion_snapshot_file_v1 WHERE slot=? ORDER BY file');
    const replace=db.prepare(`INSERT INTO promotion_snapshot_file_v1 VALUES (?,?,?)
        ON CONFLICT(slot,file) DO UPDATE SET image=excluded.image`);
    const receipt=db.prepare('SELECT request,outcome FROM promotion_snapshot_receipt_v1 WHERE slot=? AND id=?');
    db.transaction(()=>{
        const prior=db.prepare('SELECT base FROM promotion_snapshot_v1 WHERE slot=?').get(slot) as {base:string}|undefined;
        if (prior) {
            if (prior.base!==source.sha256) throw new Error('The isolated snapshot was initialized from a different base.');
            return;
        }
        db.prepare('INSERT INTO promotion_snapshot_v1 VALUES (?,?)').run(slot,source.sha256);
        for (const file of source.files) replace.run(slot,file.path,canonicalJson({
            identity:`base:${file.sha256}`,contentBase64:file.contentBase64,mode:0o644,
        }));
    }).immediate();

    let exclusive=false;
    function read(file:string):Image {
        if (!relative.test(file) || file.split('/').some(part=>['.','..','.git'].includes(part.toLowerCase()))) {
            throw new Error('Invalid isolated snapshot path.');
        }
        inspectSources(createSourceManifest([{path:file,bytes:0,sha256:emptySha256,contentBase64:''}]));
        const row=imageRow.get(slot,file) as {image:string}|undefined;
        return row?JSON.parse(row.image) as Image:{identity:`absent:${file}`,contentBase64:null,mode:null};
    }
    function lookup(id:string) {
        if (!operationId.test(id)) throw new Error('Invalid snapshot operation ID.');
        return receipt.get(slot,id) as {request:string;outcome:string}|undefined;
    }
    function snapshotEntries(override?:{file:string;contentBase64:string|null}) {
        const files=new Map((images.all(slot) as Entry[]).map(({file,image})=>[file,(JSON.parse(image) as Image).contentBase64]));
        if (override) files.set(override.file,override.contentBase64);
        return [...files].flatMap(([file,contentBase64])=>{
            if (contentBase64===null) return [];
            const bytes=Buffer.from(contentBase64,'base64');
            return [{path:file,bytes:bytes.length,sha256:sha(bytes),contentBase64}];
        });
    }
    const swap=db.transaction((id:string,file:string,before:Image,after:Pick<Image,'contentBase64'|'mode'>):Outcome=>{
        const request=canonicalJson({file,before,after});
        const prior=lookup(id);
        if (prior) {
            if (prior.request!==request) throw new Error('Snapshot operation ID belongs to different inputs.');
            return JSON.parse(prior.outcome) as Outcome;
        }
        let outcome:Outcome='conflict';
        if (canonicalJson(read(file))===canonicalJson(before)) {
            if (after.contentBase64===null ? after.mode!==null : after.mode!==0o644 ||
                Buffer.from(after.contentBase64,'base64').toString('base64')!==after.contentBase64) {
                throw new Error('Invalid snapshot file image.');
            }
            const entries=snapshotEntries({file,contentBase64:after.contentBase64});
            let valid=false;
            try {inspectSources(createSourceManifest(entries));valid=true;}
            catch { /* Invalid aliases or bounds are recorded as a durable conflict. */ }
            if (valid) {
                outcome={identity:`operation:${id}`,contentBase64:after.contentBase64,mode:after.mode};
                replace.run(slot,file,canonicalJson(outcome));
            }
        }
        db.prepare('INSERT INTO promotion_snapshot_receipt_v1 VALUES (?,?,?,?)').run(slot,id,request,canonicalJson(outcome));
        return outcome;
    });

    const worktree:AtomicWorktree={
        withExclusive<T>(action:()=>T):T {
            if (exclusive || db.inTransaction) throw new Error('Snapshot promotion cannot nest exclusive operations.');
            // Different database from the images and receipts. Process death releases the OS lock.
            const lockPath=`${database}.promotion-lock.sqlite`;
            const lock=fs.lstatSync(lockPath,{throwIfNoEntry:false});
            if (lock && (!lock.isFile() || lock.nlink!==1 || fs.realpathSync.native(lockPath)!==lockPath)) {
                throw new Error('Use an ordinary snapshot lock database.');
            }
            const gate=new Database(lockPath,{timeout:0});
            try {
                return gate.transaction(()=>{
                    exclusive=true;
                    try {return action();}
                    finally {exclusive=false;}
                }).immediate();
            } finally {gate.close();}
        },
        consumeApproval(id) {
            if (!digest.test(id)) throw new Error('Invalid snapshot approval.');
            assertPromotionDbDurable(db);
            return db.prepare('INSERT OR IGNORE INTO promotion_snapshot_approval_v1 VALUES (?,?)').run(slot,id).changes===1;
        },
        inspect:()=>JSON.parse(slot) as Target,
        read,
        assertManifest(expected) {
            const files=new Map(snapshotEntries().map(file=>[file.path,file.sha256]));
            if (files.size!==expected.length || expected.some(([file,hash])=>files.get(file)!==hash)) {
                throw new Error('Worktree snapshot differs from the exact reviewed manifest.');
            }
        },
        compareAndSwap(id,file,before,after) {
            if (!exclusive) throw new Error('Snapshot replacement requires an exclusive durable operation.');
            assertPromotionDbDurable(db);
            return swap.immediate(id,file,before,after);
        },
        operation(id) {
            const found=lookup(id);
            return found ? JSON.parse(found.outcome) as Outcome : 'not-started';
        },
    };
    return {
        worktree,
        /** Export the exact approved revision to a fresh directory, never to an owner checkout. */
        materialize(expectedSha256:string) {
            return restoreSources(createSourceManifest(snapshotEntries()),expectedSha256);
        },
    };
}
