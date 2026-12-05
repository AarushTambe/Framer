import { verifyPacket } from './packet-seal';

const maxTasks = 32;
const maxCriteria = 128;
const taskId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function object(value: unknown, required: string[] = [], optional: string[] = []): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid plan proposal format.');
    const result = value as Record<string, unknown>;
    if (required.length && (required.some(key => !Object.hasOwn(result, key)) ||
        Object.keys(result).some(key => !required.includes(key) && !optional.includes(key)))) {
        throw new Error('Invalid plan proposal format.');
    }
    return result;
}

function summary(value: unknown, limit: number): string {
    if (typeof value !== 'string' || value.length > limit || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error('Plan summaries and claims must be bounded single-line text.');
    }
    return value.trim();
}

function parseTask(value: unknown, criterionCount: number) {
    const row = object(value, ['id', 'summary', 'dependsOn', 'acceptanceCriteria']);
    const { id, dependsOn, acceptanceCriteria } = row;
    if (typeof id !== 'string' || !taskId.test(id) || !Array.isArray(dependsOn) || dependsOn.length >= maxTasks ||
        !dependsOn.every(dependency => typeof dependency === 'string' && taskId.test(dependency)) ||
        new Set(dependsOn).size !== dependsOn.length) {
        throw new Error('Invalid plan task identifier or duplicate dependency.');
    }
    if (!Array.isArray(acceptanceCriteria) || acceptanceCriteria.length > criterionCount ||
        !acceptanceCriteria.every(index => Number.isInteger(index) && index >= 0 && index < criterionCount) ||
        new Set(acceptanceCriteria).size !== acceptanceCriteria.length) {
        throw new Error('Invalid or duplicate acceptance criterion index.');
    }
    return { id, summary: summary(row.summary, 512), dependsOn: [...dependsOn].sort() as string[],
        acceptanceCriteria: [...acceptanceCriteria].sort((a, b) => a - b) as number[] };
}

export function validatePlanProposal(input: unknown, expectedRevision: string, expectedSha256: string) {
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
        throw new Error('Plan validation requires a separately recorded packet SHA-256.');
    }
    const envelope = object(input, ['schemaVersion', 'packet', 'proposal']);
    if (envelope.schemaVersion !== 1) throw new Error('Invalid plan request version.');
    const packet = verifyPacket(envelope.packet, expectedRevision, expectedSha256);
    const body = object(object(envelope.packet).implementationPacket);
    const criteria = object(object(body.authoritativeTask).authoritativeAcceptanceCriteria).items;
    if (!Array.isArray(criteria) || criteria.length > maxCriteria) {
        throw new Error('Plan validation supports at most 128 explicit acceptance criteria.');
    }
    const proposal = object(envelope.proposal, ['schemaVersion', 'tasks'], ['diagnosticClaim']);
    if (proposal.schemaVersion !== 1 || !Array.isArray(proposal.tasks) ||
        proposal.tasks.length === 0 || proposal.tasks.length > maxTasks) {
        throw new Error('Expected a version 1 proposal with 1–32 tasks.');
    }
    const tasks = proposal.tasks.map(value => parseTask(value, criteria.length));
    const byId = new Map(tasks.map(task => [task.id, task]));
    if (byId.size !== tasks.length) throw new Error('Duplicate proposed plan task ID.');
    const ordered: typeof tasks = [];
    const active = new Set<string>();
    const visited = new Set<string>();
    function visit(id: string) {
        if (visited.has(id)) return;
        if (active.has(id)) throw new Error('Proposed plan dependency cycle.');
        const task = byId.get(id);
        if (!task) throw new Error('Unknown proposed plan dependency.');
        active.add(id);
        task.dependsOn.forEach(visit);
        active.delete(id);
        visited.add(id);
        ordered.push(task);
    }
    [...byId.keys()].sort().forEach(visit);
    const referenced = new Set(tasks.flatMap(task => task.acceptanceCriteria));
    if (referenced.size !== criteria.length) throw new Error('Proposal does not reference every explicit acceptance criterion.');
    const diagnosticClaim = proposal.diagnosticClaim === undefined ? undefined :
        { text: summary(proposal.diagnosticClaim, 512), status: 'unverified' };
    return { framerAnalysis: { planProposal: {
        schemaVersion: 1, status: 'unverified', sourceRevision: packet.sourceRevision, packetSha256: packet.sha256,
        criteriaCoverage: { status: criteria.length ? 'referenced' : 'missing', count: referenced.size },
        tasks: ordered, ...(diagnosticClaim && {diagnosticClaim}),
    } } };
}
