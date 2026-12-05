import http from 'node:http';
import { createHash } from 'node:crypto';
import { ChatLedgerSnapshot, parseChatLedgerSnapshot } from './chatledger';

const projectPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const defaultResponseBytes = 16 * 1024;
export const reviewContextAlgorithm = 'review-context:v2';

function uuid(value: string): string {
    if (typeof value !== 'string' || !projectPattern.test(value)) {
        throw new Error('ChatLedger identifiers must be UUIDs.');
    }
    return value.toLowerCase();
}

export function configuredChatLedgerOrigin(): string {
    const origin = process.env.CHATLEDGER_ORIGIN ?? 'http://127.0.0.1:3002';
    const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
    if (!match || match[0] !== origin || Number(match[1]) > 65535) {
        throw new Error('CHATLEDGER_ORIGIN must be an HTTP IPv4 loopback origin with an explicit port.');
    }
    return origin;
}

export class ChatLedgerEvidenceError extends Error {
    constructor(readonly disposition:'retryable'|'stale'|'incompatible'|'conflict'|'scope'|'contract') {
        super(`ChatLedger evidence delivery is ${disposition}.`);
    }
}

async function readJson(path: string, body: string | undefined, maxBytes: number,
    options: {allowUnavailable?:boolean;evidence?:boolean;idempotencyKey?:string} = {}) {
    const {allowUnavailable,evidence,idempotencyKey}=options;
    const token = process.env.CHATLEDGER_LOCAL_TOKEN;
    if (!token || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) {
        throw new Error('Set CHATLEDGER_LOCAL_TOKEN for authenticated ChatLedger requests.');
    }
    const port = Number(configuredChatLedgerOrigin().slice('http://127.0.0.1:'.length));
    const timeout = AbortSignal.timeout(5000);
    try {
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1', port, agent: false,
                path, method: body === undefined ? 'GET' : 'POST',
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
                    ...(idempotencyKey ? {'Idempotency-Key':idempotencyKey}:{}),
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }) },
                signal: timeout,
            }, resolve).once('error', reject);
            req.end(body);
        });
        const status = response.statusCode;
        if (evidence && status !== 200 && status !== 409) {
            response.destroy();
            throw new ChatLedgerEvidenceError(status===503?'retryable':
                status===401 || status===403 || status===404?'scope':'contract');
        }
        if (status !== 200 && !(body !== undefined && status === 201) && !(allowUnavailable && status === 503) && !(evidence && status===409)) {
            response.destroy();
            throw new Error(`ChatLedger request returned HTTP ${status}.`);
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response) {
            size += chunk.byteLength;
            if (size > maxBytes) {
                response.destroy();
                if (evidence) throw new ChatLedgerEvidenceError('contract');
                throw new Error(`ChatLedger response exceeds ${maxBytes / 1024} KiB.`);
            }
            chunks.push(chunk);
        }
        let input: unknown;
        try {
            input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
            if (evidence) throw new ChatLedgerEvidenceError('contract');
            throw new Error('ChatLedger response is not valid UTF-8 JSON.');
        }
        if (evidence && status===409) {
            const code = input && typeof input==='object' && 'code' in input ? input.code:undefined;
            if (code==='STALE_GRAPH_CHECKPOINT' || code==='STALE_REVIEW_CONTEXT') {
                throw new ChatLedgerEvidenceError('stale');
            }
            if (code==='GRAPH_PROJECTION_PARTIAL' || code==='UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM') {
                throw new ChatLedgerEvidenceError('incompatible');
            }
            throw new ChatLedgerEvidenceError('conflict');
        }
        return {status, input};
    } catch (error) {
        if (timeout.aborted) {
            if (evidence) throw new ChatLedgerEvidenceError('retryable');
            throw new Error('ChatLedger request timed out.');
        }
        if (error instanceof TypeError || (error instanceof Error && 'code' in error)) {
            if (evidence) throw new ChatLedgerEvidenceError('retryable');
            throw new Error('ChatLedger request to the configured local service failed.');
        }
        throw error;
    }
}

async function requestJson(path: string, body?: string, maxBytes = defaultResponseBytes): Promise<unknown> {
    return (await readJson(path, body, maxBytes)).input;
}

const readinessVersions: readonly string[] = [
    '001_initial_schema', '002_filesystem_and_task_hierarchy', '003_hierarchy_and_deletion_triggers',
    '004_task_status_receipts', '005_project_graph_checkpoints', '006_repository_observations',
    '007_task_repository_links', '008_task_run_evidence', '009_managed_task_run_evidence',
    '010_review_context_freshness', '011_conversation_intelligence', '012_decision_lifecycle',
    '010_review_context_freshness', '011_conversation_intelligence', '012_decision_lifecycle',
];

export async function assertChatLedgerReady() {
    let status: number;
    let input: unknown;
    try {
        ({ status, input } = await readJson('/framer/v1/readiness', undefined, 4096, {allowUnavailable:true}));
    } catch (error) {
        if (error instanceof Error && error.message === 'ChatLedger request returned HTTP 404.') {
            throw new Error('ChatLedger readiness endpoint (/framer/v1/readiness) returned HTTP 404. Restart the ChatLedger API from the updated checkout.');
        }
        throw error;
    }
    const invalid = () => new Error('ChatLedger returned an invalid readiness response.');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
    const {schemaVersion, ready, code, missingMigrations} = input as Record<string, unknown>;
    if (schemaVersion !== 1 || !Array.isArray(missingMigrations) || missingMigrations.length > readinessVersions.length) {
        throw invalid();
    }
    const fields = Object.keys(input).length;
    if (status === 200 && fields === 3 && ready === true && !Object.hasOwn(input, 'code') && missingMigrations.length === 0) return;
    if (status !== 503 || fields !== 4 || ready !== false) throw invalid();
    if (code === 'MIGRATIONS_MISSING') {
        const migrations = readinessVersions.filter(version => missingMigrations.includes(version));
        if (!migrations.length || migrations.length !== missingMigrations.length) throw invalid();
        throw new Error(`ChatLedger is missing required migrations (${migrations.join(', ')}).`);
    }
    if (missingMigrations.length !== 0) throw invalid();
    if (code === 'SCHEMA_MISMATCH') throw new Error('ChatLedger schema does not satisfy the required Framer contract.');
    if (code === 'OWNER_MISSING') throw new Error('ChatLedger has no configured existing local owner.');
    if (code === 'UNAVAILABLE') throw new Error('ChatLedger could not confirm database readiness.');
    throw invalid();
}

export async function fetchChatLedgerContext(projectId: string): Promise<ChatLedgerSnapshot> {
    const id = uuid(projectId);
    const snapshot = parseChatLedgerSnapshot(await requestJson(`/framer/v1/projects/${id}/context`));
    if (snapshot.project.id !== id) throw new Error('ChatLedger returned a different project.');
    return snapshot;
}

type JsonObject = Record<string, unknown>;

function invalidRead(): never {
    throw new Error('ChatLedger returned an invalid v1 read response.');
}

function object(value: unknown): JsonObject {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalidRead();
    return value as JsonObject;
}

function string(value: unknown, max = Infinity): string {
    if (typeof value !== 'string' || value.length > max) invalidRead();
    return value;
}

function nullable<T>(value: unknown, parse: (input: unknown) => T): T | null {
    return value === null ? null : parse(value);
}

function boolean(value: unknown): boolean {
    if (typeof value !== 'boolean') invalidRead();
    return value;
}

function integer(value: unknown, min = 0): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) invalidRead();
    return value;
}

function choice<T extends string | number>(value: unknown, ...values: T[]): T {
    const match = values.find(candidate => candidate === value);
    if (match === undefined) invalidRead();
    return match;
}

function responseId(value: unknown): string {
    if (typeof value !== 'string' || !projectPattern.test(value) || value !== value.toLowerCase()) invalidRead();
    return value;
}

function digest(value: unknown): string {
    if (!isDigest(value)) invalidRead();
    return value;
}

function timestamp(value: unknown, microseconds = false): string {
    const stamp = string(value, microseconds ? 27 : 24);
    const pattern = microseconds
        ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
        : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    if (!pattern.test(stamp)) invalidRead();
    const milliseconds = microseconds ? stamp.slice(0, 23) + 'Z' : stamp;
    const date = new Date(milliseconds);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== milliseconds) invalidRead();
    return stamp;
}

function list<T>(value: unknown, limit: number, parse: (input: unknown) => T): T[] {
    if (!Array.isArray(value) || value.length > limit) invalidRead();
    return value.map(parse);
}

export async function readChatLedgerCapabilities() {
    const baseUrl = configuredChatLedgerOrigin() + '/framer/v1';
    const result = object(await requestJson('/framer/v1/capabilities'));
    const schemaVersion = choice(result.schemaVersion, 1);
    const service = choice(result.service, 'chatledger-api');
    if (result.baseUrl !== baseUrl) invalidRead();
    if (typeof result.apiVersion !== 'string' || typeof result.revisionAlgorithm !== 'string') invalidRead();
    if (result.apiVersion !== 'v1' || result.revisionAlgorithm !== 'full-v2') {
        throw new Error('ChatLedger capabilities require API v1 and the full-v2 revision algorithm.');
    }
    const features = object(result.features);
    const limits = object(result.limits);
    return {
        schemaVersion, service, baseUrl, apiVersion: result.apiVersion, revisionAlgorithm: result.revisionAlgorithm,
        ...(Object.hasOwn(result, 'reviewContextAlgorithm') && {
            reviewContextAlgorithm: string(result.reviewContextAlgorithm, 64),
        }),
        features: {
            projects: boolean(features.projects),
            hierarchy: boolean(features.hierarchy),
            tasks: boolean(features.tasks),
            decisions: boolean(features.decisions),
            repositoryObservations: boolean(features.repositoryObservations),
            taskRepositoryLinks: boolean(features.taskRepositoryLinks),
            reconciliation: boolean(features.reconciliation),
            boundedContext: boolean(features.boundedContext),
            graphCheckpoints: boolean(features.graphCheckpoints),
            runEvidence: boolean(features.runEvidence),
            ...(Object.hasOwn(features, 'reviewContextFreshness') && {
                reviewContextFreshness: boolean(features.reviewContextFreshness),
            }),
            activity: boolean(features.activity),
            controlUi: boolean(features.controlUi),
        },
        limits: {
            projectContextBytes: integer(limits.projectContextBytes, 1),
            taskContextBytes: integer(limits.taskContextBytes, 1),
            graphBytes: integer(limits.graphBytes, 1),
            graphNodes: integer(limits.graphNodes, 1),
            graphTasks: integer(limits.graphTasks, 1),
            graphDependencies: integer(limits.graphDependencies, 1),
            checkpointBytes: integer(limits.checkpointBytes, 1),
            reconciliationLimitMax: integer(limits.reconciliationLimitMax, 1),
            activityLimitMax: integer(limits.activityLimitMax, 1),
            controlPageLimitMax: integer(limits.controlPageLimitMax, 1),
        },
        deferred: list(result.deferred, 50, item => string(item, 512)),
    };
}

const discoveryPageBytes = 4 * 1024 * 1024;

function pageLimit(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        throw new Error('ChatLedger page limit must be an integer from 1 to 50.');
    }
}

function offsetQuery(limit: number, offset: number): string {
    pageLimit(limit);
    if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('ChatLedger page offset must be a nonnegative safe integer.');
    }
    return new URLSearchParams({ limit: String(limit), offset: String(offset) }).toString();
}

function offsetPage<T extends { id: string }>(
    result: JsonObject, limit: number, offset: number, parse: (input: unknown) => T,
) {
    const schemaVersion = choice(result.schemaVersion, 1);
    const items = list(result.items, limit, parse);
    const total = integer(result.total);
    const hasMore = boolean(result.hasMore);
    const nextOffset = nullable(result.nextOffset, integer);
    if (items.length !== Math.min(limit, Math.max(0, total - offset)) ||
        new Set(items.map(item => item.id)).size !== items.length ||
        hasMore !== (offset + items.length < total) ||
        nextOffset !== (hasMore ? offset + items.length : null)) invalidRead();
    return { schemaVersion, items, total, hasMore, nextOffset };
}

function projectSummary(row: JsonObject, nameLimit?: number) {
    return { id: responseId(row.id), name: string(row.name, nameLimit), updatedAt: timestamp(row.updatedAt) };
}

export async function listChatLedgerProjects(limit = 20, offset = 0) {
    const query = offsetQuery(limit, offset);
    const result = object(await requestJson(`/framer/v1/projects?${query}`, undefined, discoveryPageBytes));
    return offsetPage(result, limit, offset, input => {
        const row = object(input);
        return {
            ...projectSummary(row), description: nullable(row.description, string), createdAt: timestamp(row.createdAt),
        };
    });
}

function relatedTask(input: unknown) {
    const row = object(input);
    return {
        id: responseId(row.id),
        title: string(row.title),
        status: choice(row.status, 'Proposed', 'Open', 'In Progress', 'Blocked', 'Done', 'Cancelled'),
        version: integer(row.version, 1),
    };
}

function taskDetails(row: JsonObject, textLimit?: number) {
    return {
        ...relatedTask(row),
        parentTaskId: nullable(row.parentTaskId, responseId),
        description: nullable(row.description, value => string(value, textLimit)),
        acceptanceCriteria: nullable(row.acceptanceCriteria, value => string(value, textLimit)),
        priority: choice(row.priority, 'low', 'medium', 'high', 'urgent'),
        updatedAt: timestamp(row.updatedAt),
    };
}

export async function listChatLedgerProjectTasks(project: string, limit = 20, offset = 0) {
    const projectId = uuid(project);
    const query = offsetQuery(limit, offset);
    const result = object(await requestJson(`/framer/v1/projects/${projectId}/tasks?${query}`, undefined, discoveryPageBytes));
    if (result.projectId !== projectId) invalidRead();
    const page = offsetPage(result, limit, offset, input => {
        const row = object(input);
        if (row.projectId !== projectId) invalidRead();
        return { ...taskDetails(row), projectId, createdAt: timestamp(row.createdAt) };
    });
    return { ...page, projectId };
}

function reviewContextFields(row: JsonObject, historical = false) {
    if (!Object.hasOwn(row, 'reviewContextRevision') && !Object.hasOwn(row, 'reviewContextAlgorithm')) return {};
    return {
        reviewContextRevision: digest(row.reviewContextRevision),
        reviewContextAlgorithm: historical
            ? choice(row.reviewContextAlgorithm, 'review-context:v1', reviewContextAlgorithm)
            : choice(row.reviewContextAlgorithm, reviewContextAlgorithm),
    };
}

function scopedDecision(row: JsonObject) {
    return {
        id: responseId(row.id), title: string(row.title, 320), taskId: nullable(row.taskId, responseId),
        rationale: nullable(row.rationale, text => string(text, 2000)),
        details: nullable(row.details, text => string(text, 2000)), updatedAt: timestamp(row.updatedAt),
        ...(Object.hasOwn(row, 'status') && {
            status: choice(row.status, 'unknown', 'proposed', 'accepted', 'superseded'),
            supersededByDecisionId: nullable(row.supersededByDecisionId, responseId),
            nodeIds: list(row.nodeIds, 25, responseId),
            ...(Object.hasOwn(row, 'scope') && {scope: choice(row.scope, 'task', 'subsystem', 'project')}),
        }),
    };
}

function contextEvidence(input: unknown) {
    const row = object(input);
    const common = {
        runId: responseId(row.runId),
        checkpointRevision: digest(row.checkpointRevision),
        artifactSha256: digest(row.artifactSha256),
        createdAt: timestamp(row.createdAt),
    };
    if (row.mode === 'managed-local-verified') {
        return {
            ...common, mode: row.mode, outcome: choice(row.outcome, 'completed'),
            sourceSha256: digest(row.sourceSha256), candidateSha256: digest(row.candidateSha256),
            testSha256: digest(row.testSha256),
            ...reviewContextFields(row, true),
        } as const;
    }
    return {
        ...common, mode: choice(row.mode, 'fixture', 'assisted-user-reported'),
        outcome: choice(row.outcome, 'completed', 'failed', 'cancelled'),
    };
}

function contextActivity(row: JsonObject, microseconds = false) {
    return {
        eventType: string(row.eventType),
        occurredAt: timestamp(row.occurredAt, microseconds),
        payload: object(row.payload),
    };
}

const handoffSource = 'framer-handoff';
const handoffRef = /^framer-handoff:v1:([a-f0-9]{64})$/;
const sha256Utf8 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

async function scopedHandoffs(value: unknown, omissions: JsonObject, projectId: string, taskId: string) {
    if (value === undefined) return {status: 'unavailable' as const, items: [], truncated: false};
    const items = list(value, 5, object)
        .filter(row => row.source === handoffSource && row.linkScope === 'task' && row.provenance === 'framer-supplied')
        .map(row => {
            const ref = typeof row.externalRef === 'string' ? handoffRef.exec(row.externalRef) : null;
            const artifactSha256 = digest(row.excerptSha256);
            const excerpt = nullable(row.contentExcerpt, value => string(value, 640));
            if (!ref || ref[1] !== artifactSha256) invalidRead();
            return {
                id: responseId(row.id), title: string(row.title, 240), artifactSha256, excerpt,
                provenance: choice(row.provenance, 'framer-supplied'), trustLevel: choice(row.trustLevel, 'untrusted_data'),
                updatedAt: timestamp(row.updatedAt),
            };
        });
    let truncated = boolean(omissions.conversationsTruncated);
    const incomplete = items.filter(item => item.excerpt === null || sha256Utf8(item.excerpt) !== item.artifactSha256);
    if (incomplete.length) {
        // Task context caps previews at 320 characters. Recover exact bytes through the scoped list.
        const endpoint = `/framer/v1/projects/${projectId}/conversations?taskId=${taskId}&limit=5`;
        const page = object(await requestJson(endpoint, undefined, 256 * 1024));
        if (page.schemaVersion !== 1 || page.projectId !== projectId) invalidRead();
        const rows = list(page.items, 5, object);
        for (const item of incomplete) {
            const row = rows.find(candidate => candidate.id === item.id);
            if (!row) {
                // The conversation may have fallen out of the page between reads.
                item.excerpt = null;
                truncated = true;
                continue;
            }
            const excerpt = string(row.contentExcerpt, 8000);
            if (row.projectId !== projectId || row.title !== item.title || row.source !== handoffSource ||
                row.externalRef !== 'framer-handoff:v1:' + item.artifactSha256 ||
                row.provenance !== item.provenance || row.trustLevel !== item.trustLevel ||
                row.excerptSha256 !== item.artifactSha256 || sha256Utf8(excerpt) !== item.artifactSha256 ||
                (item.excerpt !== null && !excerpt.startsWith(item.excerpt)) ||
                !list(row.linkedTaskIds, 20, responseId).includes(taskId)) invalidRead();
            item.excerpt = excerpt;
        }
    }
    return {status: 'available' as const, items, truncated};
}

export async function publishChatLedgerHandoff(project: string, task: string, excerpt: string) {
    const projectId = uuid(project);
    const taskId = uuid(task);
    if (!excerpt.trim() || [...excerpt].length > 4000 || Buffer.byteLength(excerpt, 'utf8') > 16000) {
        throw new Error('The exact reviewed handoff must fit the ChatLedger conversation excerpt limit.');
    }
    const artifactSha256 = sha256Utf8(excerpt);
    const externalRef = 'framer-handoff:v1:' + artifactSha256;
    const body = {
        title: 'Framer assisted development handoff', source: handoffSource, externalRef, taskId,
        contentExcerpt: excerpt, excerptSha256: artifactSha256, provenance: 'framer-supplied',
    };
    const received = await readJson('/framer/v1/projects/' + projectId + '/conversations',
        JSON.stringify(body), 64 * 1024, {idempotencyKey: artifactSha256});
    const envelope = object(received.input);
    const row = object(envelope.conversation);
    if (envelope.schemaVersion !== 1 || row.projectId !== projectId || row.source !== body.source ||
        row.externalRef !== externalRef || row.title !== body.title || row.excerptSha256 !== artifactSha256 ||
        row.contentExcerpt !== excerpt || row.provenance !== body.provenance ||
        !list(row.linkedTaskIds, 20, responseId).includes(taskId)) invalidRead();
    return {conversationId: responseId(row.id), projectId, taskId, artifactSha256,
        provenance: choice(row.provenance, 'framer-supplied'), trustLevel: choice(row.trustLevel, 'untrusted_data'),
        createdAt: timestamp(row.createdAt), delivery: choice(received.status, 200, 201) === 201 ? 'created' : 'existing'};
}

export async function fetchChatLedgerTaskContext(project: string, task: string, options?: {includeHandoffs?: boolean}) {
    const projectId = uuid(project);
    const taskId = uuid(task);
    const result = object(await requestJson(`/framer/v1/projects/${projectId}/tasks/${taskId}/context`));
    const projectRow = object(result.project);
    const taskRow = object(result.task);
    if (projectRow.id !== projectId || taskRow.id !== taskId) invalidRead();
    const taskData = taskDetails(taskRow, 600);
    if (taskData.title.length > 200) invalidRead();
    const parentTask = nullable(result.parentTask, relatedTask);
    if (parentTask && parentTask.id !== taskData.parentTaskId) invalidRead();
    const dependencies = object(result.dependencies);
    const omissions = object(result.omissions);
    return {
        schemaVersion: choice(result.schemaVersion, 1),
        source: choice(result.source, 'chatledger'),
        provenance: choice(result.provenance, 'canonical'),
        capturedAt: timestamp(result.capturedAt),
        project: projectSummary(projectRow, 160),
        graph: nullable(result.graph, value => {
            const graph = object(value);
            return {
                revision: digest(graph.revision), partial: boolean(graph.partial),
                ...reviewContextFields(graph),
            };
        }),
        task: taskData,
        parentTask,
        subtasks: list(result.subtasks, 10, relatedTask),
        dependencies: {
            prerequisites: list(dependencies.prerequisites, 10, relatedTask),
            dependents: list(dependencies.dependents, 10, relatedTask),
        },
        logicalNodes: list(result.logicalNodes, 10, value => {
            const row = object(value);
            return {
                id: responseId(row.id), name: string(row.name, 320),
                nodeType: choice(row.nodeType, 'folder', 'subsystem', 'file', 'specification', 'artifact'),
                lifecycleState: choice(row.lifecycleState, 'planned', 'present', 'modified', 'missing', 'archived'),
                relativePath: nullable(row.relativePath, path => string(path, 480)),
                relationship: choice(row.relationship, 'target', 'context', 'verification', 'output'),
                provenance: choice(row.provenance, 'declared'),
            };
        }),
        repositoryLinks: list(result.repositoryLinks, 10, value => {
            const row = object(value);
            return {
                id: responseId(row.id), repositoryId: responseId(row.repositoryId), selectionId: digest(row.selectionId),
                nodeId: string(row.nodeId), evidenceNote: string(row.evidenceNote, 320),
                sourceRevision: digest(row.sourceRevision), createdAt: timestamp(row.createdAt),
                provenance: choice(row.provenance, 'observed'),
            };
        }),
        decisions: list(result.decisions, 10, value => {
            return scopedDecision(object(value));
        }),
        recentEvidence: list(result.recentEvidence, 10, contextEvidence),
        ...(options?.includeHandoffs && {handoffs:await scopedHandoffs(result.recentConversations, omissions, projectId, taskId)}),
        recentActivity: list(result.recentActivity, 10, value => contextActivity(object(value))),
        blockers: list(result.blockers, 11, value => {
            const row = object(value);
            return {
                kind: choice(row.kind, 'task_status', 'unfinished_prerequisite'),
                taskId: responseId(row.taskId), message: string(row.message),
            };
        }),
        omissions: {
            textTruncated: boolean(omissions.textTruncated),
            subtasksTruncated: boolean(omissions.subtasksTruncated),
            prerequisitesTruncated: boolean(omissions.prerequisitesTruncated),
            dependentsTruncated: boolean(omissions.dependentsTruncated),
            logicalNodesTruncated: boolean(omissions.logicalNodesTruncated),
            repositoryLinksTruncated: boolean(omissions.repositoryLinksTruncated),
            decisionsTruncated: boolean(omissions.decisionsTruncated),
            evidenceTruncated: boolean(omissions.evidenceTruncated),
            activityTruncated: boolean(omissions.activityTruncated),
        },
    };
}

/** Resolve decision excerpts before an authoritative context can enter a sealed review. */
export async function fetchReviewedChatLedgerTaskContext(project: string, task: string) {
    const context=await fetchChatLedgerTaskContext(project,task);
    if (!context.graph?.reviewContextRevision || context.omissions.decisionsTruncated) return context;
    const excerpts = new Map(context.decisions.filter(decision =>
        [...decision.title].length>=160 || [...(decision.rationale ?? '')].length>=200 ||
        [...(decision.details ?? '')].length>=200).map(decision => [decision.id, decision]));
    if (!excerpts.size) return context;

    const full = new Map<string, ReturnType<typeof scopedDecision>>();
    const limit=20;
    for (let offset=0; offset<100 && full.size<excerpts.size; offset+=limit) {
        const result=object(await requestJson(
            `/framer/v1/projects/${context.project.id}/decisions?limit=${limit}&offset=${offset}`,undefined,256*1024));
        if (result.schemaVersion!==1 || result.projectId!==context.project.id) invalidRead();
        const items=list(result.items,limit,input=>{
            const row=object(input);
            if (row.projectId!==context.project.id) invalidRead();
            return scopedDecision(row);
        });
        const hasMore=boolean(result.hasMore);
        if (result.nextOffset!==(hasMore ? offset+limit : null) || (hasMore && items.length!==limit)) invalidRead();
        for (const decision of items) {
            const excerpt=excerpts.get(decision.id);
            if (!excerpt) continue;
            const prefix=(text:string|null,preview:string|null) => preview===null ? text===null : text?.startsWith(preview);
            if (full.has(decision.id) || decision.updatedAt!==excerpt.updatedAt || decision.taskId!==excerpt.taskId ||
                decision.status!==excerpt.status || decision.supersededByDecisionId!==excerpt.supersededByDecisionId ||
                JSON.stringify(decision.nodeIds)!==JSON.stringify(excerpt.nodeIds) ||
                !prefix(decision.title,excerpt.title) || !prefix(decision.rationale,excerpt.rationale) ||
                !prefix(decision.details,excerpt.details)) {
                throw new Error('ChatLedger decisions changed while recovering full reviewed context.');
            }
            full.set(decision.id,{...decision,scope:excerpt.scope});
        }
        if (!hasMore) break;
    }
    if (full.size!==excerpts.size) throw new Error('ChatLedger did not provide all required decision text within the review limit.');
    const current=await fetchChatLedgerTaskContext(project,task);
    if (current.graph?.reviewContextRevision!==context.graph.reviewContextRevision ||
        current.graph?.revision!==context.graph.revision || current.omissions.decisionsTruncated) {
        throw new Error('ChatLedger changed while recovering full reviewed context.');
    }
    return {...context,decisions:context.decisions.map(decision=>full.get(decision.id) ?? decision)};
}

const cursorPattern = /^[A-Za-z0-9_-]{1,256}$/;

export async function readChatLedgerActivity(
    project: string, options: { limit?: number; taskId?: string; cursor?: string } = {},
) {
    const projectId = uuid(project);
    const taskId = options.taskId === undefined ? undefined : uuid(options.taskId);
    const { limit = 20, cursor } = options;
    pageLimit(limit);
    const query = new URLSearchParams({ limit: String(limit) });
    if (taskId !== undefined) query.set('taskId', taskId);
    if (cursor !== undefined) {
        if (typeof cursor !== 'string' || !cursorPattern.test(cursor)) throw new Error('Invalid ChatLedger activity cursor.');
        query.set('cursor', cursor);
    }
    const result = object(await requestJson(`/framer/v1/projects/${projectId}/activity?${query}`, undefined, 1024 * 1024));
    const items = list(result.items, limit, value => {
        const row = object(value);
        const itemTaskId = nullable(row.taskId, responseId);
        if (row.projectId !== projectId || (taskId !== undefined && taskId !== itemTaskId)) invalidRead();
        return {
            id: responseId(row.id), projectId, taskId: itemTaskId, entityId: responseId(row.entityId),
            entityType: string(row.entityType), ...contextActivity(row, true),
        };
    });
    const nextCursor = nullable(result.nextCursor, value => string(value, 256));
    if ((nextCursor !== null && (!cursorPattern.test(nextCursor) || items.length !== limit || nextCursor === cursor)) ||
        new Set(items.map(item => item.id)).size !== items.length) invalidRead();
    return { items, nextCursor };
}

export async function recordChatLedgerDecision(project:string,task:string,input:{title:string;rationale:string|null;details:string|null},key:string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('A stable ChatLedger decision operation key is required.');
    const projectId=uuid(project),taskId=uuid(task);
    const body={...input,taskId};
    const result=object((await readJson(`/framer/v1/projects/${projectId}/decisions`,JSON.stringify(body),defaultResponseBytes,
        {idempotencyKey:key})).input);
    const decision=object(result.decision);
    if (result.schemaVersion!==1 || decision.projectId!==projectId ||
        !Object.entries(body).every(([field,value])=>decision[field]===value)) invalidRead();
    return {id:responseId(decision.id),projectId,taskId,createdAt:timestamp(decision.createdAt)};
}

export async function readChatLedgerReconciliation(project:string,repository:string,selectionId:string,offset=0) {
    const projectId=uuid(project),repositoryId=uuid(repository),limit=25;
    if (!isDigest(selectionId) || offset>10000) throw new Error('Invalid ChatLedger reconciliation selection or offset.');
    const query=offsetQuery(limit,offset)+'&selectionId='+selectionId;
    const result=object(await requestJson(`/framer/v1/projects/${projectId}/repositories/${repositoryId}/reconciliation?${query}`,
        undefined,192*1024));
    if (result.schemaVersion!==1 || result.source!=='chatledger' || result.provenance!=='observed' || result.projectId!==projectId ||
        result.repositoryId!==repositoryId || result.selectionId!==selectionId || result.offset!==offset || result.limit!==limit) invalidRead();
    const items=list(result.items,limit,input=>{
        const row=object(input);
        return {status:choice(row.status,'observed_match','planned_missing','unobserved','ambiguous'),
            relativePath:string(row.relativePath,1024),note:string(row.note,512)};
    });
    const total=integer(result.total),nextOffset=nullable(result.nextOffset,integer),raw=object(result.summary);
    const summary={observedMatch:integer(raw.observedMatch),plannedMissing:integer(raw.plannedMissing),
        unobserved:integer(raw.unobserved),ambiguous:integer(raw.ambiguous)};
    if (items.length!==Math.min(limit,Math.max(0,total-offset)) || nextOffset!==(offset+items.length<total?offset+items.length:null) ||
        result.hasMore!==(nextOffset!==null) || Object.values(summary).reduce((sum,count)=>sum+count,0)!==total) invalidRead();
    return {provenance:'observed' as const,selectionId,sourceRevision:digest(result.sourceRevision),capturedAt:timestamp(result.capturedAt),
        items,total,nextOffset,summary};
}

export async function fetchChatLedgerTaskLinks(project: string, repository: string, task: string, selection: string) {
    const projectId = uuid(project);
    const repositoryId = uuid(repository);
    const taskId = uuid(task);
    if (!/^[a-f0-9]{64}$/.test(selection)) throw new Error('ChatLedger selection ID must be a SHA-256 digest.');
    const params = new URLSearchParams({taskId, selectionId: selection});
    return requestJson(`/framer/v1/projects/${projectId}/repositories/${repositoryId}/task-links?${params}`,
        undefined, 192 * 1024);
}

export async function publishRepositoryGraph(project: string, repository: string, graph: { revision: string }) {
    const projectId = uuid(project);
    const repositoryId = uuid(repository);
    const body = JSON.stringify(graph);
    if (Buffer.byteLength(body) > 100 * 1024) throw new Error('Graph exceeds 100 KiB. Reduce --depth or --limit.');
    const receipt = await requestJson(`/framer/v1/projects/${projectId}/repositories/${repositoryId}/observations`, body);
    if (!receipt || typeof receipt !== 'object' || !('projectId' in receipt) || receipt.projectId !== projectId ||
        !('repositoryId' in receipt) || receipt.repositoryId !== repositoryId ||
        !('sourceRevision' in receipt) || receipt.sourceRevision !== graph.revision ||
        !('selectionId' in receipt) || typeof receipt.selectionId !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.selectionId)) {
        throw new Error('ChatLedger returned an invalid repository observation receipt.');
    }
    return { projectId, repositoryId, sourceRevision: graph.revision, selectionId: receipt.selectionId };
}

export async function publishFixtureEvidence(project: string, task: string, evidence: {
    runId: string; outcome: 'completed' | 'failed' | 'cancelled'; checkpointRevision: string; artifactSha256: string;
}) {
    return publishRunEvidence(project, task, evidence, 'fixture');
}

export async function captureProjectCheckpoint(project: string) {
    const receipt = await requestJson(`/framer/v1/projects/${uuid(project)}/checkpoints`, '');
    if (!receipt || typeof receipt !== 'object' || !('revision' in receipt) || typeof receipt.revision !== 'string' ||
        !/^[a-f0-9]{64}$/.test(receipt.revision)) throw new Error('Invalid project checkpoint receipt.');
    return receipt.revision;
}

export async function readProjectRevision(project:string, expected?:string, options?: { verifyProject: boolean }) {
    if (expected !== undefined && !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid checkpoint revision.');
    const projectId = uuid(project);
    const result = await requestJson(`/framer/v1/projects/${projectId}/${expected?'checkpoints/'+expected:'graph'}`,undefined,128*1024);
    if (!result || typeof result!=='object' || !('revision' in result) || typeof result.revision!=='string' ||
        !/^[a-f0-9]{64}$/.test(result.revision) || (expected!==undefined && result.revision!==expected)) {
        throw new Error('Invalid project revision receipt.');
    }
    if (options?.verifyProject && (!('source' in result) || result.source !== 'chatledger' ||
        !('projectId' in result) || result.projectId !== projectId)) {
        throw new Error('ChatLedger graph did not identify the selected project.');
    }
    return {revision:result.revision};
}

type RunEvidence = {
    runId: string; outcome: 'completed' | 'failed' | 'cancelled'; checkpointRevision: string; artifactSha256: string;
};
type LegacyRunMode = 'fixture' | 'assisted-user-reported';
export type ManagedRunEvidence = RunEvidence & {
    outcome: 'completed'; sourceSha256: string; candidateSha256: string; testSha256: string;
    reviewContextRevision?: string;
    reviewContextAlgorithm?: string;
};

export async function publishRunEvidence(project: string, task: string, evidence: RunEvidence, mode: LegacyRunMode) {
    return publishEvidence(project,task,evidence,mode);
}

export async function publishManagedRunEvidence(project: string, task: string, evidence: ManagedRunEvidence) {
    if (evidence.outcome !== 'completed' ||
        ![evidence.sourceSha256,evidence.candidateSha256,evidence.testSha256,evidence.reviewContextRevision].every(isDigest) ||
        evidence.reviewContextAlgorithm!==reviewContextAlgorithm ||
        evidence.sourceSha256 === evidence.candidateSha256) throw new Error('Invalid managed-run evidence.');
    return publishEvidence(project,task,evidence,'managed-local-verified');
}

const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

async function publishEvidence<T extends RunEvidence, M extends LegacyRunMode | 'managed-local-verified'>(
    project:string, task:string, evidence:T, mode:M,
) {
    const projectId = uuid(project);
    const taskId = uuid(task);
    const runId = uuid(evidence.runId);
    if (![evidence.checkpointRevision, evidence.artifactSha256].every(value => /^[a-f0-9]{64}$/.test(value))) {
        throw new Error('The checkpoint and artifact hashes must be SHA-256 digests.');
    }
    const body = { ...evidence, runId, mode };
    const endpoint=`/framer/v1/projects/${projectId}/tasks/${taskId}/run-evidence`;
    const managed=mode==='managed-local-verified';
    const receipt = managed ? (await readJson(endpoint,JSON.stringify(body),defaultResponseBytes,{evidence:true})).input
        : await requestJson(endpoint,JSON.stringify(body));
    if (!receipt || typeof receipt !== 'object' || !Object.entries(body).every(([key, value]) =>
        (receipt as Record<string, unknown>)[key] === value) ||
        !('createdAt' in receipt) || typeof receipt.createdAt !== 'string' || !Number.isFinite(Date.parse(receipt.createdAt))) {
        if (managed) throw new ChatLedgerEvidenceError('contract');
        throw new Error('ChatLedger returned an invalid run evidence receipt.');
    }
    return { ...body, createdAt: receipt.createdAt };
}

export async function readManagedRunEvidence(project:string,task:string,run:string) {
    const runId = uuid(run);
    const payload = await requestJson(`/framer/v1/projects/${uuid(project)}/tasks/${uuid(task)}/run-evidence`);
    if (!payload || typeof payload !== 'object' || !('evidence' in payload) || !Array.isArray(payload.evidence)) {
        throw new Error('Invalid ChatLedger evidence list.');
    }
    const entry = payload.evidence.find(row=>row && row.runId===runId);
    if (!entry || entry.mode !== 'managed-local-verified' || entry.outcome !== 'completed' ||
        ![entry.sourceSha256,entry.candidateSha256,entry.testSha256,entry.checkpointRevision,entry.artifactSha256].every(isDigest) ||
        entry.sourceSha256 === entry.candidateSha256 || typeof entry.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(entry.createdAt))) throw new Error('No valid scoped managed receipt.');
    return {mode:'managed-local-verified' as const,runId,outcome:'completed' as const,sourceSha256:entry.sourceSha256,
        candidateSha256:entry.candidateSha256,testSha256:entry.testSha256,checkpointRevision:entry.checkpointRevision,
        artifactSha256:entry.artifactSha256,createdAt:entry.createdAt,...reviewContextFields(entry, true)};
}
