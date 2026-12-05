import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { runFixturePlan } from './fixture-scheduler';
import { RunLeaseStore } from './run-lease';
import { FixtureRunEvents } from './run-events';

const runId = 'fixture';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const terminals = ['completed', 'cancelled', 'failed'];
const leaseMs = 1500;

export class FixtureWorker {
    private readonly leases: RunLeaseStore;
    private readonly events: FixtureRunEvents;
    private readonly plan: ReturnType<typeof runFixturePlan>;
    private readonly digest: string;

    constructor(private readonly db: Database.Database, input: unknown, initialize = false) {
        this.plan = runFixturePlan(input);
        this.digest = hash(JSON.stringify(input));
        this.leases = new RunLeaseStore(db);
        this.events = new FixtureRunEvents(db);
        if (initialize) db.transaction(() => {
            db.exec('CREATE TABLE fixture_worker_v1 (plan TEXT PRIMARY KEY, cancel_id TEXT)');
            db.prepare('INSERT INTO fixture_worker_v1 VALUES (?, NULL)').run(this.digest);
        }).immediate();
        this.status();
    }

    private inspect() {
        const rows = this.db.prepare('SELECT plan, cancel_id AS cancelId FROM fixture_worker_v1 LIMIT 2').all() as
            { plan: string; cancelId: string | null }[];
        if (rows.length !== 1 || rows[0].plan !== this.digest) throw new Error('Fixture worker plan mismatch.');
        const { cancelId } = rows[0];
        if (cancelId !== null && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(cancelId)) {
            throw new Error('Fixture worker cancellation is corrupt.');
        }
        const { events, partial } = this.events.list(runId, 0, 70);
        let cursor = 0;
        let status: 'ready' | 'running' | 'completed' | 'failed' | 'cancelled' = 'ready';
        let priorFence = 0;
        let cancellationRecorded = false;
        for (const [index, event] of events.entries()) {
            const priorStatus = status;
            let expectedId: string = event.kind;
            let expectedEvidence: string | null = null;
            if (event.kind === 'started' && index === 0) status = 'running';
            else if (priorStatus !== 'running') throw new Error('Fixture worker history is corrupt.');
            else if (event.kind === 'checkpoint' && !cancellationRecorded && cursor < this.plan.results.length) {
                ++cursor;
                expectedId = `step-${cursor}`;
                expectedEvidence = hash(JSON.stringify(this.plan.results[cursor - 1]));
            } else if (event.kind === 'cancel-requested' && cancelId && !cancellationRecorded) cancellationRecorded = true;
            else if (event.kind === 'cancelled' && cancellationRecorded) status = 'cancelled';
            else if (!cancellationRecorded && !cancelId && cursor === this.plan.results.length &&
                event.kind === (this.plan.status === 'passed' ? 'completed' : 'failed')) status = event.kind;
            else throw new Error('Fixture worker history is corrupt.');
            if (event.sequence !== index + 1 || !Number.isSafeInteger(event.fence) || event.fence < Math.max(1, priorFence) ||
                event.eventId !== expectedId || event.evidenceSha256 !== expectedEvidence) {
                throw new Error('Fixture worker history is corrupt.');
            }
            priorFence = event.fence;
        }
        if (partial || (cancellationRecorded && status !== 'cancelled')) throw new Error('Fixture worker history is corrupt.');
        return { mode: 'fixture' as const, status, cursor, cancelId, events,
            results: this.plan.results.slice(0, cursor) };
    }

    status() { return this.db.transaction(() => this.inspect()).deferred(); }

    cancel(requestId: string) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(requestId)) throw new Error('Invalid cancellation request ID.');
        return this.db.transaction(() => {
            const current = this.inspect();
            if (current.cancelId === requestId) return { status: 'accepted', replayed: true };
            if (current.cancelId) return { status: 'already-requested', replayed: false };
            if (terminals.includes(current.status)) return { status: 'terminal', replayed: false };
            this.db.prepare('UPDATE fixture_worker_v1 SET cancel_id = ? WHERE plan = ?').run(requestId, this.digest);
            return { status: 'accepted', replayed: false };
        }).immediate();
    }

    step(owner: string, fence: number) {
        return this.leases.withOwnership(runId, owner, fence, () => {
            const current = this.inspect();
            if (terminals.includes(current.status)) return current;
            if (!current.events.length) this.events.append(runId, owner, fence, 'started', 'started');
            if (current.cancelId) {
                this.events.append(runId, owner, fence, 'cancel-requested', 'cancel-requested');
                this.events.append(runId, owner, fence, 'cancelled', 'cancelled');
            } else if (current.cursor < this.plan.results.length) {
                this.events.append(runId, owner, fence, `step-${current.cursor + 1}`, 'checkpoint',
                    hash(JSON.stringify(this.plan.results[current.cursor])));
            } else {
                const terminal = this.plan.status === 'passed' ? 'completed' : 'failed';
                this.events.append(runId, owner, fence, terminal, terminal);
            }
            return this.inspect();
        });
    }

    async run(report: (state: ReturnType<FixtureWorker['status']>) => void, intervalMs = 100) {
        if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 500) throw new Error('Invalid fixture worker interval.');
        const owner = randomUUID();
        const receipt = this.db.transaction(() => terminals.includes(this.inspect().status) ?
            undefined : this.leases.acquire(runId, owner, randomUUID(), leaseMs)).immediate();
        if (!receipt) { report(this.status()); return; }
        if (receipt.status !== 'applied' || receipt.replayed) throw new Error('Fixture worker lease is busy.');
        const { fence } = receipt.lease;
        try {
            for (;;) {
                const renewed = this.leases.renew(runId, owner, fence, randomUUID(), leaseMs);
                if (renewed.status !== 'applied') throw new Error('Fixture worker lease expired.');
                const state = this.step(owner, fence);
                report(state);
                if (terminals.includes(state.status)) return;
                await setTimeout(intervalMs);
            }
        } finally {
            this.leases.release(runId, owner, fence, randomUUID());
        }
    }
}
