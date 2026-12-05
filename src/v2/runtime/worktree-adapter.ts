import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { canonicalJson } from './packet-seal';
import type { AtomicWorktree, Image, Target } from './worktree-promotion';

const maxFileBytes = 4 * 1024 * 1024;
const opIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,160}$/;
const relativeSegment = /^[A-Za-z0-9._-]+$/;
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function safeSegments(relativePath: string): string[] {
    if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 260 ||
        relativePath.startsWith('/') || relativePath.endsWith('/') || relativePath.includes('\\') ||
        /[\x00-\x1f\x7f:]/.test(relativePath)) {
        throw new Error('Unsafe worktree relative path.');
    }
    const parts = relativePath.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part === '.git' || !relativeSegment.test(part))) {
        throw new Error('Unsafe worktree path segment.');
    }
    return parts;
}

function assertExactDirectoryCase(parentDir: string, childName: string) {
    const entries = fs.readdirSync(parentDir);
    if (entries.includes(childName)) return true;
    const lower = childName.toLowerCase();
    if (entries.some(entry => entry.toLowerCase() === lower)) {
        throw new Error('Worktree path collides by case with an existing entry.');
    }
    return false;
}

function resolveRealWorktreeRoot(worktreeRoot: string, requireGitWorktree: boolean): string {
    const resolved = path.resolve(worktreeRoot);
    const info = fs.lstatSync(resolved);
    if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error('Worktree root must be a real directory.');
    }
    const real = fs.realpathSync.native(resolved);
    if (real !== resolved) {
        throw new Error('Worktree root must not traverse a symlink or junction.');
    }
    if (requireGitWorktree) {
        const gitEntry = fs.lstatSync(path.join(real, '.git'), { throwIfNoEntry: false });
        if (!gitEntry || !gitEntry.isFile() || gitEntry.nlink !== 1) {
            throw new Error('Promotion target must be an isolated Git worktree (.git file).');
        }
    }
    return real;
}

function resolveParentChain(root: string, segments: string[], createMissing: boolean): { parentDir: string; parentIdentity: string } {
    let current = root;
    let currentStat = fs.lstatSync(current);
    for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        const existsWithExactCase = assertExactDirectoryCase(current, seg);
        const next = path.join(current, seg);
        if (!existsWithExactCase) {
            if (!createMissing) {
                return { parentDir: next, parentIdentity: `missing:${currentStat.dev}:${currentStat.ino}:${i}` };
            }
            fs.mkdirSync(next, { mode: 0o755 });
        }
        const info = fs.lstatSync(next);
        if (!info.isDirectory() || info.isSymbolicLink()) {
            throw new Error('Worktree parent path must be an ordinary directory.');
        }
        if (fs.realpathSync.native(next) !== next) {
            throw new Error('Worktree parent path must not traverse a symlink or junction.');
        }
        current = next;
        currentStat = info;
    }
    return { parentDir: current, parentIdentity: `${currentStat.dev}:${currentStat.ino}` };
}

function readVerifiedFile(fullPath: string): { stat: fs.Stats; bytes: Buffer } {
    const before = fs.lstatSync(fullPath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxFileBytes) {
        throw new Error('Worktree target must be a bounded single-link regular file.');
    }
    const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
            opened.size !== before.size || opened.size > maxFileBytes) {
            throw new Error('Worktree file changed while opening.');
        }
        const bytes = Buffer.alloc(opened.size);
        let offset = 0;
        while (offset < bytes.length) {
            const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
            if (count === 0) break;
            offset += count;
        }
        const after = fs.fstatSync(fd);
        const named = fs.lstatSync(fullPath);
        if (offset !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
            !named.isFile() || named.nlink !== 1 || named.dev !== after.dev || named.ino !== after.ino) {
            throw new Error('Worktree file changed during read.');
        }
        return { stat: after, bytes };
    } finally {
        fs.closeSync(fd);
    }
}

export interface LocalAtomicWorktreeOptions {
    worktreeRoot: string;
    stateDb: Database.Database;
    lockPath: string;
    target: Target;
    requireGitWorktree?: boolean;
    /** Optional deterministic test hook invoked after durable write/cas-prepare and before final rename/unlink. */
    onBeforeCommitWrite?: (operation: string, file: string) => void;
    /** Optional deterministic test hook invoked after filesystem rename/unlink and before CAS receipt commit. */
    onAfterCommitWrite?: (operation: string, file: string) => void;
}

/**
 * Filesystem-backed `AtomicWorktree` implementation for isolated Git worktrees.
 * Enforces single-link regular files, parent-chain symlink/junction/case checks,
 * cross-process lockfile exclusivity, and durable CAS operation receipts.
 */
export function createLocalAtomicWorktree(options: LocalAtomicWorktreeOptions): AtomicWorktree {
    const { stateDb, target } = options;
    if (stateDb.name === ':memory:' || Number(stateDb.pragma('synchronous', { simple: true })) < 2) {
        throw new Error('AtomicWorktree requires a durable SQLite state database with synchronous=FULL.');
    }
    if (target.isolated !== true) {
        throw new Error('AtomicWorktree requires an isolated target.');
    }
    const requireGit = options.requireGitWorktree !== false;
    const root = resolveRealWorktreeRoot(options.worktreeRoot, requireGit);
    const lockFile = path.resolve(options.lockPath);
    if (path.dirname(lockFile) === root || lockFile.startsWith(root + path.sep)) {
        throw new Error('Worktree lockfile must live outside the worktree root.');
    }
    stateDb.exec(`
        CREATE TABLE IF NOT EXISTS worktree_consumed_approvals_v1 (
            id TEXT PRIMARY KEY,
            consumed_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS worktree_cas_operations_v1 (
            op_id TEXT PRIMARY KEY,
            outcome_json TEXT NOT NULL,
            recorded_at INTEGER NOT NULL
        ) STRICT;
    `);
    let exclusiveDepth = 0;

    function readImage(file: string): Image {
        const segments = safeSegments(file);
        const { parentDir, parentIdentity } = resolveParentChain(root, segments, false);
        const leaf = segments[segments.length - 1];
        if (!fs.lstatSync(parentDir, { throwIfNoEntry: false })) {
            return { identity: `absent:${file}:${parentIdentity}`, contentBase64: null, mode: null };
        }
        const existsExact = assertExactDirectoryCase(parentDir, leaf);
        if (!existsExact) {
            return { identity: `absent:${file}:${parentIdentity}`, contentBase64: null, mode: null };
        }
        const fullPath = path.join(parentDir, leaf);
        const { stat, bytes } = readVerifiedFile(fullPath);
        const mode = process.platform === 'win32'
            ? ((stat.mode & 0o200) !== 0 ? 0o644 : 0o444)
            : (stat.mode & 0o777);
        return {
            identity: `file:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${sha(bytes)}`,
            contentBase64: bytes.toString('base64'),
            mode,
        };
    }

    return {
        withExclusive<T>(operation: () => T): T {
            if (exclusiveDepth > 0) return operation();
            const fd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
            try {
                fs.writeFileSync(fd, `${process.pid}\n`);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            exclusiveDepth++;
            try {
                return operation();
            } finally {
                exclusiveDepth--;
                fs.unlinkSync(lockFile);
            }
        },

        consumeApproval(id: string): boolean {
            if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
                throw new Error('Invalid promotion approval digest.');
            }
            const result = stateDb.prepare('INSERT OR IGNORE INTO worktree_consumed_approvals_v1 VALUES (?, ?)').run(id, Date.now());
            return result.changes === 1;
        },

        inspect(): Target {
            resolveRealWorktreeRoot(root, requireGit);
            return structuredClone(target);
        },

        read(file: string): Image {
            return readImage(file);
        },

        operation(operationId: string): Image | 'conflict' | 'not-started' | 'unknown' {
            if (!opIdPattern.test(operationId)) throw new Error('Invalid CAS operation identifier.');
            const row = stateDb.prepare('SELECT outcome_json AS outcome FROM worktree_cas_operations_v1 WHERE op_id = ?')
                .get(operationId) as { outcome: string } | undefined;
            if (!row) return 'not-started';
            const parsed = JSON.parse(row.outcome) as Image | 'conflict';
            return parsed;
        },

        compareAndSwap(operationId: string, file: string, before: Image, after: Pick<Image, 'contentBase64' | 'mode'>): Image | 'conflict' {
            if (exclusiveDepth < 1) throw new Error('compareAndSwap must run inside withExclusive.');
            if (!opIdPattern.test(operationId)) throw new Error('Invalid CAS operation identifier.');
            const existing = stateDb.prepare('SELECT outcome_json AS outcome FROM worktree_cas_operations_v1 WHERE op_id = ?')
                .get(operationId) as { outcome: string } | undefined;
            if (existing) return JSON.parse(existing.outcome) as Image | 'conflict';

            const record = (outcome: Image | 'conflict') => {
                stateDb.prepare('INSERT INTO worktree_cas_operations_v1 VALUES (?, ?, ?)').run(operationId, canonicalJson(outcome), Date.now());
                return outcome;
            };

            const current = readImage(file);
            if (canonicalJson(current) !== canonicalJson(before)) {
                return record('conflict');
            }

            const segments = safeSegments(file);
            if (after.contentBase64 === null) {
                const { parentDir } = resolveParentChain(root, segments, false);
                const fullPath = path.join(parentDir, segments[segments.length - 1]);
                options.onBeforeCommitWrite?.(operationId, file);
                if (canonicalJson(readImage(file)) !== canonicalJson(before)) {
                    return record('conflict');
                }
                fs.unlinkSync(fullPath);
                options.onAfterCommitWrite?.(operationId, file);
                return record(readImage(file));
            }

            const bytes = Buffer.from(after.contentBase64, 'base64');
            if (bytes.length > maxFileBytes) throw new Error('Replacement exceeds worktree file size limit.');
            const { parentDir } = resolveParentChain(root, segments, true);
            const leaf = segments[segments.length - 1];
            const fullPath = path.join(parentDir, leaf);
            const mode = after.mode ?? 0o644;

            if (before.contentBase64 === null) {
                // Kernel-atomic creation: O_CREAT | O_EXCL fails with EEXIST if an external writer created the file.
                options.onBeforeCommitWrite?.(operationId, file);
                let fd: number;
                try {
                    fd = fs.openSync(fullPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                        return record('conflict');
                    }
                    throw error;
                }
                try {
                    let offset = 0;
                    while (offset < bytes.length) {
                        offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
                    }
                    fs.fsyncSync(fd);
                } finally {
                    fs.closeSync(fd);
                }
                if (process.platform !== 'win32') fs.chmodSync(fullPath, mode);
                options.onAfterCommitWrite?.(operationId, file);
                return record(readImage(file));
            }

            // Existing-file replacement: verify target stability via open descriptor before staging, close before Windows rename.
            const targetFd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
            const tmpPath = path.join(parentDir, `.framer-cas-${sha(operationId).slice(0, 16)}.tmp`);
            let initialStat: fs.Stats;
            let tmpStat: fs.Stats;
            try {
                initialStat = fs.fstatSync(targetFd);
                const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
                try {
                    let offset = 0;
                    while (offset < bytes.length) {
                        offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
                    }
                    fs.fsyncSync(fd);
                    tmpStat = fs.fstatSync(fd);
                } finally {
                    fs.closeSync(fd);
                }
                options.onBeforeCommitWrite?.(operationId, file);
                const currentStat = fs.fstatSync(targetFd);
                if (currentStat.mtimeMs !== initialStat.mtimeMs || currentStat.ctimeMs !== initialStat.ctimeMs ||
                    currentStat.size !== initialStat.size || canonicalJson(readImage(file)) !== canonicalJson(before)) {
                    fs.unlinkSync(tmpPath);
                    return record('conflict');
                }
            } catch (error) {
                if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) fs.unlinkSync(tmpPath);
                throw error;
            } finally {
                fs.closeSync(targetFd);
            }
            try {
                fs.renameSync(tmpPath, fullPath);
                if (process.platform !== 'win32') fs.chmodSync(fullPath, mode);
                const postStat = fs.lstatSync(fullPath);
                if (postStat.dev !== tmpStat.dev || postStat.ino !== tmpStat.ino) {
                    throw new Error('Worktree target inode changed unexpectedly during atomic rename.');
                }
            } catch (error) {
                if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) fs.unlinkSync(tmpPath);
                throw error;
            }
            options.onAfterCommitWrite?.(operationId, file);
            return record(readImage(file));
        },
    };
}
