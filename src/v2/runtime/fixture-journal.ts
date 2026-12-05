import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fixtureResult, orderedTasks } from './fixture-scheduler';

const FILENAME = 'fixture-v1.sqlite';
const MAX_BYTES = 1024 * 1024;
const planSchema = 'CREATE TABLE plan (digest TEXT PRIMARY KEY)';
const stepSchema = 'CREATE TABLE steps (position INTEGER PRIMARY KEY, result TEXT NOT NULL)';

function fixtureDirectory(workspace: string) {
    const directory = path.resolve(workspace);
    const parent = fs.realpathSync(path.dirname(directory));
    if (path.relative(fs.realpathSync(os.tmpdir()), parent) !== '' ||
        !/^framer-fixture-run-[a-zA-Z0-9_-]{1,80}$/.test(path.basename(directory))) {
        throw new Error('Choose a framer-fixture-run-* directory directly under the system temp directory.');
    }
    return path.join(parent, path.basename(directory));
}

function initialize(directory: string, digest: string) {
    if (fs.existsSync(directory)) throw new Error('Fixture workspace already exists. Resume using its cursor.');
    // Publish only a complete journal. Concurrent initializers cannot replace a nonempty directory.
    const staging = fs.mkdtempSync(path.join(path.dirname(directory), 'framer-journal-init-'));
    try {
        const db = new Database(path.join(staging, FILENAME));
        try {
            db.transaction(() => {
                db.exec(planSchema + ';' + stepSchema);
                db.prepare('INSERT INTO plan VALUES (?)').run(digest);
            })();
        } finally { db.close(); }
        fs.renameSync(staging, directory);
    } finally {
        // Only the private staging database and its own SQLite journal can exist here.
        if (fs.existsSync(staging)) {
            for (const filename of [FILENAME, FILENAME + '-journal']) {
                const entry = path.join(staging, filename);
                if (fs.existsSync(entry)) fs.unlinkSync(entry);
            }
            fs.rmdirSync(staging);
        }
    }
}

export function advanceFixtureJournal(plan: unknown, workspace: string, after: number | 'inspect' | undefined, limit: number) {
    const ordered = orderedTasks(plan);
    const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    const directory = fixtureDirectory(workspace);
    if (after === undefined) initialize(directory, digest);
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid fixture workspace.');
    for (const name of fs.readdirSync(directory)) {
        const entry = fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
        if (!entry && name === FILENAME + '-journal') continue;
        if (!entry || ![FILENAME, FILENAME + '-journal'].includes(name) || !entry.isFile() ||
            entry.nlink !== 1 || entry.size > MAX_BYTES + 65536) {
            throw new Error('Fixture workspace contains an unexpected entry.');
        }
    }
    const inspect = after === 'inspect';
    const db = new Database(path.join(directory, FILENAME), { fileMustExist: true, readonly: inspect, timeout: 2000 });
    try {
        db.pragma('trusted_schema = OFF');
        if (!inspect) db.pragma('max_page_count = 256');
        const advance = db.transaction(() => {
            const objects = db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name LIMIT 4').all() as
                {type: string; name: string; sql: string | null}[];
            if (objects.length !== 3 || objects[0].type !== 'table' || objects[0].name !== 'plan' || objects[0].sql !== planSchema ||
                objects[1].type !== 'index' || objects[1].name !== 'sqlite_autoindex_plan_1' || objects[1].sql !== null ||
                objects[2].type !== 'table' || objects[2].name !== 'steps' || objects[2].sql !== stepSchema) {
                throw new Error('Unexpected fixture journal schema.');
            }
            const identity = db.prepare('SELECT digest FROM plan LIMIT 2').all() as { digest: string }[];
            if (identity.length !== 1 || identity[0].digest !== digest) throw new Error('Fixture plan identity mismatch.');
            const stored = db.prepare('SELECT position, result FROM steps ORDER BY position LIMIT 65').all() as
                { position: number; result: string }[];
            if (stored.length > ordered.length) throw new Error('Invalid fixture journal length.');
            const passed = new Set<string>();
            const results = stored.map((row, index) => {
                const expected = fixtureResult(ordered[index], passed);
                if (row.position !== index || row.result !== JSON.stringify(expected)) {
                    throw new Error('Fixture journal integrity check failed.');
                }
                return expected;
            });
            if (typeof after === 'number' && after !== results.length) throw new Error('Stale fixture cursor. Inspect before resuming.');
            const end = after === 'inspect' ? results.length : Math.min(results.length + limit, ordered.length);
            const insert = db.prepare('INSERT INTO steps(position, result) VALUES (?, ?)');
            while (results.length < end) {
                const result = fixtureResult(ordered[results.length], passed);
                insert.run(results.length, JSON.stringify(result));
                results.push(result);
            }
            const status = results.length < ordered.length ? 'paused' : passed.size === ordered.length ? 'passed' : 'failed';
            return { schemaVersion: 1, adapter: 'deterministic-fixture', planSha256: digest,
                cursor: results.length, totalTasks: ordered.length, status, results };
        });
        return inspect ? advance.deferred() : advance.immediate();
    } finally {
        db.close();
    }
}
