import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { orderedTasks } from '../../v2/runtime/fixture-scheduler';
import { FixtureWorker } from '../../v2/runtime/fixture-worker';
import { runSupervisedFixture } from '../../v2/runtime/supervised-fixture';
import { fixtureControlServer } from '../../v2/runtime/fixture-control';
import { readPlan } from './runFixture';
import { publishFixtureEvidence } from '../../core/state/chatledger-live';

const filename = 'worker-v1.sqlite';
const maxBytes = 1024 * 1024;
const allowedFiles = new Set([filename, filename + '-journal']);

function databasePath(workspace: string) {
    const root = fs.realpathSync(os.tmpdir());
    const requested = path.resolve(workspace);
    const base = path.basename(requested);
    if (path.relative(root, fs.realpathSync(path.dirname(requested))) !== '' ||
        !/^framer-fixture-worker-[a-zA-Z0-9_-]{1,80}$/.test(base)) throw new Error('Invalid fixture worker workspace.');
    const directory = path.join(root, base);
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) {
        throw new Error('Invalid fixture worker workspace.');
    }
    for (const name of fs.readdirSync(directory)) {
        const stat = fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
        if (!stat && name === filename + '-journal') continue;
        if (!allowedFiles.has(name) || !stat?.isFile() || stat.nlink !== 1 || stat.size > maxBytes + 65536) {
            throw new Error('Unexpected fixture worker file.');
        }
    }
    return path.join(directory, filename);
}

function schema(db: Database.Database) {
    return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name LIMIT 20').all();
}

export async function createFixtureWorker() {
    const plan = await readPlan();
    orderedTasks(plan);
    const root = fs.realpathSync(os.tmpdir());
    const workspace = fs.mkdtempSync(path.join(root, 'framer-fixture-worker-'));
    const db = new Database(path.join(workspace, filename));
    try {
        new FixtureWorker(db, plan, true);
        console.log(JSON.stringify({ mode: 'fixture', workspace }));
    } finally { db.close(); }
}

async function withFixtureWorker(workspace: string, use: (worker: FixtureWorker) => void | Promise<void>) {
    const plan = await readPlan();
    const expected = new Database(':memory:');
    let expectedSchema;
    try {
        new FixtureWorker(expected, plan, true);
        expectedSchema = JSON.stringify(schema(expected));
    } finally { expected.close(); }
    // The database contains only synthetic plan hashes, result hashes and event metadata.
    const db = new Database(databasePath(workspace), { fileMustExist: true, timeout: 1000 });
    try {
        db.pragma('trusted_schema = OFF');
        if (JSON.stringify(schema(db)) !== expectedSchema) throw new Error('Unexpected fixture worker schema.');
        db.pragma('max_page_count = 256');
        await use(new FixtureWorker(db, plan));
    } finally { db.close(); }
}

export async function useFixtureWorker(workspace: string, action: 'run' | 'inspect' | 'cancel', requestId?: string) {
    await withFixtureWorker(workspace, async worker => {
        const report = (state: unknown) => console.log(JSON.stringify(state));
        if (action === 'run') await worker.run(state => {
            report(state);
            if (state.status === 'failed') process.exitCode = 1;
        }, 200);
        else report(action === 'inspect' ? worker.status() : worker.cancel(requestId!));
    });
}

export async function publishWorkerEvidence(workspace: string, options: {
    projectId: string; taskId: string; runId: string; checkpointRevision: string;
}) {
    await withFixtureWorker(workspace, async worker => {
        const state = worker.status();
        if (state.status !== 'completed' && state.status !== 'failed' && state.status !== 'cancelled') {
            throw new Error('Only a terminal fixture can publish evidence.');
        }
        const artifactSha256 = createHash('sha256').update(JSON.stringify(state)).digest('hex');
        const receipt = await publishFixtureEvidence(options.projectId, options.taskId, {
            runId: options.runId, outcome: state.status, checkpointRevision: options.checkpointRevision, artifactSha256,
        });
        console.log(JSON.stringify(receipt));
    });
}

export async function superviseFixture(options: { timeout: string }) {
    const plan = await readPlan();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    try {
        const evidence = await runSupervisedFixture(plan, { timeoutMs: Number(options.timeout), signal: controller.signal });
        console.log(JSON.stringify(evidence));
        if (evidence.outcome !== 'completed' || evidence.result?.status !== 'passed') process.exitCode = 1;
    } finally { process.removeListener('SIGINT', cancel); }
}

export async function serveFixtureControl(workspace: string) {
    await withFixtureWorker(workspace, async worker => {
        const server = fixtureControlServer(worker, process.env.FRAMER_FIXTURE_CONTROL_TOKEN ?? '');
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Fixture control did not bind IPv4 loopback.');
        const close = () => {
            server.close();
            server.closeAllConnections();
        };
        const timer = setTimeout(close, 10 * 60 * 1000);
        process.once('SIGINT', close);
        process.once('SIGTERM', close);
        try {
            console.log(JSON.stringify({ mode: 'fixture', url: `http://127.0.0.1:${address.port}/` }));
            await once(server, 'close');
        } finally {
            clearTimeout(timer);
            process.removeListener('SIGINT', close);
            process.removeListener('SIGTERM', close);
        }
    });
}
