import { createHash } from 'node:crypto';
import { verifyPacket } from './packet-seal';
import { inspectSources } from './source-manifest';

const digest = /^[a-f0-9]{64}$/;
const maxApprovedPaths = 64;
const maxReplacements = 8;
const maxFileBytes = 16 * 1024;
const maxTotalBytes = 48 * 1024;
const maxEncodedFileLength = 4 * Math.ceil(maxFileBytes / 3);

export interface LocalEditPolicy {
    packetSha256: string;
    baseSha256: string;
    approvedPaths: readonly string[];
}

function fields(value: unknown, keys: readonly string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
        throw new Error('Unsupported local edit preview format.');
    }
    return value as Record<string, unknown>;
}

function textBytes(encoded: unknown) {
    if (typeof encoded !== 'string' || encoded.length > maxEncodedFileLength) {
        throw new Error('Local edit content exceeds the per-file budget or has an invalid format.');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > maxFileBytes || bytes.toString('base64') !== encoded) {
        throw new Error('Local edit content must use canonical base64 within the per-file budget.');
    }
    try {
        if (bytes.includes(0)) throw new Error();
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new Error('Local edit content must be UTF-8 text without NUL bytes.');
    }
    return bytes;
}

export function previewLocalEdits(input: unknown, policy: LocalEditPolicy) {
    const { packetSha256, baseSha256, approvedPaths } = policy;
    if (typeof packetSha256 !== 'string' || !digest.test(packetSha256) ||
        typeof baseSha256 !== 'string' || !digest.test(baseSha256) || !Array.isArray(approvedPaths) ||
        approvedPaths.length < 1 || approvedPaths.length > maxApprovedPaths) {
        throw new Error('Local edit preview requires trusted SHA-256 digests and a bounded path approval list.');
    }
    const envelope = fields(input, ['schemaVersion', 'packet', 'base', 'proposal']);
    const proposal = fields(envelope.proposal, ['schemaVersion', 'packetSha256', 'baseSha256', 'replacements']);
    if (envelope.schemaVersion !== 1 || proposal.schemaVersion !== 1 ||
        proposal.packetSha256 !== packetSha256 || proposal.baseSha256 !== baseSha256 ||
        !Array.isArray(proposal.replacements) || proposal.replacements.length < 1 ||
        proposal.replacements.length > maxReplacements) {
        throw new Error('Local edit proposal is stale or outside the supported replacement bounds.');
    }
    verifyPacket(envelope.packet, baseSha256, packetSha256);
    const { verified: base } = inspectSources(envelope.base, baseSha256);
    const baseByPath = new Map(base.files.map(file => [file.path, file]));
    const approved = new Set(approvedPaths);
    if (approved.size !== approvedPaths.length || [...approved].some(path => !baseByPath.has(path))) {
        throw new Error('Local edit approvals must name distinct exact paths in the trusted base manifest.');
    }

    const replaced = new Set<string>();
    let totalBytes = 0;
    const replacements = Array.from(proposal.replacements, item => {
        const edit = fields(item, ['path', 'expectedBaseSha256', 'contentBase64']);
        const path = edit.path;
        if (typeof path !== 'string' || !approved.has(path) || replaced.has(path)) {
            throw new Error('Local edit targets an unapproved or duplicate path.');
        }
        const original = baseByPath.get(path);
        if (!original || original.sha256 !== edit.expectedBaseSha256) {
            throw new Error('Local edit base file SHA-256 mismatch.');
        }
        const bytes = textBytes(edit.contentBase64);
        totalBytes += bytes.length;
        if (totalBytes > maxTotalBytes) throw new Error('Local edit proposal exceeds the total replacement byte budget.');
        const afterSha256 = createHash('sha256').update(bytes).digest('hex');
        if (afterSha256 === original.sha256) throw new Error('Local edit replacement would leave its target unchanged.');
        replaced.add(path);
        return { path, beforeSha256: original.sha256, afterSha256, beforeBytes: original.bytes, afterBytes: bytes.length };
    });
    replacements.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    return { schemaVersion: 1, mode: 'proposal-only', status: 'preview', packetSha256, baseSha256, replacements } as const;
}
