import { createHash } from 'node:crypto';

const namespaces = ['authoritativeTask', 'persistentProjectState', 'repositoryFacts', 'framerAnalysis', 'diagnosticTelemetry'] as const;
const legacy = ['task', 'projectState', 'targetSurface', 'architecturalInvariants', 'budgetInfo'];
const version = 1;
const hexDigest = /^[a-f0-9]{64}$/;

function object(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a JSON object.');
    return input as Record<string, unknown>;
}

function revision(input: unknown): string {
    if (typeof input !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input)) {
        throw new Error('Source revision must be a full lowercase SHA-1 or SHA-256 digest.');
    }
    return input;
}

function strings(input: unknown): input is string[] {
    return Array.isArray(input) && input.every(value => typeof value === 'string');
}

function checkAuthority(task: Record<string, unknown>) {
    const lists = ['explicitRequirements', 'explicitConstraints', 'explicitNonGoals'];
    const criteriaKey = 'authoritativeAcceptanceCriteria';
    const dimensions = ['desiredBehavior', ...lists, criteriaKey];
    if (typeof task.rawTask !== 'string' ||
        Object.keys(task).some(key => !['rawTask', 'specificationCompleteness', 'unspecifiedDimensions', ...dimensions].includes(key)) ||
        (task.desiredBehavior !== undefined && (typeof task.desiredBehavior !== 'string' || task.desiredBehavior.length === 0)) ||
        lists.some(key => task[key] !== undefined && (!strings(task[key]) || task[key].length === 0))) {
        throw new Error('Invalid authoritative task in implementation packet.');
    }
    const criteria = object(task[criteriaKey]);
    const items = criteria.items;
    if (!strings(items) || criteria.status !== (items.length ? 'POPULATED' : 'EMPTY_FOUND') ||
        Object.keys(criteria).some(key => !['status', 'items', 'note'].includes(key)) ||
        (criteria.note !== undefined && typeof criteria.note !== 'string')) {
        throw new Error('Invalid authoritative acceptance criteria.');
    }
    const missing = dimensions.filter(key => key === criteriaKey ? items.length === 0 : task[key] === undefined);
    if (!strings(task.unspecifiedDimensions) || task.unspecifiedDimensions.length !== missing.length ||
        new Set(task.unspecifiedDimensions).size !== missing.length ||
        !task.unspecifiedDimensions.every(key => missing.includes(key)) ||
        task.specificationCompleteness !== (missing.length === dimensions.length ? 'TASK_ONLY' : 'ARCHITECT_SPECIFIED')) {
        throw new Error('Contradictory authoritative task dimensions.');
    }
}

function canonicalPacket(value: unknown, allowedExtras: readonly string[]) {
    const packet = object(value);
    if (Object.keys(packet).some(key => !(namespaces as readonly string[]).includes(key) && !allowedExtras.includes(key))) {
        throw new Error('Unsupported implementation packet namespace.');
    }
    const projected = Object.fromEntries(namespaces.map(key => [key, object(packet[key])]));
    checkAuthority(projected.authoritativeTask);
    return projected;
}

// V1 sorts object keys in UTF-16 code-unit order, retains array order and emits compact JSON.
export function canonicalJson(value: unknown, depth = 0): string {
    if (depth > 64 || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error('Unsupported value in packet JSON.');
    }
    if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        const entries = object(value);
        return '{' + Object.keys(entries).sort().map(key =>
            JSON.stringify(key) + ':' + canonicalJson(entries[key], depth + 1)).join(',') + '}';
    }
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return JSON.stringify(value);
    }
    throw new Error('Unsupported value in packet JSON.');
}

function seal(value: unknown) {
    return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function freezePacket(input: unknown, source: string) {
    const sourceRevision = revision(source);
    const body = { schemaVersion: version, sourceRevision,
        implementationPacket: canonicalPacket(object(input).implementationPacket, legacy) };
    return { ...body, sha256: seal(body) };
}

export function verifyPacket(input: unknown, expectedSource: string, expectedSha256?: string) {
    const envelope = object(input);
    const keys = ['schemaVersion', 'sourceRevision', 'implementationPacket', 'sha256'];
    if (Object.keys(envelope).length !== keys.length || Object.keys(envelope).some(key => !keys.includes(key)) ||
        envelope.schemaVersion !== version || typeof envelope.sha256 !== 'string' || !hexDigest.test(envelope.sha256) ||
        (expectedSha256 !== undefined && !hexDigest.test(expectedSha256))) {
        throw new Error('Unsupported frozen packet format.');
    }
    const sourceRevision = revision(envelope.sourceRevision);
    const body = { schemaVersion: version, sourceRevision, implementationPacket: canonicalPacket(envelope.implementationPacket, []) };
    if (seal(body) !== envelope.sha256 || (expectedSha256 !== undefined && expectedSha256 !== envelope.sha256)) {
        throw new Error('Frozen packet SHA-256 mismatch.');
    }
    if (sourceRevision !== revision(expectedSource)) throw new Error('Frozen packet source revision mismatch.');
    return { schemaVersion: version, sourceRevision, sha256: envelope.sha256, integrity: 'verified' };
}
