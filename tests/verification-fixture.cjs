const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { getVerificationFixture } = require(path.join(
    process.env.FRAMER_TEST_BUILD, 'phase-tests/tests/verification-fixture.js'
));

test('phase tests refuse the temp root and redirected fixture state', (t) => {
    const original = process.env.FRAMER_TEST_REPO;
    const tempRoot = fs.realpathSync(os.tmpdir());
    const fixture = fs.mkdtempSync(path.join(tempRoot, 'framer-guard-test-'));
    t.after(() => {
        if (original === undefined) delete process.env.FRAMER_TEST_REPO;
        else process.env.FRAMER_TEST_REPO = original;
        if (path.dirname(fs.realpathSync(fixture)) === tempRoot) {
            fs.rmSync(fixture, { recursive: true });
        }
    });
    process.env.FRAMER_TEST_REPO = tempRoot;
    assert.throws(getVerificationFixture, /inside the temporary directory/);

    process.env.FRAMER_TEST_REPO = fixture;
    assert.equal(getVerificationFixture(), fixture);
    const ignoreFile = path.join(fixture, '.gitignore');
    fs.mkdirSync(ignoreFile);
    assert.throws(getVerificationFixture, /redirected or non-regular/);
    fs.rmdirSync(ignoreFile);

    const state = path.join(fixture, '.framer');
    fs.mkdirSync(state);
    const databasePath = path.join(state, 'index.db');
    fs.writeFileSync(databasePath, 'test data');
    assert.equal(getVerificationFixture(), fixture);
    // The Windows managed sandbox may disallow creating hard links even inside the fixture.
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (file, ...options) => {
        const stat = lstat(file, ...options);
        return file === databasePath ? Object.assign(stat, { nlink: 2 }) : stat;
    });
    assert.throws(getVerificationFixture, /redirected or non-regular/);
});
