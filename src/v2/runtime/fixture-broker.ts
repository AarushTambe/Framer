import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { ExecutionAuthorizationStore, type ExecutionScope } from './execution-authorization';
import { RunBudgetStore, type RunBudgetAmounts } from './run-budget';
import { FixtureRunEvents } from './run-events';
import { RunLeaseStore } from './run-lease';
import { runSupervisedFixture } from './supervised-fixture';

type LeaseOwner = { owner: string; fence: number };
type Attempt = {
    number: number; fence: number; status: string;
};

const fixture = {
    schemaVersion: 1,
    tasks: [{ id: 'verify', outcome: 'pass', dependsOn: [], handoff: { task: { rawTask: 'verify' } } }],
};
const maximumOutput = 64 * 1024;

/** Trusted fixture dispatch only. The fixed supervisor does not supply OS containment. */
export class FixtureBroker {
    private readonly leases: RunLeaseStore;
    private readonly budgets: RunBudgetStore;
    private readonly authorizations: ExecutionAuthorizationStore;
    private readonly events: FixtureRunEvents;

    constructor(private readonly db: Database.Database, authorizationKey: string,
        private readonly clock: () => number = Date.now) {
        this.leases = new RunLeaseStore(db, clock);
        this.budgets = new RunBudgetStore(db, clock);
        this.authorizations = new ExecutionAuthorizationStore(db, authorizationKey, clock);
        this.events = new FixtureRunEvents(db, clock);
        db.exec(`
            CREATE TABLE IF NOT EXISTS runtime_fixture_dispatch_v1 (
                run_id TEXT NOT NULL, number INTEGER NOT NULL, fence INTEGER NOT NULL,
                status TEXT NOT NULL, evidence TEXT,
                PRIMARY KEY (run_id, number)
            ) STRICT;
        `);
    }

    private authorized<T>(scope: ExecutionScope, lease: LeaseOwner, callback: (grant: { expiresAt: number }, leaseExpiresAt: number) => T): T {
        return this.authorizations.withOperation(scope, lease.owner, lease.fence, 'fixture.test', callback);
    }

    admit(scope: ExecutionScope, lease: LeaseOwner, permit: unknown, caps: RunBudgetAmounts) {
        if (scope.mode !== 'fixture') throw new Error('Only deterministic fixture dispatch is available.');
        if (scope.runId === 'fixture') throw new Error('Run ID is reserved for the legacy fixture worker.');
        return this.leases.withOwnership(scope.runId, lease.owner, lease.fence, () => {
            this.authorizations.consume(permit, scope, lease.owner, lease.fence);
            if (this.events.latest(scope.runId)) throw new Error('Fixture broker requires a new run event stream.');
            const budget = this.budgets.initialize(scope.runId, lease.owner, lease.fence, caps);
            if (budget.status !== 'created') throw new Error('Fixture broker requires a new run budget.');
            this.events.append(scope.runId, lease.owner, lease.fence, 'broker-admitted', 'started');
            return budget;
        });
    }

    private last(run: string) {
        return this.db.prepare(`SELECT number, fence, status FROM runtime_fixture_dispatch_v1
            WHERE run_id = ? ORDER BY number DESC LIMIT 1`).get(run) as Attempt | undefined;
    }

    private cancelled(run: string) {
        const kind = this.events.latest(run)?.kind;
        return kind === 'cancel-requested' || kind === 'cancelled';
    }

    requestCancellation(scope: ExecutionScope, lease: LeaseOwner) {
        return this.authorized(scope, lease, () => {
            if (this.cancelled(scope.runId)) return true;
            const event = this.events.latest(scope.runId);
            if (!event || ['completed', 'failed'].includes(event.kind)) return false;
            const last = this.last(scope.runId);
            if (last && !['pending', 'timed-out'].includes(last.status)) return false;
            this.events.append(scope.runId, lease.owner, lease.fence, 'broker-cancel-intent', 'cancel-requested');
            if (last?.status !== 'pending') {
                this.events.append(scope.runId, lease.owner, lease.fence, 'broker-cancelled', 'cancelled');
            }
            return true;
        });
    }

    async dispatch(scope: ExecutionScope, lease: LeaseOwner, timeoutMs: number, fixtureDelayMs = 0) {
        scope = { ...scope, operations: [...scope.operations] };
        lease = { ...lease };
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
            !Number.isInteger(fixtureDelayMs) || fixtureDelayMs < 0 || fixtureDelayMs > 5000) {
            throw new Error('Invalid fixture dispatch limits.');
        }
        const attemptStartedAt = performance.now();
        const admission = this.authorized(scope, lease, ({ expiresAt }, leaseExpiresAt) => {
            const last = this.last(scope.runId);
            const event = this.events.latest(scope.runId);
            if (!event || ['completed', 'failed'].includes(event.kind)) return { status: 'closed' as const };
            if (last?.status === 'pending' && last.fence !== lease.fence) {
                // A reservation cannot show whether its process ever started or actually stopped.
                this.db.prepare(`UPDATE runtime_fixture_dispatch_v1 SET status = 'ambiguous'
                    WHERE run_id = ? AND number = ?`).run(scope.runId, last.number);
                this.events.append(scope.runId, lease.owner, lease.fence, 'broker-ambiguous', 'failed');
                return { status: 'ambiguous' as const };
            }
            if (this.cancelled(scope.runId)) return { status: 'cancelled' as const };
            if (last && last.status !== 'timed-out') return { status: 'closed' as const };
            if (timeoutMs >= expiresAt - this.clock()) return { status: 'denied' as const, reason: 'authorization-window' as const };
            if (timeoutMs >= leaseExpiresAt - this.clock()) return { status: 'denied' as const, reason: 'lease-window' as const };
            const number = (last?.number ?? 0) + 1;
            const reservation = this.budgets.reserve(scope.runId, lease.owner, lease.fence, `fixture-${number}`, {
                wallMs: timeoutMs, toolCalls: 1, modelCalls: 0, modelTokens: 0, retries: last ? 1 : 0,
                outputBytes: maximumOutput,
            });
            if (reservation.status !== 'reserved') {
                if (reservation.status === 'denied' &&
                    ['expired', 'toolCalls', 'retries', 'outputBytes'].includes(reservation.reason)) {
                    const evidenceSha256 = createHash('sha256').update(JSON.stringify(reservation)).digest('hex');
                    this.events.append(scope.runId, lease.owner, lease.fence, 'broker-budget-exhausted', 'failed', evidenceSha256);
                }
                return reservation;
            }
            this.db.prepare(`INSERT INTO runtime_fixture_dispatch_v1 VALUES (?, ?, ?, 'pending', NULL)`)
                .run(scope.runId, number, lease.fence);
            const deadline = Math.min(reservation.deadline, leaseExpiresAt - 1, expiresAt - 1);
            return { ...reservation, deadline, number };
        });
        if (admission.status !== 'reserved') return admission;
        const controller = new AbortController();
        const monotonicDeadline = attemptStartedAt + timeoutMs;
        const remaining = () => Math.floor(Math.min(
            admission.deadline - this.clock(),
            monotonicDeadline - performance.now(),
        ));
        let interrupted = false;
        let expired = false;
        const checkAdmission = () => {
            try {
                const cancelled = this.authorized(scope, lease, () => this.cancelled(scope.runId));
                expired ||= remaining() <= 0;
                if (cancelled || expired) controller.abort();
            } catch {
                interrupted = true;
                controller.abort();
            }
        };
        const monitor = setInterval(checkAdmission, 25);
        try {
            checkAdmission();
            const timeLeft = remaining();
            const evidence = timeLeft > 0 ? await runSupervisedFixture(fixture, {
                timeoutMs: timeLeft, fixtureDelayMs, signal: controller.signal,
            }) : undefined;
            return this.authorized(scope, lease, () => {
                const last = this.last(scope.runId);
                if (last?.number !== admission.number || last.fence !== lease.fence || last.status !== 'pending') {
                    throw new Error('Fixture attempt is stale.');
                }
                const status = this.cancelled(scope.runId) ? 'cancelled' : interrupted ? 'interrupted' :
                    expired || remaining() <= 0 ? 'timed-out' : evidence?.outcome ?? 'timed-out';
                // Late or cancelled output is discarded even when the child had reported success.
                const summary = {
                    started: evidence?.started ?? false, exitCode: evidence?.exitCode ?? null,
                    signal: evidence?.signal ?? null, elapsedMs: evidence?.elapsedMs ?? 0,
                };
                const stored = JSON.stringify(summary);
                this.db.prepare('UPDATE runtime_fixture_dispatch_v1 SET status = ?, evidence = ? WHERE run_id = ? AND number = ?')
                    .run(status, stored, scope.runId, admission.number);
                const kind = status === 'timed-out' ? 'checkpoint' :
                    status === 'cancelled' || status === 'completed' ? status : 'failed';
                const evidenceSha256 = createHash('sha256').update(stored).digest('hex');
                this.events.append(scope.runId, lease.owner, lease.fence, `broker-attempt-${admission.number}`, kind,
                    evidenceSha256);
                return { status, attempt: admission.number, evidence: summary };
            });
        } finally {
            clearInterval(monitor);
        }
    }
}
