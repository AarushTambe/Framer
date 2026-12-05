import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const maxFiles = 64;
const maxFileBytes = 256 * 1024;
const maxTotalBytes = 2 * 1024 * 1024;
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const portableDevice = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const secretName = /^(?:credentials?|secrets?|id_(?:rsa|dsa|ecdsa|ed25519))(?:\.|$)|\.(?:pem|key|p12|pfx|jks|kdbx)$/i;
const publicDotfiles = new Set(['.gitignore', '.gitattributes', '.editorconfig']);
const contextFiles = new Set(['.framer/project.md', '.framer/tasks.md', '.framer/decisions.md', '.framer/config.json']);

interface Entry {
    path: string;
    bytes: number;
    sha256: string;
    contentBase64: string;
}

function validPath(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 512 || value.normalize('NFC') !== value) return false;
    const parts = value.split('/');
    return parts.every((part, index) => part.length > 0 && part.length <= 120 &&
        !/[\x00-\x1f\x7f\\<>:"|?*]/.test(part) && !/^\s|\s$|\.$/.test(part) &&
        !portableDevice.test(part) && !secretName.test(part) &&
        (!part.startsWith('.') || (index === parts.length - 1 && publicDotfiles.has(part))));
}

function validatePaths(paths: unknown[]): asserts paths is string[] {
    if (paths.length < 1 || paths.length > maxFiles || !paths.every(validPath)) {
        throw new Error('Supply 1–64 safe, explicit, public repository-relative paths.');
    }
    const files = new Set<string>();
    const directories = new Map<string, string>();
    for (const file of paths) {
        const folded = file.toUpperCase().normalize('NFC');
        if (files.has(folded) || directories.has(folded)) throw new Error('Manifest path collision.');
        const segments = file.split('/');
        for (let depth = 1; depth < segments.length; depth++) {
            const prefix = segments.slice(0, depth).join('/');
            const normalized = prefix.toUpperCase().normalize('NFC');
            const previous = directories.get(normalized);
            if (files.has(normalized) || (previous !== undefined && previous !== prefix)) {
                throw new Error('Manifest path collision.');
            }
            directories.set(normalized, prefix);
        }
        files.add(folded);
    }
}

function sortEntries(entries: Entry[]) {
    return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function readPublicFile(root: string, relative: string) {
    const segments = relative.split('/');
    let parent = root;
    for (const part of segments.slice(0, -1)) {
        parent = path.join(parent, part);
        if (!fs.lstatSync(parent).isDirectory()) throw new Error('Source directories must be ordinary directories.');
    }
    const candidate = path.join(root, ...segments);
    const locationMatches = () => path.relative(root, fs.realpathSync(candidate)).split(path.sep).join('/') === relative;
    const before = fs.lstatSync(candidate);
    if (!before.isFile() || before.nlink !== 1 || !locationMatches() || before.size > maxFileBytes) {
        throw new Error('Source must be an ordinary single-link file no larger than 256 KiB.');
    }
    const fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const opened = fs.fstatSync(fd);
        if (opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size ||
            opened.nlink !== 1 || !opened.isFile() || !locationMatches()) {
            throw new Error('Source changed while opening it.');
        }
        const buffer = Buffer.alloc(opened.size + 1);
        let cursor = 0;
        while (cursor < buffer.length) {
            const count = fs.readSync(fd, buffer, cursor, buffer.length - cursor, null);
            if (!count) break;
            cursor += count;
        }
        const after = fs.fstatSync(fd);
        const named = fs.lstatSync(candidate);
        if (cursor !== opened.size || after.nlink !== 1 || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
            !named.isFile() || named.ino !== after.ino || named.dev !== after.dev || !locationMatches()) {
            throw new Error('Source changed during capture.');
        }
        return buffer.subarray(0, cursor);
    } finally {
        fs.closeSync(fd);
    }
}

/** Read only the fixed metadata files exposed by repository context tools. */
export function readContextFile(worktree: string, relative: string): string | undefined {
    if (!contextFiles.has(relative)) throw new Error('Invalid project context file.');
    try {
        const bytes = readPublicFile(fs.realpathSync(worktree), relative);
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw new Error('Project context contains an unreadable metadata file.');
    }
}

export function createSourceManifest(entries: Entry[]) {
    const body = { schemaVersion: 1, files: sortEntries(entries) };
    return { ...body, sha256: sha256(JSON.stringify(body)) };
}

export function captureSources(worktree: string, paths: string[]) {
    validatePaths(paths);
    const root = fs.realpathSync(worktree);
    let total = 0;
    return createSourceManifest(paths.map(relative => {
        const contents = readPublicFile(root, relative);
        total += contents.length;
        if (total > maxTotalBytes) throw new Error('Selected file contents exceed 2 MiB.');
        return { path: relative, bytes: contents.length, sha256: sha256(contents), contentBase64: contents.toString('base64') };
    }));
}

/** New files may use only an ordinary parent already represented by captured source. */
export function validateSourceCreations(base: ReturnType<typeof captureSources>, requested: string[]) {
    if (!Array.isArray(requested) || requested.length < 1 || requested.length > 8) {
        throw new Error('Select one to eight explicit new file paths.');
    }
    validatePaths([...base.files.map(file=>file.path),...requested]);
    const capturedParents=new Set(base.files.map(file=>path.posix.dirname(file.path)));
    if(requested.some(file=>file.split('/').some(part=>part.toLowerCase()==='node_modules') ||
        !capturedParents.has(path.posix.dirname(file)))) {
        throw new Error('New files require an existing captured parent and may not use reserved paths.');
    }
    return [...requested].sort();
}

export function verifySourceAbsence(worktree:string, base:ReturnType<typeof captureSources>, requested:string[]) {
    const root=fs.realpathSync(worktree);
    for(const file of validateSourceCreations(base,requested)) {
        const parts=file.split('/');
        let parent=root;
        for(const [index,part] of parts.entries()) {
            const dir=fs.opendirSync(parent);
            const folded=part.toUpperCase().normalize('NFC');
            let matches=0,entries=0;
            try {
                for(let entry=dir.readSync();entry;entry=dir.readSync()) {
                    if(++entries>8192) throw new Error('Cannot verify absence in an oversized source directory.');
                    if(entry.name.toUpperCase().normalize('NFC')===folded) matches++;
                }
            } finally {dir.closeSync();}
            const next=path.join(parent,part);
            const info=fs.lstatSync(next,{throwIfNoEntry:false});
            if(index===parts.length-1) {
                if(info || matches!==0) throw new Error('A sealed expected-absent path already exists or has a case collision.');
            } else if(matches!==1 || !info?.isDirectory() || fs.realpathSync(next)!==next) {
                throw new Error('New file ancestry must use ordinary exact-case source directories.');
            }
            parent=next;
        }
    }
}

function object(value: unknown, keys: readonly string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) {
        throw new Error('Invalid workspace manifest format.');
    }
    return value as Record<string, unknown>;
}

export function inspectSources(input: unknown, expected?: string) {
    const value = object(input, ['schemaVersion', 'files', 'sha256']);
    if (value.schemaVersion !== 1 || typeof value.sha256 !== 'string' || !digest.test(value.sha256) ||
        !Array.isArray(value.files) || value.files.length < 1 || value.files.length > maxFiles) {
        throw new Error('Invalid workspace manifest format.');
    }
    const rows = value.files.map(item => object(item, ['path', 'bytes', 'sha256', 'contentBase64']));
    const paths = rows.map(item => item.path);
    validatePaths(paths);
    let total = 0;
    const entries = rows.map((row, index) => {
        if (typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 0 ||
            row.bytes > maxFileBytes || typeof row.sha256 !== 'string' || !digest.test(row.sha256) ||
            typeof row.contentBase64 !== 'string' || row.contentBase64.length !== 4 * Math.ceil(row.bytes / 3)) {
            throw new Error('Invalid workspace manifest file.');
        }
        const contents = Buffer.from(row.contentBase64, 'base64');
        total += contents.length;
        if (total > maxTotalBytes || contents.length !== row.bytes || contents.toString('base64') !== row.contentBase64 ||
            sha256(contents) !== row.sha256) throw new Error('Workspace file content integrity failure.');
        return { path: paths[index], bytes: row.bytes, sha256: row.sha256, contentBase64: row.contentBase64 };
    });
    const verified = createSourceManifest(entries);
    if (verified.sha256 !== value.sha256 || (expected !== undefined && expected !== verified.sha256)) {
        throw new Error('Workspace manifest SHA-256 mismatch.');
    }
    return { verified, total };
}

export function verifySources(input: unknown, expected?: string) {
    const {verified, total} = inspectSources(input, expected);
    return {schemaVersion: 1, sha256: verified.sha256, files: verified.files.length, bytes: total, integrity: 'verified'};
}

function prepareDestination(workspace: string, relative: string) {
    if (!fs.lstatSync(workspace).isDirectory() || fs.realpathSync(workspace) !== workspace) {
        throw new Error('Disposable workspace location changed.');
    }
    const segments = relative.split('/');
    let parent = workspace;
    for (const part of segments.slice(0, -1)) {
        parent = path.join(parent, part);
        if (!fs.lstatSync(parent, {throwIfNoEntry: false})) fs.mkdirSync(parent, {mode: 0o700});
        if (!fs.lstatSync(parent).isDirectory() || fs.realpathSync(parent) !== parent) {
            throw new Error('Restore destination must use ordinary directories.');
        }
    }
    return path.join(parent, segments.at(-1)!);
}

export function restoreSources(input: unknown, expected: string) {
    if (typeof expected !== 'string' || !digest.test(expected)) {
        throw new Error('Restore requires a separately recorded SHA-256 digest.');
    }
    const {verified, total} = inspectSources(input, expected);
    const temp = fs.realpathSync(os.tmpdir());
    const workspace = fs.mkdtempSync(path.join(temp, 'framer-restore-'));
    try {
        for (const entry of verified.files) {
            const destination = prepareDestination(workspace, entry.path);
            fs.writeFileSync(destination, Buffer.from(entry.contentBase64, 'base64'), {flag: 'wx', mode: 0o600});
            if (sha256(readPublicFile(workspace, entry.path)) !== entry.sha256) {
                throw new Error('Restored file integrity failure.');
            }
        }
        return {schemaVersion: 1, sha256: verified.sha256, files: verified.files.length, bytes: total, workspace};
    } catch (error) {
        const resolved = fs.existsSync(workspace) ? fs.realpathSync(workspace) : undefined;
        if (resolved === workspace && path.dirname(resolved) === temp && path.basename(resolved).startsWith('framer-restore-')) {
            fs.rmSync(resolved, {recursive: true});
        }
        throw error;
    }
}
