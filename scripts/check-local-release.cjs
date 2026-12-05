// Read-only Windows prerequisite inventory. No project code or package scripts are executed.
const fs = require('node:fs');
const path = require('node:path');

const roots = process.argv.slice(2);
if (roots.length !== 2) {
    console.error('Usage: node scripts/check-local-release.cjs <framer-directory> <chatledger-directory>');
    process.exit(2);
}

const checks = [];
function check(name, passed, detail) {
    checks.push({ name, passed, detail });
}
function file(filename) {
    try { return fs.statSync(filename).isFile(); } catch { return false; }
}
function json(filename) {
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
}
function declarationsMatch(manifest, locked) {
    const declared = manifest === undefined ? {} : manifest;
    const recorded = locked === undefined ? {} : locked;
    if (!declared || !recorded || typeof declared !== 'object' || typeof recorded !== 'object' ||
        Array.isArray(declared) || Array.isArray(recorded)) return false;
    return Object.keys(declared).length === Object.keys(recorded).length &&
        Object.entries(declared).every(([name, spec]) =>
            typeof spec === 'string' && Object.hasOwn(recorded, name) && spec === recorded[name]);
}
check('Windows', process.platform === 'win32', process.platform);
check('Documented Node 22 runtime', process.versions.node.split('.')[0] === '22', process.versions.node);
for (const [index, project] of ['framer', 'chatledger'].entries()) {
    const root = path.resolve(roots[index]);
    try {
        const pkg = json(path.join(root, 'package.json'));
        const lock = json(path.join(root, 'package-lock.json'));
        if (pkg.name !== project || lock.packages?.['']?.name !== project) {
            throw new Error('Wrong checkout');
        }
        const dependencies = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
        const mismatches = dependencies.filter(name => {
            if (!/^(?:@[a-z0-9-]+\/)?[a-z0-9._-]+$/i.test(name) || name === '..' || name === '.') return true;
            const relative = 'node_modules/' + name;
            try {
                const version = json(path.join(root, relative, 'package.json')).version;
                return typeof version !== 'string' || version !== lock.packages[relative]?.version;
            } catch { return true; }
        });
        const lockRoot = lock.packages[''];
        const aligned = declarationsMatch(pkg.dependencies, lockRoot.dependencies) &&
            declarationsMatch(pkg.devDependencies, lockRoot.devDependencies);
        const diagnostics = [];
        if (!aligned) diagnostics.push('Dependency declarations differ from the lockfile root.');
        if (mismatches.length) diagnostics.push('Missing or mismatched packages: ' + mismatches.join(', '));
        check(project + ' direct locked dependencies', diagnostics.length === 0,
            diagnostics.join(' ') || dependencies.length + ' versions matched');
        const entry = project === 'framer' ? 'dist/cli/index.js' : 'services/api/src/dev.ts';
        check(project + ' entry file', file(path.join(root, entry)), entry);
        if (project === 'chatledger') {
            const required = ['docs/FRAMER_INTEGRATION_CONTRACT.md', 'services/api/src/schema-readiness.ts',
                'services/api/migrations/010_review_context_freshness.sql',
                'services/api/migrations/011_conversation_intelligence.sql',
                'services/api/migrations/012_decision_lifecycle.sql',
                'services/api/public/control.html', 'services/api/public/graph.html'];
            const missing = required.filter(name => !file(path.join(root, name)));
            check('ChatLedger Framer integration files', missing.length === 0, missing.length ?
                'Incompatible checkout. Use ChatLedger API v1 with review-context freshness and control and graph pages. Missing: ' + missing.join(', ') :
                'Integration contract, readiness, review-context migration and UI assets are present');
        }
    } catch {
        check(project + ' checkout', false, 'Select the matching checkout with a readable package manifest and lockfile.');
    }
}
const directories = (process.env.PATH ?? '').split(path.delimiter)
    .map(value => value.replace(/^"(.*)"$/, '$1')).filter(value => path.isAbsolute(value));
for (const tool of ['initdb', 'pg_ctl', 'postgres']) {
    const name = process.platform === 'win32' ? tool + '.exe' : tool;
    check(tool, directories.some(dir => file(path.join(dir, name))), 'Executable file on PATH');
}
console.log(JSON.stringify({ scope: 'Local prerequisite files and versions', checks }, null, 2));
process.exitCode = checks.every(result => result.passed) ? 0 : 1;
