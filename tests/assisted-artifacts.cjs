const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const { AssistedArtifactStore } = require(path.join(build, 'v2/runtime/assisted-artifacts.js'));
const content = Buffer.from([0, 255, 128, 13, 10, 42]);
const digest = createHash('sha256').update(content).digest('hex');

if (process.argv[2] === '--crash-fixture') {
    const root = process.argv[3];
    if (process.argv[4] === 'before-publish') {
        fs.renameSync = () => {
            fs.writeSync(process.stdout.fd, 'before publish\n');
            process.kill(process.pid, 'SIGKILL');
            throw new Error('Fixture survived termination.');
        };
    }
    new AssistedArtifactStore(root).put(content, digest);
    fs.writeSync(process.stdout.fd, 'artifact committed\n');
    process.kill(process.pid, 'SIGKILL');
    throw new Error('Fixture survived termination.');
} else {
    function fixture(t) {
        const temp = fs.realpathSync.native(os.tmpdir());
        const root = fs.mkdtempSync(path.join(temp, 'framer-assisted-artifacts-'));
        t.after(() => {
            assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
            fs.rmSync(root, { recursive: true });
        });
        return root;
    }

    test('reopens committed exact bytes after process termination and restores a verified copy', t => {
        const root = fixture(t);
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const interrupt = (phase, marker) => {
            const child = spawnSync(process.execPath, [__filename, '--crash-fixture', root, phase],
                { env, encoding: 'utf8', timeout: 15000 });
            assert.ifError(child.error);
            assert.equal(child.stdout.trim(), marker, child.stderr);
            assert.ok(child.signal === 'SIGKILL' || child.status === 1);
        };
        interrupt('before-publish', 'before publish');
        assert.throws(() => new AssistedArtifactStore(root).read(digest), { code: 'ENOENT' });
        assert.equal(fs.readdirSync(root).length, 1);
        interrupt('after-publish', 'artifact committed');
        const reopened = new AssistedArtifactStore(root);
        assert.deepEqual(reopened.read(digest), content);
        assert.deepEqual(reopened.put(content, digest), { sha256: digest, size: content.length });
        const backup = fixture(t);
        new AssistedArtifactStore(backup).put(reopened.read(digest), digest);
        assert.deepEqual(new AssistedArtifactStore(backup).read(digest), content);
        assert.equal(fs.readdirSync(backup).length, 1);
    });

    test('rejects tampering, over-limit content, unsafe paths, linked objects and changed roots', t => {
        const root = fixture(t);
        const store = new AssistedArtifactStore(root);
        const file = path.join(root, digest + '.blob');
        assert.throws(() => store.read('../outside'), /invalid artifact SHA/i);
        assert.throws(() => store.put(Buffer.alloc(4 * 1024 * 1024 + 1), digest), /byte count/i);
        assert.throws(() => store.put(Buffer.from('wrong'), digest), /mismatch/i);
        assert.equal(fs.readdirSync(root).length, 0);
        store.put(content, digest);
        fs.writeFileSync(file, Buffer.from([1, ...content.subarray(1)]));
        assert.throws(() => store.read(digest), /mismatch/i);
        assert.throws(() => store.put(content, digest), /mismatch/i);
        fs.unlinkSync(file);
        const outside = path.join(fixture(t), 'synthetic');
        fs.writeFileSync(outside, content);
        fs.linkSync(outside, file);
        assert.throws(() => store.read(digest), /unsafe artifact/i);
        fs.unlinkSync(file);
        const nested = path.join(root, 'nested');
        fs.mkdirSync(nested, { mode: 0o700 });
        const nestedStore = new AssistedArtifactStore(nested);
        fs.renameSync(nested, path.join(root, 'old'));
        fs.mkdirSync(nested, { mode: 0o700 });
        assert.throws(() => nestedStore.put(content, digest), /artifact root changed/i);
    });

    test('rejects junctions in artifact paths and ancestors', t => {
        const root = fixture(t);
        const outside = fixture(t);
        const linkedDir = path.join(root, 'linked');
        try {
            fs.symlinkSync(outside, linkedDir, 'junction');
        } catch (error) {
            if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
            t.skip('The runtime cannot create junctions in the disposable fixture.');
            return;
        }
        const nested = path.join(outside, 'nested');
        fs.mkdirSync(nested, { mode: 0o700 });
        assert.throws(() => new AssistedArtifactStore(path.join(linkedDir, 'nested')), /unsafe artifact root/i);
        const file = path.join(root, digest + '.blob');
        fs.symlinkSync(outside, file, 'junction');
        assert.throws(() => new AssistedArtifactStore(root).read(digest), /unsafe artifact/i);
    });
}
