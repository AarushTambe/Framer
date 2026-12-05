const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname, '../dist');
const cli = path.join(build, 'cli/index.js');
const manifest = require(path.join(build, 'v2/runtime/source-manifest.js'));
const temp = fs.realpathSync(os.tmpdir());

function fixture(t) {
    const root = fs.mkdtempSync(path.join(temp, 'framer-public-files-'));
    t.after(() => {
        if (path.dirname(fs.realpathSync(root)) === temp) fs.rmSync(root, {recursive: true});
    });
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const n = 1;\n');
    fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([255, 200, 0, 10]));
    return root;
}

test('capture, inspect and restore named public fixture bytes across separate CLI processes', (t) => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, 'fixture.test.cjs'),
        "const assert = require('node:assert/strict'); const fs = require('node:fs'); require('node:test')('restored bytes', () => assert.deepEqual([...fs.readFileSync('binary.dat')], [255, 200, 0, 10]));\n");
    const run = (args, input) => spawnSync(process.execPath, [cli, 'workspace', ...args], {
        cwd: root, input, encoding: 'utf8', timeout: 30000,
    });
    const captured = run(['capture', 'src/index.ts', 'binary.dat', 'fixture.test.cjs']);
    assert.equal(captured.status, 0, captured.stderr);
    const reversed = run(['capture', 'fixture.test.cjs', 'binary.dat', 'src/index.ts']);
    assert.equal(reversed.stdout, captured.stdout);
    const artifact = JSON.parse(captured.stdout);
    const {sha256, ...body} = artifact;
    assert.equal(sha256, createHash('sha256').update(JSON.stringify(body)).digest('hex'));
    assert.deepEqual(artifact.files.map(file => file.path), ['binary.dat', 'fixture.test.cjs', 'src/index.ts']);
    const checked = run(['verify'], captured.stdout);
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).integrity, 'verified');
    assert.match(run(['restore'], captured.stdout).stderr, /required option/);
    assert.match(run(['restore', '--expected-sha256', '0'.repeat(64)], captured.stdout).stderr, /SHA-256 mismatch/);
    const restored = run(['restore', '--expected-sha256', sha256], captured.stdout);
    assert.equal(restored.status, 0, restored.stderr);
    const {workspace} = JSON.parse(restored.stdout);
    assert.equal(path.dirname(fs.realpathSync(workspace)), temp);
    assert.match(path.basename(workspace), /^framer-restore-/);
    t.after(() => {
        if (path.dirname(fs.realpathSync(workspace)) === temp) fs.rmSync(workspace, {recursive: true});
    });
    for (const {path: file} of artifact.files) assert.deepEqual(fs.readFileSync(path.join(workspace, file)), fs.readFileSync(path.join(root, file)));
    assert.deepEqual(fs.readdirSync(workspace).sort(), ['binary.dat', 'fixture.test.cjs', 'src']);
    const standaloneEnv = {...process.env};
    delete standaloneEnv.NODE_TEST_CONTEXT;
    const ran = spawnSync(process.execPath, ['--test', 'fixture.test.cjs'],
        {cwd: workspace, env: standaloneEnv, encoding: 'utf8', timeout: 30000});
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /# pass 1/);
    fs.writeFileSync(path.join(workspace, 'src', 'index.ts'), 'changed in workspace');
    assert.equal(fs.readFileSync(path.join(root, 'src', 'index.ts'), 'utf8'), 'export const n = 1;\n');
});

test('reject unsafe paths, normalization collisions, altered bytes and redirected files', (t) => {
    const root = fixture(t);
    const artifact = manifest.captureSources(root, ['src/index.ts', 'binary.dat']);
    for (const paths of [['../outside.ts'], ['src\\index.ts'], ['/absolute'], ['.env'], ['src/.git/file'],
        ['src/id_ed25519'], ['src/cOn.txt'], ['COM¹.ts'], ['secret.json'], ['src/cafe\u0301.ts'],
        ['src/index.ts', 'SRC/other.ts'], ['binary.dat', 'BINARY.dat'], ['src', 'src/index.ts']]) {
        assert.throws(() => manifest.captureSources(root, paths), /safe|collision/);
    }
    for (const rewrite of [
        file => ({...file, contentBase64: 'AAAAAA=='}),
        file => ({...file, contentBase64: file.contentBase64.slice(0, -1) + '!'}),
        file => ({...file, sha256: 'f'.repeat(64)}),
    ]) {
        assert.throws(() => manifest.restoreSources({...artifact, files: [rewrite(artifact.files[0]), artifact.files[1]]},
            artifact.sha256), /integrity/);
    }
    fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(256 * 1024 + 1));
    assert.throws(() => manifest.captureSources(root, ['big.bin']), /256 KiB/);
    assert.throws(() => manifest.captureSources(root, ['src']), /ordinary single-link/);
    const redirect = path.join(root, 'redirect');
    try {
        fs.symlinkSync(path.join(root, 'src'), redirect, process.platform === 'win32' ? 'junction' : 'dir');
        assert.throws(() => manifest.captureSources(root, ['redirect/index.ts']), /ordinary directories/);
    } catch (error) {
        if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
        t.diagnostic('Restricted runner denied junction creation. The redirected-directory check uses a mocked stat.');
    }
    const original = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (...args) => {
        if (args[0] === redirect) return {isDirectory: () => false};
        const result = original(...args);
        if (args[0] === path.join(root, 'binary.dat')) return Object.assign(result, {nlink: 2});
        return result;
    });
    assert.throws(() => manifest.captureSources(root, ['binary.dat']), /ordinary single-link/);
    assert.throws(() => manifest.captureSources(root, ['redirect/index.ts']), /ordinary directories/);
});
