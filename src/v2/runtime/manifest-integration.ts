import { createSourceManifest, inspectSources, restoreSources } from './source-manifest';
import { assistedReceipt } from './assisted-receipt';

const digest = /^[a-f0-9]{64}$/;

function object(value: unknown, keys: string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
        Object.keys(value).some(key => !keys.includes(key))) {
        throw new Error('Unsupported workspace integration format.');
    }
    return value as Record<string, unknown>;
}

export function integrateSources(input: unknown, expectedBase: string, expectedReplacement: string) {
    if (typeof expectedBase !== 'string' || !digest.test(expectedBase) ||
        typeof expectedReplacement !== 'string' || !digest.test(expectedReplacement)) {
        throw new Error('Integration requires separately recorded base and replacement SHA-256 digests.');
    }
    const packageBody = object(input, ['schemaVersion', 'base', 'replacement', 'replacements']);
    if (packageBody.schemaVersion !== 1) throw new Error('Unsupported workspace integration format.');
    const base = inspectSources(packageBody.base, expectedBase).verified;
    const replacement = inspectSources(packageBody.replacement, expectedReplacement).verified;
    const allowed = packageBody.replacements;
    if (!Array.isArray(allowed) || allowed.length !== replacement.files.length) {
        throw new Error('Every replacement file requires one explicit allowed path and base file digest.');
    }
    const baseByPath = new Map(base.files.map(file => [file.path, file]));
    const replacementByPath = new Map(replacement.files.map(file => [file.path, file]));
    const approved = new Set<string>();
    for (const entry of allowed) {
        const item = object(entry, ['path', 'expectedBaseSha256']);
        if (typeof item.path !== 'string' || !replacementByPath.has(item.path) || approved.has(item.path)) {
            throw new Error('The explicit replacement allowlist and manifest differ.');
        }
        const original = baseByPath.get(item.path);
        if (!original || item.expectedBaseSha256 !== original.sha256) {
            throw new Error('Replacement path is missing from the base or its expected file SHA-256 conflicts.');
        }
        approved.add(item.path);
    }
    const integrated = createSourceManifest(base.files.map(file => replacementByPath.get(file.path) ?? file));
    const restored = restoreSources(integrated, integrated.sha256);
    return {...restored, baseSha256: base.sha256, replacementSha256: replacement.sha256, replacedPaths: [...approved].sort()};
}

export function integrateAssisted(input: unknown, expectedBase: string, expectedReplacement: string, expectedPacket: string) {
    const { schemaVersion, base, handoff, replacements } = object(input, ['schemaVersion', 'base', 'handoff', 'replacements']);
    if (schemaVersion !== 1 || !digest.test(expectedBase) || !digest.test(expectedPacket)) {
        throw new Error('Assisted integration requires a recorded workspace and packet SHA-256.');
    }
    const receipt = assistedReceipt(handoff, expectedBase, expectedPacket);
    if (receipt.artifactVerification !== 'digest-verified' || receipt.reportedOutcome !== 'completed') {
        throw new Error('Assisted integration requires a completed report with a verified artifact digest.');
    }
    const { artifactBase64 } = object(handoff, ['packet', 'result', 'artifactBase64']);
    let replacement: unknown;
    try {
        replacement = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(artifactBase64 as string, 'base64')));
    } catch {
        throw new Error('The assisted artifact must contain a valid workspace manifest.');
    }
    return { ...integrateSources({ schemaVersion, base, replacement, replacements }, expectedBase, expectedReplacement), handoff: receipt };
}
