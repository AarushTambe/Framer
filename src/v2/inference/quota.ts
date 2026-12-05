import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

const safeId = /^[a-zA-Z0-9_-]{1,96}$/;
const count = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;

export interface QuotaWindow {
    provider: string;
    account: string;
    group: string;
    start: number;
    end: number;
    limit: number | null;
    observed: number | null;
    pricing: 'verified-zero' | 'paid' | 'unknown';
    cooldownUntil?: number;
}

interface ReservationDimension {
    window: QuotaWindow;
    units: number;
}

interface AllocationIdentity {
    requestDigest: string;
    routeId: string;
}

const allocationDigest = /^[a-f0-9]{64}$/;

class UnavailableDimension extends Error {
    constructor(readonly result: { status: 'denied'; reason: string } | { status: 'queued'; retryAt: number }) {
        super('Quota dimension unavailable.');
    }
}

export class QuotaLedger {
    constructor(private readonly db: Database.Database) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS inference_reservations_v1 (
                id TEXT PRIMARY KEY,
                scope TEXT NOT NULL,
                reserved INTEGER NOT NULL,
                charged INTEGER CHECK (charged >= 0),
                usage_known INTEGER CHECK (usage_known IN (0, 1))
            );
            CREATE INDEX IF NOT EXISTS inference_reservations_scope_v1 ON inference_reservations_v1(scope);
            CREATE TABLE IF NOT EXISTS inference_windows_v1 (
                quota_group TEXT NOT NULL,
                start INTEGER NOT NULL,
                end INTEGER NOT NULL,
                PRIMARY KEY (quota_group, start, end)
            );
            CREATE TABLE IF NOT EXISTS inference_batches_v1 (
                id TEXT PRIMARY KEY,
                dimensions TEXT NOT NULL
            );
        `);
    }

    // All models that draw from the same provider account quota use the same group.
    // The trusted registry supplies one explicit window and reconciled external usage for a group.
    reserve(id: string, window: QuotaWindow, estimate: number, now: number) {
        const { provider, account, group, start, end, limit, observed, pricing, cooldownUntil } = window;
        if (![id, provider, account, group].every((value) => safeId.test(value)) || !count(estimate) || estimate === 0 ||
            ![start, end, now, cooldownUntil ?? 0].every((value) => Number.isSafeInteger(value) && value >= 0) ||
            start >= end || (limit !== null && !count(limit)) || (observed !== null && !count(observed))) {
            throw new Error('Invalid quota reservation or window.');
        }
        const groupKey = JSON.stringify([provider, account, group]);
        const scope = JSON.stringify([provider, account, group, start, end]);
        return this.db.transaction(() => {
            const previous = this.db.prepare('SELECT scope, reserved, charged FROM inference_reservations_v1 WHERE id = ?')
                .get(id) as { scope: string; reserved: number; charged: number | null } | undefined;
            if (previous) {
                if (previous.scope !== scope || previous.reserved !== estimate) throw new Error('Quota reservation identity conflict.');
                return { status: 'replay' as const, pending: previous.charged === null };
            }
            if (pricing !== 'verified-zero') return { status: 'denied' as const, reason: 'pricing' };
            if (limit === null || observed === null || now < start || now >= end) {
                return { status: 'denied' as const, reason: 'unknown-or-expired-window' };
            }
            if (cooldownUntil !== undefined && now < cooldownUntil) {
                return { status: 'queued' as const, retryAt: Math.min(cooldownUntil, end) };
            }
            const overlap = this.db.prepare(`SELECT 1 FROM inference_windows_v1 WHERE quota_group = ?
                AND start < ? AND end > ? AND (start <> ? OR end <> ?) LIMIT 1`)
                .get(groupKey, end, start, start, end);
            if (overlap) return { status: 'denied' as const, reason: 'overlapping-window' };
            const { held } = this.db.prepare(`SELECT COALESCE(SUM(COALESCE(charged, reserved)), 0) AS held
                FROM inference_reservations_v1 WHERE scope = ?`).get(scope) as { held: number };
            if (observed + held + estimate > limit) return { status: 'queued' as const, retryAt: end };
            this.db.prepare('INSERT OR IGNORE INTO inference_windows_v1 VALUES (?, ?, ?)').run(groupKey, start, end);
            this.db.prepare('INSERT INTO inference_reservations_v1 (id, scope, reserved) VALUES (?, ?, ?)')
                .run(id, scope, estimate);
            return { status: 'reserved' as const };
        }).immediate();
    }

    settle(id: string, actual: number | null) {
        if (!safeId.test(id) || (actual !== null && (!Number.isSafeInteger(actual) || actual < 0))) {
            throw new Error('Invalid quota settlement.');
        }
        return this.db.transaction(() => {
            const row = this.db.prepare('SELECT reserved, charged, usage_known FROM inference_reservations_v1 WHERE id = ?')
                .get(id) as { reserved: number; charged: number | null; usage_known: number | null } | undefined;
            if (!row) throw new Error('Unknown quota reservation.');
            const charged = actual ?? row.reserved;
            const known = actual !== null;
            if (row.charged !== null && (row.charged !== charged || row.usage_known !== Number(known))) {
                throw new Error('Quota settlement conflict.');
            }
            this.db.prepare('UPDATE inference_reservations_v1 SET charged = ?, usage_known = ? WHERE id = ? AND charged IS NULL')
                .run(charged, Number(known), id);
            return { charged, known };
        }).immediate();
    }

    private batchKeys(id: string, quotaKeys: readonly string[]) {
        return quotaKeys.map((key)=>({key,id:createHash('sha256').update(JSON.stringify([id,key])).digest('hex')}));
    }

    private batchReceipts(keys: ReturnType<QuotaLedger['batchKeys']>) {
        const lookup = this.db.prepare('SELECT charged FROM inference_reservations_v1 WHERE id = ?');
        return keys.map(entry=>{
            const row = lookup.get(entry.id) as { charged: number | null } | undefined;
            if (!row) throw new Error('Quota batch receipt is incomplete.');
            return {...entry,pending:row.charged===null};
        });
    }

    readAllocation(id: string, requestDigest: string) {
        if (typeof id!=='string'||!safeId.test(id) || typeof requestDigest!=='string'||!allocationDigest.test(requestDigest)) {
            throw new Error('Invalid quota allocation identity.');
        }
        const previous = this.db.prepare('SELECT dimensions FROM inference_batches_v1 WHERE id = ?')
            .get(id) as {dimensions:string}|undefined;
        if (!previous) return undefined;
        const record=JSON.parse(previous.dimensions) as {
            requestDigest?:string;routeId?:string;entries?:[string,number,number,number][];
        };
        if (record?.requestDigest!==requestDigest || typeof record.routeId!=='string'||!safeId.test(record.routeId) ||
            !Array.isArray(record.entries) || record.entries.length<1 || record.entries.length>8 ||
            record.entries.some(entry=>!Array.isArray(entry)||typeof entry[0]!=='string')) {
            throw new Error('Quota allocation identity conflict.');
        }
        return {status:'replay' as const,routeId:record.routeId,
            dimensions:this.batchReceipts(this.batchKeys(id,record.entries.map(([key])=>key)))};
    }

    reserveBatch(id: string, dimensions: readonly ReservationDimension[], now: number, allocation?: AllocationIdentity) {
        if (!safeId.test(id) || dimensions.length < 1 || dimensions.length > 8) throw new Error('Invalid quota batch.');
        if (allocation && (typeof allocation.requestDigest!=='string'||!allocationDigest.test(allocation.requestDigest)||
            typeof allocation.routeId!=='string'||!safeId.test(allocation.routeId))) {
            throw new Error('Invalid quota allocation identity.');
        }
        const entries = dimensions.map((entry) => ({
            ...entry,
            key: JSON.stringify([entry.window.provider, entry.window.account, entry.window.group]),
        })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        if (new Set(entries.map(({ key }) => key)).size !== entries.length) throw new Error('Duplicate quota dimension.');
        const identityEntries = entries.map(({ key, window, units }) => [key, window.start, window.end, units]);
        const identity = JSON.stringify(allocation?
            {requestDigest:allocation.requestDigest,routeId:allocation.routeId,entries:identityEntries}:identityEntries);
        const keys = this.batchKeys(id,entries.map(({key})=>key));
        try {
            return this.db.transaction(() => {
                if (allocation) {
                    const replay=this.readAllocation(id,allocation.requestDigest);
                    if (replay) return replay;
                }
                const previous = this.db.prepare('SELECT dimensions FROM inference_batches_v1 WHERE id = ?')
                    .get(id) as { dimensions: string } | undefined;
                if (previous) {
                    if (previous.dimensions !== identity) throw new Error('Quota batch identity conflict.');
                    return { status: 'replay' as const, dimensions: this.batchReceipts(keys) };
                }
                entries.forEach(({ window, units }, index) => {
                    const result = this.reserve(keys[index].id, window, units, now);
                    if (result.status === 'replay') throw new Error('Quota reservation identity conflict.');
                    if (result.status !== 'reserved') throw new UnavailableDimension(result);
                });
                this.db.prepare('INSERT INTO inference_batches_v1 (id, dimensions) VALUES (?, ?)').run(id, identity);
                return { status: 'reserved' as const, dimensions: keys };
            }).immediate();
        } catch (error) {
            if (error instanceof UnavailableDimension) return error.result;
            throw error;
        }
    }
}
