import type Database from 'better-sqlite3';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
const validFence = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const maxTtlMs = 300_000;
type Lease = { owner: string | null; fence: number; expiresAt: number };
type Acquisition = {
    kind: 'acquire'; run: string; owner: string; requestId: string; ttlMs: number;
};
type Change = {
    kind: 'renew' | 'release'; run: string; owner: string; requestId: string; fence: number; ttlMs?: number;
} | { kind: 'revoke'; run: string; fence: number; requestId: string };
type Operation = Acquisition | Change;

export class RunLeaseStore {
    constructor(private readonly db: Database.Database, private readonly clock: () => number = Date.now) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS runtime_lease_v1 (
                run_id TEXT PRIMARY KEY, owner TEXT, fence INTEGER NOT NULL, expires_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_lease_receipt_v1 (
                run_id TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, result TEXT NOT NULL,
                PRIMARY KEY (run_id, request_id)
            );
        `);
    }

    private now() {
        const now = this.clock();
        if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - maxTtlMs) {
            throw new Error('Invalid lease clock.');
        }
        return now;
    }

    private read(run: string) {
        return this.db.prepare('SELECT owner, fence, expires_at AS expiresAt FROM runtime_lease_v1 WHERE run_id = ?')
            .get(run) as Lease | undefined;
    }

    acquire(run: string, owner: string, requestId: string, ttlMs: number) {
        return this.mutate({ kind: 'acquire', run, owner, requestId, ttlMs });
    }

    renew(run: string, owner: string, fence: number, requestId: string, ttlMs: number) {
        return this.mutate({ kind: 'renew', run, owner, fence, requestId, ttlMs });
    }

    release(run: string, owner: string, fence: number, requestId: string) {
        return this.mutate({ kind: 'release', run, owner, fence, requestId });
    }

    // The caller must authorize revocation before invoking this storage primitive.
    revoke(run: string, fence: number, requestId: string) {
        return this.mutate({ kind: 'revoke', run, fence, requestId });
    }

    private mutate(operation: Operation) {
        const { kind, run, requestId } = operation;
        const owner = 'owner' in operation ? operation.owner : null;
        const fence = 'fence' in operation ? operation.fence : null;
        const ttlMs = 'ttlMs' in operation ? operation.ttlMs : undefined;
        if (!validId(run) || !validId(requestId) || (kind !== 'revoke' && !validId(owner)) ||
            (kind !== 'acquire' && !validFence(fence)) ||
            ((kind === 'acquire' || kind === 'renew') &&
                (ttlMs === undefined || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > maxTtlMs))) {
            throw new Error('Invalid run lease request.');
        }
        const identity = JSON.stringify([kind, owner, fence, ttlMs ?? null]);
        return this.db.transaction(() => {
            const prior = this.db.prepare(`SELECT operation, result FROM runtime_lease_receipt_v1
                WHERE run_id = ? AND request_id = ?`).get(run, requestId) as { operation: string; result: string } | undefined;
            if (prior) {
                if (prior.operation !== identity) throw new Error('Run lease request identity conflict.');
                return { status: 'applied' as const, lease: JSON.parse(prior.result) as Lease, replayed: true };
            }
            const now = this.now();
            const current = this.read(run);
            let next: Lease;
            if (kind === 'acquire') {
                if (current?.owner && current.expiresAt > now) return { status: 'busy' as const, retryAt: current.expiresAt };
                const nextFence = (current?.fence ?? 0) + 1;
                if (!Number.isSafeInteger(nextFence)) throw new Error('Run lease fence exhausted.');
                next = { owner, fence: nextFence, expiresAt: now + ttlMs! };
            } else {
                if (!current?.owner || current.expiresAt <= now || current.fence !== fence ||
                    (kind !== 'revoke' && current.owner !== owner)) return { status: 'stale' as const };
                next = kind === 'renew' ? { ...current, expiresAt: now + ttlMs! } :
                    { owner: null, fence: current.fence, expiresAt: 0 };
            }
            this.db.prepare(`INSERT INTO runtime_lease_v1 (run_id, owner, fence, expires_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(run_id) DO UPDATE SET owner=excluded.owner, fence=excluded.fence, expires_at=excluded.expires_at`)
                .run(run, next.owner, next.fence, next.expiresAt);
            this.db.prepare(`INSERT INTO runtime_lease_receipt_v1 (run_id, request_id, operation, result) VALUES (?, ?, ?, ?)`)
                .run(run, requestId, identity, JSON.stringify(next));
            return { status: 'applied' as const, lease: next, replayed: false };
        }).immediate();
    }

    // Only synchronous effects on the same SQLite transaction are fenced.
    withOwnership<T>(run: string, owner: string, fence: number, write: (leaseExpiresAt: number) => T): T {
        if (!validId(run) || !validId(owner) || !validFence(fence)) throw new Error('Invalid run lease identity.');
        return this.db.transaction(() => {
            const requireActive = () => {
                const current = this.read(run);
                if (!current || current.owner !== owner || current.fence !== fence || current.expiresAt <= this.now()) {
                    throw new Error('Run lease is stale.');
                }
                return current.expiresAt;
            };
            const result = write(requireActive());
            if (result && typeof (result as { then?: unknown }).then === 'function') {
                throw new Error('Run lease writes must be synchronous.');
            }
            requireActive();
            return result;
        }).immediate();
    }
}
