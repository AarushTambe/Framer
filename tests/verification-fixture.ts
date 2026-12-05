import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getVerificationFixture(): string {
    const fixture = process.env.FRAMER_TEST_REPO;
    if (!fixture) {
        throw new Error('Use npm run test:verification to run against an isolated fixture.');
    }
    const resolved = fs.realpathSync(fixture);
    const relative = path.relative(fs.realpathSync(os.tmpdir()), resolved);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('FRAMER_TEST_REPO must resolve inside the temporary directory.');
    }
    const requirePlainFile = (file: string) => {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1)) {
            throw new Error('Verification fixture contains a redirected or non-regular state file.');
        }
    };
    requirePlainFile(path.join(resolved, '.gitignore'));
    const stateDir = path.join(resolved, '.framer');
    const state = fs.lstatSync(stateDir, { throwIfNoEntry: false });
    if (state && !state.isDirectory()) {
        throw new Error('Verification fixture requires an ordinary .framer directory.');
    }
    if (state) {
        for (const name of fs.readdirSync(stateDir)) requirePlainFile(path.join(stateDir, name));
    }
    return resolved;
}
