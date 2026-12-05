import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { parseChatLedgerSnapshot } from '../../core/state/chatledger';
import { canonicalJson } from './packet-seal';
import { verifyPlanApproval } from './plan-approval';
import { RunLeaseStore } from './run-lease';
import { reviewedNativeProject, type NativeProjectBinding } from './native-project';

const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const modeOperations = {
    fixture: ['fixture.test'],
    assisted: ['assisted.export', 'assisted.import'],
    'managed-inventory-pilot': ['managed.inventory-pilot'],
    'native-podman': ['native.podman'],
} as const;
const scopeKeys = ['ownerId', 'projectId', 'runId', 'sourceRevision', 'packetSha256', 'proposalSha256', 'mode', 'operations'];
const permitKeys = ['schemaVersion', 'permitId', 'scope', 'issuedAt', 'expiresAt', 'signature'];

type Mode = keyof typeof modeOperations;
export type ExecutionOperation = typeof modeOperations[Mode][number];
export interface ExecutionScope {
    ownerId: string;
    projectId: string | null;
    taskId?:string;
    runId: string;
    sourceRevision: string;
    packetSha256: string;
    proposalSha256: string;
    mode: Mode;
    operations: readonly ExecutionOperation[];
}
interface ExecutionPermitBody {
    schemaVersion: 1;
    permitId: string;
    scope: ExecutionScope;
    issuedAt: number;
    expiresAt: number;
}
type ExecutionPermit = ExecutionPermitBody & { signature: string };
interface Issuance {
    bundle: unknown;
    approval: unknown;
    approvalKey: string;
    expiresAt: number;
}

function record(raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid execution authorization format.');
    return raw as Record<string, unknown>;
}

function exact(object: Record<string, unknown>, keys: readonly string[]) {
    if (Object.keys(object).length !== keys.length || keys.some(key => !Object.hasOwn(object, key))) {
        throw new Error('Invalid execution authorization format.');
    }
}

function matches(raw: unknown, pattern: RegExp): raw is string {
    return typeof raw === 'string' && pattern.test(raw);
}

function time(raw: unknown): raw is number {
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
}

function parseScope(input: unknown, managedPilot: boolean, nativePacket?: string): ExecutionScope {
    const raw = record(input);
    exact(raw,Object.hasOwn(raw,'taskId')?[...scopeKeys,'taskId']:scopeKeys);
    const { ownerId, projectId, taskId, runId, sourceRevision, packetSha256, proposalSha256, mode, operations } = raw;
    if (mode !== 'fixture' && mode !== 'assisted' && !(managedPilot && mode === 'managed-inventory-pilot') &&
        !(mode === 'native-podman' && nativePacket !== undefined && packetSha256 === nativePacket)) {
        throw new Error('Execution mode is unavailable.');
    }
    const allowed: readonly ExecutionOperation[] = modeOperations[mode];
    if (!matches(ownerId, id) || (projectId !== null && !matches(projectId, uuid)) || !matches(runId, id) ||
        (taskId!==undefined && (!matches(taskId,uuid) || projectId===null || mode!=='native-podman')) ||
        !matches(sourceRevision, revision) || !matches(packetSha256, sha256) || !matches(proposalSha256, sha256) ||
        !Array.isArray(operations) || operations.length < 1 || operations.length > allowed.length) {
        throw new Error('Invalid execution authorization scope.');
    }
    const requested: unknown[] = Array.from(operations);
    const normalized = allowed.filter(operation => requested.includes(operation));
    if (normalized.length !== requested.length) throw new Error('Invalid execution authorization operations.');
    return { ownerId, projectId, ...(taskId!==undefined?{taskId}:{}),runId, sourceRevision, packetSha256, proposalSha256, mode, operations: normalized };
}

export class ExecutionAuthorizationStore {
    private readonly leases: RunLeaseStore;
    private readonly key: Buffer;

    constructor(private readonly db: Database.Database, authorizationKey: string,
        private readonly clock: () => number = Date.now,
        private readonly managedInventoryTestSha256?: string,
        private readonly nativePodmanPacketSha256?: string,
        private readonly qualifiedNativeMultifileSha256?: string,
        private readonly nativeProject?: NativeProjectBinding) {
        if (nativePodmanPacketSha256 !== undefined && !matches(nativePodmanPacketSha256, sha256)) {
            throw new Error('Native Podman requires a separately pinned packet.');
        }
        if (qualifiedNativeMultifileSha256 !== undefined &&
            (!nativePodmanPacketSha256 || !matches(qualifiedNativeMultifileSha256,sha256))) {
            throw new Error('Multi-file Podman execution requires separate qualification and packet pins.');
        }
        if (!matches(authorizationKey, sha256)) throw new Error('Execution authorization requires a separate signing key.');
        if (managedInventoryTestSha256 !== undefined && !matches(managedInventoryTestSha256, sha256)) {
            throw new Error('Managed inventory pilot requires a pinned protected test.');
        }
        this.key = Buffer.from(authorizationKey, 'hex');
        this.leases = new RunLeaseStore(db, clock);
        db.exec(`CREATE TABLE IF NOT EXISTS runtime_execution_admission_v1 (
            run_id TEXT PRIMARY KEY, permit_id TEXT NOT NULL UNIQUE, permit TEXT NOT NULL, last_seen INTEGER NOT NULL
        ) STRICT`);
    }

    private now() {
        const now = this.clock();
        if (!time(now)) throw new Error('Invalid execution authorization clock.');
        return now;
    }

    private mac(body: ExecutionPermitBody) {
        return createHmac('sha256', this.key).update('framer:execution-authorization:v1\n')
            .update(canonicalJson(body), 'utf8').digest();
    }

    // Trusted callers establish ownership and obtain explicit execution consent before issuing.
    // The approval key must come from server configuration and never from the request.
    issue(expectedScope: ExecutionScope, input: Issuance): ExecutionPermit {
        const scope = parseScope(expectedScope,this.managedInventoryTestSha256 !== undefined,this.nativePodmanPacketSha256);
        const { bundle, approval, approvalKey, expiresAt } = input;
        if (!matches(approvalKey, sha256) || timingSafeEqual(this.key, Buffer.from(approvalKey, 'hex'))) {
            throw new Error('Execution authorization requires a separate signing key.');
        }
        const now = this.now();
        const review = verifyPlanApproval(bundle, approval, {
            expectedRevision: scope.sourceRevision, expectedSha256: scope.packetSha256,
            expectedProposalSha256: scope.proposalSha256, mode: scope.mode, approvalKey, now,
            allowManagedInventoryPilot: this.managedInventoryTestSha256 !== undefined,
            allowNativePodman: this.nativePodmanPacketSha256 !== undefined,
        });
        if (!time(expiresAt) || expiresAt <= now || expiresAt > review.expiresAt) {
            throw new Error('Execution authorization must expire within its reviewed approval window.');
        }
        const packet = record(record(record(bundle).packet).implementationPacket);
        if (scope.mode === 'managed-inventory-pilot') {
            const profile = record(record(packet.repositoryFacts).managedInventoryPilot);
            exact(profile,['path','testSha256','profileSha256']);
            if (profile.path !== 'src/v2/inference/provider-inventory.ts' ||
                profile.testSha256 !== this.managedInventoryTestSha256 || scope.projectId === null ||
                !matches(profile.profileSha256,sha256) || !matches(scope.runId,uuid) || !matches(scope.sourceRevision,sha256)) {
                throw new Error('Managed inventory pilot execution scope differs from its pinned approval.');
            }
        }
        if (scope.mode === 'native-podman') {
            const profile = record(record(packet.repositoryFacts).nativePodman);
            const fields=['profileSha256','model','modelDigest','sourcePath','candidateSpec','candidateSpecSha256',
                'independentSpec','independentSpecSha256'];
            if (profile.profileVersion===2 || profile.profileVersion===3) {
                exact(profile,[...fields,'profileVersion','editablePaths','expectedAbsentPaths','sourcePaths']);
                if (this.qualifiedNativeMultifileSha256===undefined || profile.profileSha256!==this.qualifiedNativeMultifileSha256) {
                    throw new Error('Multi-file Podman execution requires its qualified profile.');
                }
            } else exact(profile,fields);
            const state=record(packet.persistentProjectState);
            const hasLink=['chatLedger','chatLedgerCheckpoint','chatLedgerExecution'].some(key=>Object.hasOwn(state,key));
            const project=hasLink ? reviewedNativeProject(state) : undefined;
            const linkedAllowed=profile.profileVersion===3 && project && this.nativeProject &&
                canonicalJson(project)===canonicalJson(this.nativeProject) && scope.projectId===project.projectId && scope.taskId===project.taskId;
            if ((hasLink || scope.projectId!==null || this.nativeProject) && !linkedAllowed) {
                throw new Error('Native Podman execution requires its exact reviewed project and task authority.');
            }
            if (!matches(scope.runId,uuid) || !matches(scope.sourceRevision,sha256) ||
                !matches(profile.profileSha256,sha256) || !matches(profile.modelDigest,sha256) ||
                !matches(profile.candidateSpecSha256,sha256) || !matches(profile.independentSpecSha256,sha256) ||
                profile.candidateSpecSha256 === profile.independentSpecSha256) {
                throw new Error('Native Podman execution requires its sealed local-only profile.');
            }
        }
        const state = record(packet.persistentProjectState);
        const projectId = Object.hasOwn(state, 'chatLedger') ? parseChatLedgerSnapshot(state.chatLedger).project.id : null;
        if (scope.projectId !== projectId) throw new Error('Execution authorization project does not match the packet.');
        const body: ExecutionPermitBody = { schemaVersion: 1, permitId: randomUUID(), scope, issuedAt: now, expiresAt };
        return { ...body, signature: this.mac(body).toString('hex') };
    }

    private verify(input: unknown, scope: ExecutionScope) {
        const permit = record(input);
        exact(permit, permitKeys);
        const { schemaVersion, permitId, issuedAt, expiresAt, signature } = permit;
        if (schemaVersion !== 1 || !matches(permitId, uuid) || !time(issuedAt) || !time(expiresAt) ||
            expiresAt <= issuedAt || !matches(signature, sha256)) throw new Error('Invalid execution authorization format.');
        const signedScope = parseScope(permit.scope,this.managedInventoryTestSha256 !== undefined,this.nativePodmanPacketSha256);
        const body: ExecutionPermitBody = { schemaVersion, permitId, scope: signedScope, issuedAt, expiresAt };
        if (canonicalJson(signedScope) !== canonicalJson(scope) ||
            !timingSafeEqual(this.mac(body), Buffer.from(signature, 'hex'))) {
            throw new Error('Execution authorization does not match the requested scope or signing key.');
        }
        return { ...body, signature };
    }

    consume(input: unknown, expectedScope: ExecutionScope, workerOwner: string, fence: number) {
        const scope = parseScope(expectedScope,this.managedInventoryTestSha256 !== undefined,this.nativePodmanPacketSha256);
        const permit = this.verify(input, scope);
        return this.leases.withOwnership(scope.runId, workerOwner, fence, () => {
            const now = this.now();
            if (now < permit.issuedAt || now >= permit.expiresAt) throw new Error('Execution authorization is outside its validity window.');
            const inserted = this.db.prepare(`INSERT INTO runtime_execution_admission_v1
                (run_id, permit_id, permit, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`)
                .run(scope.runId, permit.permitId, JSON.stringify(permit), now);
            if (inserted.changes !== 1) throw new Error('Execution authorization was already consumed or this run was already admitted.');
            return { authorizationId: permit.permitId, expiresAt: permit.expiresAt, mode: scope.mode };
        });
    }

    // Own the outer transaction so observed expiry remains durable even when the caller gets an error.
    withOperation<T>(expectedScope: ExecutionScope, workerOwner: string, fence: number, operation: ExecutionOperation,
        run: (grant: { authorizationId: string; expiresAt: number; mode: Mode }, leaseExpiresAt: number) => T) {
        if (this.db.inTransaction) throw new Error('Execution authorization must guard the outer transaction.');
        const scope = parseScope(expectedScope,this.managedInventoryTestSha256 !== undefined,this.nativePodmanPacketSha256);
        if (!scope.operations.includes(operation)) throw new Error('Execution operation is outside the authorized scope.');
        const result = this.leases.withOwnership(scope.runId, workerOwner, fence, leaseExpiresAt => {
            const row = this.db.prepare(`SELECT permit_id AS permitId, permit, last_seen AS lastSeen
                FROM runtime_execution_admission_v1 WHERE run_id = ?`).get(scope.runId) as
                { permitId: string; permit: string; lastSeen: number } | undefined;
            if (!row) throw new Error('Execution authorization has not been consumed for this run.');
            const permit = this.verify(JSON.parse(row.permit), scope);
            const now = this.now();
            if (row.permitId !== permit.permitId || !time(row.lastSeen) || row.lastSeen < permit.issuedAt || now < row.lastSeen) {
                throw new Error('Invalid execution admission state or clock regression.');
            }
            this.db.prepare('UPDATE runtime_execution_admission_v1 SET last_seen = ? WHERE run_id = ?').run(now, scope.runId);
            if (now >= permit.expiresAt) return { authorized: false as const };
            const value = run({ authorizationId: permit.permitId, expiresAt: permit.expiresAt, mode: scope.mode }, leaseExpiresAt);
            if (value && typeof (value as { then?: unknown }).then === 'function') {
                throw new Error('Authorized execution writes must be synchronous.');
            }
            return { authorized: true as const, value };
        });
        if (!result.authorized) throw new Error('Execution authorization has expired.');
        return result.value;
    }

    requireOperation(expectedScope: ExecutionScope, workerOwner: string, fence: number, operation: ExecutionOperation) {
        return this.withOperation(expectedScope, workerOwner, fence, operation, grant => grant);
    }
}
