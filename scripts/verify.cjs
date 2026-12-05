const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    console.error('Usage: npm run --silent test:verification -- [--json]');
    process.exit(2);
}
const json = args.length === 1;
const log = json ? console.error : console.log;
const checks = [];
const root = path.resolve(__dirname, '..');
const modules = path.join(root, 'node_modules');
const compiler = path.join(modules, 'typescript/bin/tsc');
let tempRoot;
let fixture;
let env;

function run(label, args, cwd) {
    log(`\n${label}`);
    const result = spawnSync(process.execPath, args, {
        cwd, env, stdio: json ? ['ignore', 2, 2] : 'inherit',
    });
    checks.push({
        name: label,
        status: result.status === 0 ? 'PASSED' : 'FAILED',
        exitCode: result.status,
        ...(result.signal ? { signal: result.signal } : {}),
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(`${label} failed (${result.signal ?? result.status}).`);
    }
}

try {
    tempRoot = fs.realpathSync(os.tmpdir());
    fixture = fs.mkdtempSync(path.join(tempRoot, 'framer-verification-'));
    const build = path.join(fixture, 'dist');
    const phaseBuild = path.join(build, 'phase-tests');
    const fixtureTests = path.join(fixture, 'tests');
    env = {
        ...process.env,
        NODE_PATH: modules,
        FRAMER_TEST_REPO: fixture,
        FRAMER_TEST_BUILD: build,
    };
    fs.cpSync(path.join(root, 'src'), path.join(fixture, 'src'), { recursive: true });
    for (const name of ['package.json', 'tsconfig.json', '.gitignore']) {
        fs.copyFileSync(path.join(root, name), path.join(fixture, name));
    }
    fs.mkdirSync(fixtureTests);
    for (const entry of fs.readdirSync(path.join(root, 'tests'), { withFileTypes: true })) {
        if (entry.isFile()) {
            fs.copyFileSync(path.join(root, 'tests', entry.name), path.join(fixtureTests, entry.name));
        }
    }

    run('Framer TypeScript build', [compiler, '--outDir', build], root);
    run('Phase test compilation', [
        compiler, '--target', 'ES2022', '--module', 'commonjs', '--esModuleInterop', '--strict',
        '--skipLibCheck', '--rootDir', '.', '--outDir', phaseBuild, '--noEmitOnError',
        'tests/v2_phase4.ts', 'tests/v2_phase5.ts', 'tests/verification-fixture.ts',
    ], root);
    run('Snapshot, handoff, graph and fixture checks', [
        '--test', path.join(fixtureTests, 'chatledger-snapshot.cjs'),
        path.join(fixtureTests, 'repository-graph.cjs'),
        path.join(fixtureTests, 'graph-context.cjs'),
        path.join(fixtureTests, 'fixture-scheduler.cjs'),
        path.join(fixtureTests, 'fixture-journal.cjs'),
        path.join(fixtureTests, 'inference-quota.cjs'),
        path.join(fixtureTests, 'packet-seal.cjs'),
        path.join(fixtureTests, 'assisted-receipt.cjs'),
        path.join(fixtureTests, 'assisted-control-import.cjs'),
        path.join(fixtureTests, 'assisted-persistence.cjs'),
        path.join(fixtureTests, 'assisted-artifacts.cjs'),
        path.join(fixtureTests, 'plan-dispatch.cjs'),
        path.join(fixtureTests, 'source-manifest.cjs'),
        path.join(fixtureTests, 'manifest-integration.cjs'),
        path.join(fixtureTests, 'local-edit-preview.cjs'),
        path.join(fixtureTests, 'proposal-dag.cjs'),
        path.join(fixtureTests, 'native-development.cjs'),
        path.join(fixtureTests, 'podman-execution.cjs'),
        path.join(fixtureTests, 'native-podman.cjs'),
        path.join(fixtureTests, 'plan-approval.cjs'),
        path.join(fixtureTests, 'execution-authorization.cjs'),
        path.join(fixtureTests, 'run-lease.cjs'),
        path.join(fixtureTests, 'run-budget.cjs'),
        path.join(fixtureTests, 'run-events.cjs'),
        path.join(fixtureTests, 'fixture-worker.cjs'),
        path.join(fixtureTests, 'supervised-fixture.cjs'),
        path.join(fixtureTests, 'fixture-broker.cjs'),
        path.join(fixtureTests, 'verification-fixture.cjs'),
    ], fixture);
    run('V2 Phase 5 checks', [path.join(phaseBuild, 'tests/v2_phase5.js')], fixture);
    run('V2 Phase 4 checks', [path.join(phaseBuild, 'tests/v2_phase4.js')], fixture);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}

if (fixture) {
    try {
        if (path.dirname(fs.realpathSync(fixture)) !== tempRoot) {
            throw new Error('Verification fixture no longer resolves inside the temporary directory.');
        }
        fs.rmSync(fixture, { recursive: true });
    } catch (error) {
        console.error(`Verification fixture cleanup failed: ${error.message}`);
        process.exitCode = 1;
    }
}
if (!process.exitCode) log('\nFramer verification passed.');
if (json) {
    console.log(JSON.stringify({ status: process.exitCode ? 'FAILED' : 'PASSED', checks }));
}
