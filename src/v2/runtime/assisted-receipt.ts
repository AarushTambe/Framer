import { createHash } from 'node:crypto';
import { canonicalJson, verifyPacket } from './packet-seal';

const digest = /^[a-f0-9]{64}$/;
const surfaces = ['codex', 'antigravity', 'claude-code'];
const outcomes = ['completed', 'failed', 'cancelled'];

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== allowed.length || Object.keys(value).some((key) => !allowed.includes(key))) {
        throw new Error('Invalid assisted result envelope.');
    }
    return value as Record<string, unknown>;
}

export function assistedReceipt(input: unknown, expectedRevision: string, expectedPacket: string) {
    const includesArtifact = input !== null && typeof input === 'object' && Object.hasOwn(input, 'artifactBase64');
    const { packet, result, artifactBase64 } = fields(input,
        includesArtifact ? ['packet', 'result', 'artifactBase64'] : ['packet', 'result']);
    const frozen = verifyPacket(packet, expectedRevision, expectedPacket);
    const { schemaVersion, sourceRevision, packetSha256, surface, reportedOutcome, artifactSha256 } =
        fields(result, ['schemaVersion', 'sourceRevision', 'packetSha256', 'surface', 'reportedOutcome', 'artifactSha256']);
    if (schemaVersion !== 1 || sourceRevision !== frozen.sourceRevision || packetSha256 !== frozen.sha256 ||
        typeof surface !== 'string' || !surfaces.includes(surface) ||
        typeof reportedOutcome !== 'string' || !outcomes.includes(reportedOutcome) ||
        (artifactSha256 !== null && (typeof artifactSha256 !== 'string' || !digest.test(artifactSha256)))) {
        throw new Error('Assisted result does not match the expected packet, revision or result format.');
    }
    let artifactVerification = 'not-performed';
    if (includesArtifact) {
        const maxArtifactBytes = 512 * 1024;
        if (typeof artifactSha256 !== 'string' || typeof artifactBase64 !== 'string' ||
            artifactBase64.length > 4 * Math.ceil(maxArtifactBytes / 3)) {
            throw new Error('Assisted artifact is invalid or exceeds 512 KiB.');
        }
        const bytes = Buffer.from(artifactBase64, 'base64');
        if (bytes.length > maxArtifactBytes || bytes.toString('base64') !== artifactBase64 ||
            createHash('sha256').update(bytes).digest('hex') !== artifactSha256) {
            throw new Error('Assisted artifact SHA-256 mismatch.');
        }
        artifactVerification = 'digest-verified';
    }
    return {
        schemaVersion: 1, sourceRevision, packetSha256, surface, reportedOutcome, artifactSha256,
        mode: 'manual-handoff', evidence: 'user-reported', artifactVerification,
        resultSha256: createHash('sha256').update(canonicalJson(result), 'utf8').digest('hex'),
    };
}
