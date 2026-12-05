import { createHash } from 'node:crypto';
import { integrateAssisted } from './manifest-integration';
import { inspectSources } from './source-manifest';

interface ImportScope {
    base: unknown;
    packet: unknown;
    baseSha256: string;
    packetSha256: string;
    approvedPaths: readonly string[];
    protectedPaths: readonly string[];
}

/** Caller supplies fresh, trusted run scope and authorizes import separately from review. */
export function importAssistedContribution(scope: ImportScope, upload: unknown) {
    if (!upload || typeof upload !== 'object' || Array.isArray(upload)) throw new Error('Invalid assisted import.');
    const fields = upload as Record<string, unknown>;
    const required = ['replacement', 'expectedReplacementSha256', 'surface', 'reportedOutcome'];
    if (Object.keys(fields).length !== required.length || required.some(key => !Object.hasOwn(fields, key)) ||
        typeof fields.expectedReplacementSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(fields.expectedReplacementSha256) ||
        !['codex', 'antigravity', 'claude-code'].includes(String(fields.surface)) || fields.reportedOutcome !== 'completed') {
        throw new Error('Invalid assisted import.');
    }
    const base = inspectSources(scope.base, scope.baseSha256).verified;
    const replacement = inspectSources(fields.replacement, fields.expectedReplacementSha256).verified;
    const originals = new Map(base.files.map(file => [file.path, file.sha256]));
    const allowed = new Set(scope.approvedPaths);
    if (!scope.protectedPaths.length || scope.protectedPaths.some(path => !originals.has(path) || allowed.has(path)) ||
        allowed.size !== scope.approvedPaths.length || replacement.files.length !== allowed.size) {
        throw new Error('Assisted import conflicts with the approved scope.');
    }
    const replacements = replacement.files.map(file => {
        const expectedBaseSha256 = originals.get(file.path);
        if (!allowed.has(file.path) || !expectedBaseSha256 || expectedBaseSha256 === file.sha256) {
            throw new Error('Assisted import must change exactly the approved source paths.');
        }
        return { path: file.path, expectedBaseSha256 };
    });
    const artifact = Buffer.from(JSON.stringify(replacement));
    const result = { schemaVersion: 1, sourceRevision: scope.baseSha256, packetSha256: scope.packetSha256,
        surface: fields.surface, reportedOutcome: fields.reportedOutcome,
        artifactSha256: createHash('sha256').update(artifact).digest('hex') };
    return integrateAssisted({ schemaVersion: 1, base, replacements,
        handoff: { packet: scope.packet, result, artifactBase64: artifact.toString('base64') } },
        scope.baseSha256, fields.expectedReplacementSha256, scope.packetSha256);
}
