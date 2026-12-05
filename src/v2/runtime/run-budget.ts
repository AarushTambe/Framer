import type Database from 'better-sqlite3';
import { RunLeaseStore } from './run-lease';

const counters = ['toolCalls', 'modelCalls', 'modelTokens', 'retries', 'outputBytes'] as const;
const dimensions = ['wallMs', ...counters] as const;
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const maxWallMs = 24 * 60 * 60 * 1000;
const maxCounter = 1_000_000_000;

type Counters = Record<typeof counters[number], number>;
export type RunBudgetAmounts = Counters & { wallMs: number };

interface LedgerRow {
    caps: string;
    spent: string;
    deadline: number;
    lastSeen: number;
}

function amounts(value: unknown): RunBudgetAmounts {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== dimensions.length) {
        throw new Error('Invalid run budget dimensions.');
    }
    const input = value as Record<string, unknown>;
    const normalized = {} as RunBudgetAmounts;
    for (const dimension of dimensions) {
        const value = input[dimension];
        const maximum = dimension === 'wallMs' ? maxWallMs : maxCounter;
        const minimum = dimension === 'wallMs' ? 1 : 0;
        if (!Object.hasOwn(input, dimension) || typeof value !== 'number' ||
            !Number.isSafeInteger(value) || value < minimum || value > maximum) {
            throw new Error('Invalid run budget dimensions.');
        }
        normalized[dimension] = value;
    }
    return normalized;
}

function consume(initial: Counters, change?: Counters): Counters {
    return {
        toolCalls: initial.toolCalls + (change?.toolCalls ?? 0),
        modelCalls: initial.modelCalls + (change?.modelCalls ?? 0),
        modelTokens: initial.modelTokens + (change?.modelTokens ?? 0),
        retries: initial.retries + (change?.retries ?? 0),
        outputBytes: initial.outputBytes + (change?.outputBytes ?? 0),
    };
}

const zero = { toolCalls: 0, modelCalls: 0, modelTokens: 0, retries: 0, outputBytes: 0 };

/** Durable, fenced reservation accounting. A caller must enforce the returned deadline and dispatch maxima. */
export class RunBudgetStore {
    private readonly leases: RunLeaseStore;

    constructor(private readonly db: Database.Database, private readonly clock: () => number = Date.now) {
        this.leases = new RunLeaseStore(db, clock);
        db.exec(`
            CREATE TABLE IF NOT EXISTS runtime_budget_v1 (
                run_id TEXT PRIMARY KEY,
                caps TEXT NOT NULL,
                spent TEXT NOT NULL,
                deadline INTEGER NOT NULL,
                last_seen INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS runtime_budget_receipt_v1 (
                run_id TEXT NOT NULL,
                request_id TEXT NOT NULL,
                maximum TEXT NOT NULL,
                PRIMARY KEY (run_id, request_id)
            ) STRICT;
        `);
    }

    private now() {
        const value = this.clock();
        if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - maxWallMs) {
            throw new Error('Invalid run budget clock.');
        }
        return value;
    }

    private read(run: string) {
        return this.db.prepare('SELECT caps, spent, deadline, last_seen AS lastSeen FROM runtime_budget_v1 WHERE run_id = ?')
            .get(run) as LedgerRow | undefined;
    }

    private checkTime(run: string, state: LedgerRow, now: number) {
        if (!Number.isSafeInteger(state.deadline) || !Number.isSafeInteger(state.lastSeen) ||
            state.deadline < 1 || state.lastSeen < 0) throw new Error('Malformed run budget clock state.');
        if (now < state.lastSeen) return 'clock-regressed' as const;
        this.db.prepare('UPDATE runtime_budget_v1 SET last_seen = ? WHERE run_id = ?').run(now, run);
        if (now >= state.deadline) return 'expired' as const;
    }

    initialize(run: string, owner: string, fence: number, caps: RunBudgetAmounts) {
        const normalized = amounts(caps);
        const identity = JSON.stringify(normalized);
        return this.leases.withOwnership(run, owner, fence, () => {
            const now = this.now();
            const prior = this.read(run);
            if (prior) {
                if (prior.caps !== identity) throw new Error('Run budget caps are immutable.');
                const reason = this.checkTime(run, prior, now);
                if (reason) return { status: 'denied' as const, reason };
                return { status: 'existing' as const, deadline: prior.deadline };
            }
            const deadline = now + normalized.wallMs;
            this.db.prepare('INSERT INTO runtime_budget_v1 VALUES (?, ?, ?, ?, ?)')
                .run(run, identity, JSON.stringify(zero), deadline, now);
            return { status: 'created' as const, deadline };
        });
    }

    reserve(run: string, owner: string, fence: number, requestId: string, maximum: RunBudgetAmounts,
        retain?: RunBudgetAmounts) {
        if (typeof requestId !== 'string' || !id.test(requestId)) throw new Error('Invalid budget request ID.');
        const normalized = amounts(maximum);
        const retained = retain===undefined ? undefined : amounts(retain);
        if (!counters.some(counter => normalized[counter] > 0)) throw new Error('Budget reservation counters are all zero.');
        const identity = JSON.stringify(normalized);
        return this.leases.withOwnership(run, owner, fence, () => {
            const state = this.read(run);
            if (!state) return { status: 'denied' as const, reason: 'uninitialized' as const };
            const now = this.now();
            const time = this.checkTime(run, state, now);
            if (time) return { status: 'denied' as const, reason: time };
            const prior = this.db.prepare('SELECT maximum FROM runtime_budget_receipt_v1 WHERE run_id = ? AND request_id = ?')
                .get(run, requestId) as { maximum: string } | undefined;
            if (prior) {
                if (prior.maximum !== identity) throw new Error('Budget reservation identity conflict.');
                return { status: 'replay' as const };
            }
            if (normalized.wallMs + (retained?.wallMs ?? 0) > state.deadline - now) {
                return { status: 'denied' as const, reason: 'wallMs' as const };
            }
            const caps = amounts(JSON.parse(state.caps));
            const consumed = amounts({ ...JSON.parse(state.spent), wallMs: 1 });
            const spent = consume(consumed, normalized);
            const exhausted = counters.find(counter => spent[counter] + (retained?.[counter] ?? 0) > caps[counter]);
            if (exhausted) return { status: 'denied' as const, reason: exhausted };
            this.db.prepare('UPDATE runtime_budget_v1 SET spent = ? WHERE run_id = ?')
                .run(JSON.stringify(spent), run);
            this.db.prepare('INSERT INTO runtime_budget_receipt_v1 VALUES (?, ?, ?)').run(run, requestId, identity);
            return { status: 'reserved' as const, deadline: now + normalized.wallMs, maximum: normalized };
        });
    }
}
