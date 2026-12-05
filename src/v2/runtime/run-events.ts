import type Database from 'better-sqlite3';
import { RunLeaseStore } from './run-lease';

const types = ['started', 'checkpoint', 'cancel-requested', 'cancelled', 'completed', 'failed'] as const;
type Kind = typeof types[number];
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const hash = /^[a-f0-9]{64}$/;
const nextTypes: Record<Kind, readonly Kind[]> = {
    started: ['checkpoint', 'cancel-requested', 'completed', 'failed'],
    checkpoint: ['checkpoint', 'cancel-requested', 'completed', 'failed'],
    'cancel-requested': ['cancelled', 'failed'],
    cancelled: [], completed: [], failed: [],
};
const maxEvents = 10_000;

type RunEvent = {
    sequence: number; eventId: string; kind: Kind; fence: number; evidenceSha256: string | null;
};

const eventFields = 'sequence, event_id AS eventId, kind, fence, evidence_sha256 AS evidenceSha256';

// Fixture event storage. Authorization and external cancellation delivery belong to the worker service.
export class FixtureRunEvents {
    private readonly leases: RunLeaseStore;

    constructor(private readonly db: Database.Database, private readonly clock:()=>number=Date.now) {
        this.leases = new RunLeaseStore(db, clock);
        db.exec(`
            CREATE TABLE IF NOT EXISTS runtime_fixture_event_v1 (
                run_id TEXT NOT NULL, sequence INTEGER NOT NULL, event_id TEXT NOT NULL,
                kind TEXT NOT NULL, fence INTEGER NOT NULL, evidence_sha256 TEXT,
                PRIMARY KEY (run_id, sequence), UNIQUE (run_id, event_id)
            );
        `);
    }

    /** Workflow recovery writes only the terminal event under its already-validated expired attempt. */
    appendExpiredTerminal(run:string,owner:string,fence:number,kind:'completed'|'failed'|'cancelled',evidenceSha256:string|null=null) {
        if (!this.db.inTransaction || !id.test(run) || !id.test(owner) ||
            !['completed','failed','cancelled'].includes(kind) ||
            (evidenceSha256!==null && !hash.test(evidenceSha256))) throw new Error('Invalid recovery event.');
        const lease=this.db.prepare('SELECT owner,fence,expires_at FROM runtime_lease_v1 WHERE run_id=?').get(run) as
            {owner:string|null;fence:number;expires_at:number}|undefined;
        const last=this.latest(run);
        const now=this.clock();
        if (!Number.isSafeInteger(now) || !lease || lease.owner!==owner || lease.fence!==fence || lease.expires_at>now ||
            !last || last.sequence>=maxEvents || !['started','checkpoint','cancel-requested'].includes(last.kind) ||
            (last.kind==='cancel-requested' && kind==='completed')) throw new Error('Expired terminal event ownership differs.');
        this.db.prepare(`INSERT INTO runtime_fixture_event_v1
            (run_id,sequence,event_id,kind,fence,evidence_sha256) VALUES (?,?,?, ?,?,?)`)
            .run(run,last.sequence+1,'terminal-recovered',kind,fence,evidenceSha256);
    }

    append(run: string, owner: string, fence: number, eventId: string, kind: Kind, evidenceSha256: string | null = null) {
        if (![run, owner, eventId].every((value) => typeof value === 'string' && id.test(value)) ||
            !Number.isSafeInteger(fence) || fence < 1 || !types.includes(kind) ||
            (evidenceSha256 !== null && (typeof evidenceSha256 !== 'string' || !hash.test(evidenceSha256))) ||
            (kind === 'checkpoint' && evidenceSha256 === null)) {
            throw new Error('Invalid fixture run event.');
        }
        return this.leases.withOwnership(run, owner, fence, () => {
            const prior = this.db.prepare(`SELECT ${eventFields} FROM runtime_fixture_event_v1
                WHERE run_id = ? AND event_id = ?`).get(run, eventId) as RunEvent | undefined;
            if (prior) {
                if (prior.kind !== kind || prior.evidenceSha256 !== evidenceSha256) throw new Error('Run event identity conflict.');
                return { event: prior, replayed: true };
            }
            const last = this.db.prepare(`SELECT ${eventFields} FROM runtime_fixture_event_v1
                WHERE run_id = ? ORDER BY sequence DESC LIMIT 1`).get(run) as RunEvent | undefined;
            if (!(last ? nextTypes[last.kind]?.includes(kind) : kind === 'started')) {
                throw new Error('Invalid fixture run event transition.');
            }
            const sequence = (last?.sequence ?? 0) + 1;
            if (sequence > maxEvents) throw new Error('Fixture run event limit reached.');
            this.db.prepare(`INSERT INTO runtime_fixture_event_v1
                (run_id, sequence, event_id, kind, fence, evidence_sha256) VALUES (?, ?, ?, ?, ?, ?)`)
                .run(run, sequence, eventId, kind, fence, evidenceSha256);
            return { event: { sequence, eventId, kind, fence, evidenceSha256 }, replayed: false };
        });
    }

    list(run: string, after = 0, limit = 20) {
        if (typeof run !== 'string' || !id.test(run) || !Number.isInteger(after) || after < 0 || after > maxEvents ||
            !Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new Error('Invalid fixture event page.');
        }
        const rows = this.db.prepare(`SELECT ${eventFields} FROM runtime_fixture_event_v1
            WHERE run_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`).all(run, after, limit + 1) as RunEvent[];
        return { mode: 'fixture' as const, events: rows.slice(0, limit), partial: rows.length > limit };
    }

    latest(run: string) {
        if (typeof run !== 'string' || !id.test(run)) throw new Error('Invalid fixture run ID.');
        return this.db.prepare(`SELECT ${eventFields} FROM runtime_fixture_event_v1
            WHERE run_id = ? ORDER BY sequence DESC LIMIT 1`).get(run) as RunEvent | undefined;
    }
}
