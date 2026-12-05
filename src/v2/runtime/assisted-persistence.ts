import type Database from 'better-sqlite3';
import { canonicalJson } from './packet-seal';
import { ExecutionAuthorizationStore, type ExecutionScope } from './execution-authorization';
import { RunLeaseStore } from './run-lease';

type Worker = { owner: string; fence: number };
type ImportIntent = { replacementSha256: string; protectedSha256: string };
type ImportReceipt = { artifactSha256: string; evidenceSha256: string; provenance: 'assisted-user-reported' };
const stages = ['checkpoint', 'observation', 'evidence'] as const;
type Stage = typeof stages[number];
type Publication = Record<Stage, string>;
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function hashes(value: unknown, keys: readonly string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid assisted journal payload.');
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== keys.length ||
        keys.some(key => !Object.hasOwn(record, key) || typeof record[key] !== 'string' || !digest.test(record[key]))) {
        throw new Error('Invalid assisted journal digests.');
    }
    return canonicalJson(record);
}

/**
 * Operational journal over a caller-owned SQLite connection. Trusted callers authenticate the
 * project/owner, independently validate current source and bind exact remote payload digests.
 * Reconciliation records evidence of an already admitted action. It never executes an action.
 */
export class AssistedPersistence {
    private readonly grants: ExecutionAuthorizationStore;
    private readonly leases: RunLeaseStore;

    constructor(private readonly db: Database.Database, key: string, clock: () => number = Date.now) {
        this.grants = new ExecutionAuthorizationStore(db, key, clock);
        this.leases = new RunLeaseStore(db, clock);
        db.exec(`
            CREATE TABLE IF NOT EXISTS assisted_journal_v1 (
                run TEXT PRIMARY KEY, scope TEXT NOT NULL, permit_id TEXT NOT NULL UNIQUE,
                import_intent TEXT, import_receipt TEXT, publish_target TEXT, publish_payloads TEXT
            ) STRICT;
            CREATE TABLE IF NOT EXISTS assisted_publication_receipt_v1 (
                run TEXT NOT NULL, stage TEXT NOT NULL, receipt TEXT NOT NULL,
                PRIMARY KEY(run, stage)
            ) STRICT;
        `);
    }

    private identity(scope: ExecutionScope, currentRevision: string) {
        if (scope.mode !== 'assisted' || currentRevision !== scope.sourceRevision) {
            throw new Error('Assisted scope or source is stale.');
        }
        return canonicalJson({ ...scope, operations: [...scope.operations].sort() });
    }

    admit(scope: ExecutionScope, currentRevision: string, worker: Worker, signedPermit: unknown) {
        const identity = this.identity(scope, currentRevision);
        return this.leases.withOwnership(scope.runId, worker.owner, worker.fence, () => {
            const grant = this.grants.consume(signedPermit, scope, worker.owner, worker.fence);
            this.db.prepare('INSERT INTO assisted_journal_v1 (run, scope, permit_id) VALUES (?, ?, ?)')
                .run(scope.runId, identity, grant.authorizationId);
            return grant.authorizationId;
        });
    }

    private row(scope: ExecutionScope, currentRevision: string) {
        const identity = this.identity(scope, currentRevision);
        const row = this.db.prepare('SELECT * FROM assisted_journal_v1 WHERE run = ?').get(scope.runId) as {
            scope: string; import_intent: string | null; import_receipt: string | null;
            publish_target: string | null; publish_payloads: string | null;
        } | undefined;
        if (!row || row.scope !== identity) throw new Error('Unknown assisted run scope.');
        return row;
    }

    beginImport(scope: ExecutionScope, currentRevision: string, worker: Worker, intent: ImportIntent) {
        const payload = hashes(intent, ['replacementSha256', 'protectedSha256']);
        return this.grants.withOperation(scope, worker.owner, worker.fence, 'assisted.import', () => {
            const row = this.row(scope, currentRevision);
            if (row.import_intent !== null && row.import_intent !== payload) throw new Error('Conflicting assisted import intent.');
            if (row.import_intent !== null) return { created: false };
            this.db.prepare('UPDATE assisted_journal_v1 SET import_intent = ? WHERE run = ?').run(payload, scope.runId);
            return { created: true };
        });
    }

    recordImport(scope: ExecutionScope, currentRevision: string, worker: Worker, intent: ImportIntent, receipt: ImportReceipt) {
        const payload = hashes(intent, ['replacementSha256', 'protectedSha256']);
        const { provenance, ...digests } = receipt;
        if (provenance !== 'assisted-user-reported') throw new Error('Invalid assisted provenance.');
        const encoded = canonicalJson({ ...JSON.parse(hashes(digests, ['artifactSha256', 'evidenceSha256'])), provenance });
        return this.leases.withOwnership(scope.runId, worker.owner, worker.fence, () => {
            const row = this.row(scope, currentRevision);
            if (row.import_intent !== payload) throw new Error('No identical admitted assisted import.');
            if (row.import_receipt !== null && row.import_receipt !== encoded) throw new Error('Conflicting assisted import receipt.');
            if (row.import_receipt !== null) return { created: false };
            this.db.prepare('UPDATE assisted_journal_v1 SET import_receipt = ? WHERE run = ?').run(encoded, scope.runId);
            return { created: true };
        });
    }

    confirmPublication(scope: ExecutionScope, currentRevision: string, worker: Worker,
        target: { repositoryId: string; taskId: string }, payloads: Publication) {
        if (scope.projectId === null || !uuid.test(target.repositoryId) || !uuid.test(target.taskId) ||
            Object.keys(target).length !== 2) throw new Error('Invalid assisted publication target.');
        const encodedTarget = canonicalJson(target);
        const encodedPayloads = hashes(payloads, stages);
        return this.leases.withOwnership(scope.runId, worker.owner, worker.fence, () => {
            const row = this.row(scope, currentRevision);
            if (!row.import_receipt) throw new Error('Assisted import receipt is required.');
            if (row.publish_payloads !== null) {
                if (row.publish_target !== encodedTarget || row.publish_payloads !== encodedPayloads) {
                    throw new Error('Conflicting assisted publication.');
                }
                return { created: false };
            }
            this.db.prepare('UPDATE assisted_journal_v1 SET publish_target = ?, publish_payloads = ? WHERE run = ?')
                .run(encodedTarget, encodedPayloads, scope.runId);
            return { created: true };
        });
    }

    recordPublication(scope: ExecutionScope, currentRevision: string, worker: Worker,
        stage: Stage, payloadSha256: string, receiptSha256: string) {
        if (!stages.includes(stage) || !digest.test(payloadSha256) || !digest.test(receiptSha256)) {
            throw new Error('Invalid assisted publication receipt.');
        }
        return this.leases.withOwnership(scope.runId, worker.owner, worker.fence, () => {
            const row = this.row(scope, currentRevision);
            if (!row.publish_payloads || JSON.parse(row.publish_payloads)[stage] !== payloadSha256) {
                throw new Error('No identical confirmed publication payload.');
            }
            const previous = this.db.prepare('SELECT stage, receipt FROM assisted_publication_receipt_v1 WHERE run = ?')
                .all(scope.runId) as { stage: Stage; receipt: string }[];
            const existing = previous.find(item => item.stage === stage);
            if (existing) {
                if (existing.receipt !== receiptSha256) throw new Error('Conflicting publication receipt.');
                return { created: false };
            }
            if (stages[previous.length] !== stage) throw new Error('Assisted publication stages are out of order.');
            this.db.prepare('INSERT INTO assisted_publication_receipt_v1 VALUES (?, ?, ?)').run(scope.runId, stage, receiptSha256);
            return { created: true };
        });
    }

    recover(scope: ExecutionScope, currentRevision: string, worker: Worker) {
        return this.leases.withOwnership(scope.runId, worker.owner, worker.fence, () => {
            const row = this.row(scope, currentRevision);
            const receipts = this.db.prepare('SELECT stage, receipt FROM assisted_publication_receipt_v1 WHERE run = ?')
                .all(scope.runId) as { stage: Stage; receipt: string }[];
            return {
                importIntent: row.import_intent ? JSON.parse(row.import_intent) as ImportIntent : null,
                importReceipt: row.import_receipt ? JSON.parse(row.import_receipt) as ImportReceipt : null,
                publicationTarget: row.publish_target ? JSON.parse(row.publish_target) as { repositoryId: string; taskId: string } : null,
                publicationPayloads: row.publish_payloads ? JSON.parse(row.publish_payloads) as Publication : null,
                publicationReceipts: Object.fromEntries(receipts.map(({ stage, receipt }) => [stage, receipt])),
                pendingPublication: row.publish_payloads ? stages.find(stage => !receipts.some(item => item.stage === stage)) ?? null : null,
            };
        });
    }
}
