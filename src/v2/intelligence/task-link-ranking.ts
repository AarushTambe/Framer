import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FTS5Retriever } from '../../core/retrieval/fts5';
import { validateSafePath } from '../../core/repository/paths';

const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const identifier = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;
const maxFileBytes = 256 * 1024;

interface Scope {
    projectId: string;
    repositoryId: string;
    taskId: string;
    selectionId: string;
}

interface Source {
    path: string;
    contentHash: string;
    line?: number;
    endLine?: number;
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid task-link response.');
    return value as Record<string, unknown>;
}

function digest(value: unknown): string {
    if (typeof value !== 'string' || !hash.test(value)) throw new Error('Invalid task-link revision or content digest.');
    return value;
}

function relativePath(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 1024 && value.split('/').every(part =>
        part.length > 0 && part.length <= 255 && !/[<>:"|?*\\\x00-\x1f\x7f]/.test(part) && !/[. ]$/.test(part));
}

function source(value: unknown, symbol: boolean): Source {
    const item = record(value);
    if (!relativePath(item.path) || !/\.[cm]?[jt]sx?$/i.test(item.path)) throw new Error('Invalid task-link source path.');
    if (symbol) {
        const {line, endLine} = item;
        if (typeof line !== 'number' || typeof endLine !== 'number' || !Number.isInteger(line) ||
            !Number.isInteger(endLine) || line < 1 || endLine < line || endLine > maxFileBytes + 1) {
            throw new Error('Invalid task-link source range.');
        }
        return {path: item.path, contentHash: digest(item.contentHash), line, endLine};
    }
    if (item.line !== undefined || item.endLine !== undefined) throw new Error('Unexpected file range in task-link response.');
    return {path: item.path, contentHash: digest(item.contentHash)};
}

function parseLinks(input: unknown, scope: Scope) {
    const envelope = record(input);
    if (envelope.schemaVersion !== 1 || Object.entries(scope).some(([key, value]) => envelope[key] !== value) ||
        !Array.isArray(envelope.links) || envelope.links.length > 20 || typeof envelope.partial !== 'boolean') {
        throw new Error('Task-link response has an invalid schema or scope.');
    }
    const seen = new Set<string>();
    const sourceRevision = digest(envelope.sourceRevision);
    const links = envelope.links.map((value: unknown) => {
        const {id, nodeId, relation, evidence, pinned, status, comparison} = record(value);
        if (typeof id !== 'string' || !uuid.test(id) || seen.has(id) || typeof nodeId !== 'string' ||
            (!nodeId.startsWith('file:') && !nodeId.startsWith('symbol:')) || relation !== 'affects' ||
            record(evidence).kind !== 'explicit' || (status !== 'current' && status !== 'changed' && status !== 'unobserved')) {
            throw new Error('Invalid task-link evidence.');
        }
        seen.add(id);
        const pin = record(pinned);
        const symbol = nodeId.startsWith('symbol:');
        const linkedSource = source(pin.source, symbol);
        const prefix = symbol ? 'symbol:' + linkedSource.path + '#' : 'file:' + linkedSource.path;
        const names = nodeId.slice(prefix.length).split('.');
        if (symbol ? !nodeId.startsWith(prefix) || names.length > 2 ||
            names.some(name => name.length > 255 || !identifier.test(name)) : nodeId !== prefix) {
            throw new Error('Task-link node does not match its source.');
        }
        const comparable = comparison === undefined ? undefined : source(record(comparison).source, symbol);
        if (status === 'current' && (!comparable || JSON.stringify(comparable) !== JSON.stringify(linkedSource))) {
            throw new Error('Task-link current evidence conflicts with its pinned source.');
        }
        return {id, nodeId, status, pinnedSelectionId: digest(pin.selectionId),
            pinnedSourceRevision: digest(pin.sourceRevision), source: linkedSource};
    });
    return {links, sourceRevision, partial: envelope.partial};
}

function localFingerprint(repoRoot: string, relative: string): string | undefined {
    let fd: number | undefined;
    try {
        const candidate = validateSafePath(repoRoot, relative);
        const canonicalRoot = fs.realpathSync(repoRoot);
        const hasExpectedLocation = () =>
            path.relative(canonicalRoot, fs.realpathSync(candidate)).split(path.sep).join('/') === relative;
        if (!hasExpectedLocation()) return;
        fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
        const stat = fs.fstatSync(fd);
        const current = fs.lstatSync(candidate);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFileBytes || !current.isFile() ||
            stat.dev !== current.dev || stat.ino !== current.ino || !hasExpectedLocation()) return;
        const bytes = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < bytes.length) {
            const size = fs.readSync(fd, bytes, length, bytes.length - length, null);
            if (!size) break;
            length += size;
        }
        if (length !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) return;
        return createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function evaluate(paths: string[], expected: Set<string>) {
    const hits = paths.filter(file => expected.has(file)).length;
    return {hits, returned: paths.length, relevant: expected.size,
        precision: paths.length ? hits / paths.length : 0, recall: hits / expected.size};
}

export function compareTaskLinks(repoRoot: string, query: string, scope: Scope, input: unknown,
    limit: number, expectedPaths: string[]) {
    if (!query.trim() || query.length > 512 || !Number.isInteger(limit) || limit < 1 || limit > 10 ||
        expectedPaths.length > 100 || !expectedPaths.every(relativePath)) {
        throw new Error('Provide a 1–512 character query, result limit 1–10 and up to 100 relative expected paths.');
    }
    const trace = parseLinks(input, scope);
    const lexicalStart = performance.now();
    const indexAvailable = fs.existsSync(path.join(repoRoot, '.framer', 'index.db'));
    const lexical = new Map<string, {path: string; line: number; endLine: number; provenance: 'lexical'}>();
    for (const row of new FTS5Retriever(repoRoot).search(query, 100)) {
        if (!relativePath(row.path) || lexical.has(row.path)) continue;
        lexical.set(row.path, {path: row.path, line: row.startLine, endLine: row.endLine, provenance: 'lexical'});
        if (lexical.size === limit) break;
    }
    const lexicalMs = performance.now() - lexicalStart;
    const expansionStart = performance.now();
    const linked = new Map<string, Source & {provenance: 'explicit-task-link'; linkId: string; nodeId: string;
        pinnedSelectionId: string; pinnedSourceRevision: string}>();
    const excluded: {linkId: string; reason: string}[] = [];
    const fingerprints = new Map<string, string | undefined>();
    for (const {id, nodeId, status, source, pinnedSelectionId, pinnedSourceRevision} of trace.links) {
        if (status !== 'current') {
            excluded.push({linkId: id, reason: status});
            continue;
        }
        if (!fingerprints.has(source.path)) fingerprints.set(source.path, localFingerprint(repoRoot, source.path));
        if (fingerprints.get(source.path) !== source.contentHash) {
            excluded.push({linkId: id, reason: 'local-content-unverified'});
            continue;
        }
        if (!linked.has(source.path)) linked.set(source.path, {...source, provenance: 'explicit-task-link',
            linkId: id, nodeId, pinnedSelectionId, pinnedSourceRevision});
    }
    const expanded = [...linked.values(), ...[...lexical.values()].filter(item => !linked.has(item.path))].slice(0, limit);
    const gold = new Set(expectedPaths);
    return {schemaVersion: 1, ...scope, sourceRevision: trace.sourceRevision, partial: trace.partial, limit,
        lexical: {status: indexAvailable ? 'available' : 'index-unavailable', candidates: [...lexical.values()]},
        expanded: {candidates: expanded, excluded},
        timingsMs: {lexical: lexicalMs, expansion: performance.now() - expansionStart},
        ...(gold.size > 0 && indexAvailable && {evaluation: {
            lexical: evaluate([...lexical.keys()], gold), expanded: evaluate(expanded.map(item => item.path), gold),
        }}),
    };
}
