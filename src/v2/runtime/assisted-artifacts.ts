import { createHash, randomUUID } from 'node:crypto';
import fs, { type Stats } from 'node:fs';
import path from 'node:path';

const sha256 = /^[a-f0-9]{64}$/;
const maxArtifactBytes = 4 * 1024 * 1024;

function sameFile(before: Stats, after: Stats) {
    return before.dev === after.dev && before.ino === after.ino &&
        after.isFile() && after.nlink === 1;
}

function privateRoot(root: string) {
    if (!path.isAbsolute(root)) throw new Error('The artifact root must be an absolute private directory.');
    for (let current = root; ; current = path.dirname(current)) {
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe artifact root.');
        if (path.dirname(current) === current) break;
    }
    const stat = fs.lstatSync(root);
    if (fs.realpathSync.native(root) !== root || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw new Error('The artifact root must be canonical and private.');
    }
    return stat;
}

/**
 * Stores already-authorized bytes in a caller-owned private directory. The caller provisions
 * and protects the root (including its Windows ACL) and scopes artifact use to the journal.
 */
export class AssistedArtifactStore {
    private readonly root: string;
    private readonly identity: Stats;

    constructor(root: string) {
        this.root = path.resolve(root);
        if (!path.isAbsolute(root)) throw new Error('The artifact root must be absolute.');
        this.identity = privateRoot(this.root);
    }

    private filename(digest: string) {
        if (typeof digest !== 'string' || digest.length !== 64 || !sha256.test(digest)) throw new Error('Invalid artifact SHA-256.');
        const current = privateRoot(this.root);
        if (current.dev !== this.identity.dev || current.ino !== this.identity.ino) {
            throw new Error('The artifact root changed.');
        }
        return path.join(this.root, digest + '.blob');
    }

    read(digest: string) {
        const file = this.filename(digest);
        const before = fs.lstatSync(file);
        if (!sameFile(before, before) || before.size > maxArtifactBytes) throw new Error('Unsafe artifact file.');
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
        try {
            const opened = fs.fstatSync(fd);
            if (!sameFile(before, opened) || opened.size > maxArtifactBytes) throw new Error('Unsafe artifact file.');
            const bytes = Buffer.alloc(opened.size + 1);
            let offset = 0;
            while (offset < bytes.length) {
                const size = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
                if (size === 0) break;
                offset += size;
            }
            if (offset !== opened.size || !sameFile(opened, fs.lstatSync(file))) throw new Error('Artifact file changed.');
            const result = bytes.subarray(0, offset);
            if (createHash('sha256').update(result).digest('hex') !== digest) throw new Error('Artifact SHA-256 mismatch.');
            return result;
        } finally {
            fs.closeSync(fd);
        }
    }

    put(bytes: Uint8Array, expectedSha256: string) {
        const file = this.filename(expectedSha256);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxArtifactBytes) throw new Error('Invalid artifact byte count.');
        const content = Buffer.from(bytes);
        if (createHash('sha256').update(content).digest('hex') !== expectedSha256) throw new Error('Artifact SHA-256 mismatch.');
        const receipt = { sha256: expectedSha256, size: content.length };
        try {
            this.read(expectedSha256);
            return receipt;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const staging = path.join(this.root, '.artifact-' + randomUUID() + '.stage');
        const fd = fs.openSync(staging, 'wx', 0o600);
        try {
            try {
                fs.writeFileSync(fd, content);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            // A killed writer can leave a private stage, which readers ignore. Concurrent
            // writers through this store replace the name only with complete, identical bytes.
            this.filename(expectedSha256);
            fs.renameSync(staging, file);
        } finally {
            try {
                fs.unlinkSync(staging);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
        this.read(expectedSha256);
        return receipt;
    }
}
