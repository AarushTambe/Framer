import { spawn } from 'node:child_process';
import path from 'node:path';
import { runFixturePlan } from './fixture-scheduler';

export const fixtureInputLimit = 64 * 1024;
export const fixtureDelayLimitMs = 5000;
const outputLimit = 64 * 1024;
const entry = path.join(__dirname, 'supervised-fixture-entry.js');

type Outcome = 'completed' | 'cancelled' | 'timed-out' | 'output-limit' |
    'spawn-error' | 'process-error' | 'invalid-result';

interface Options {
    timeoutMs: number;
    signal?: AbortSignal;
    fixtureDelayMs?: number;
}

interface Evidence {
    mode: 'deterministic-fixture';
    outcome: Outcome;
    started: boolean;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    elapsedMs: number;
    stdoutBytes: number;
    stderrBytes: number;
    result?: ReturnType<typeof runFixturePlan>;
}

function environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    // An absolute executable and fixed entry need neither PATH nor Node runtime injection variables.
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    return env;
}

/** Runs only the built-in fixture. Process supervision supplies no OS security isolation. */
export async function runSupervisedFixture(plan: unknown, options: Options): Promise<Evidence> {
    const { timeoutMs, signal, fixtureDelayMs = 0 } = options;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
        !Number.isInteger(fixtureDelayMs) || fixtureDelayMs < 0 || fixtureDelayMs > fixtureDelayLimitMs) {
        throw new Error('Invalid supervised fixture limits.');
    }
    const startedAt = performance.now();
    const evidence: Evidence = {
        mode: 'deterministic-fixture', outcome: 'cancelled', started: false,
        exitCode: null, signal: null, elapsedMs: 0, stdoutBytes: 0, stderrBytes: 0,
    };
    if (signal?.aborted) return evidence;
    const input = JSON.stringify({ plan, fixtureDelayMs });
    if (Buffer.byteLength(input) > fixtureInputLimit) throw new Error('Supervised fixture input exceeds 64 KiB.');
    const expected = runFixturePlan(JSON.parse(input).plan);
    return new Promise(resolve => {
        const child = spawn(process.execPath, [entry], {
            cwd: __dirname, env: environment(), shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
        let stopped: Outcome | undefined;
        const chunks: Buffer[] = [];
        function stop(outcome: Outcome) {
            if (stopped) return;
            stopped = outcome;
            if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        const cancel = () => stop('cancelled');
        const timeout = setTimeout(() => stop('timed-out'), timeoutMs);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
        child.on('spawn', () => { evidence.started = true; });
        child.on('error', () => stop('spawn-error'));
        // An early exit may close stdin before the write drains. The close event supplies final evidence.
        child.stdin.on('error', () => {});
        child.stdout.on('data', (chunk: Buffer) => {
            evidence.stdoutBytes += chunk.length;
            if (evidence.stdoutBytes + evidence.stderrBytes > outputLimit) stop('output-limit');
            else if (!stopped) chunks.push(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            evidence.stderrBytes += chunk.length;
            if (evidence.stdoutBytes + evidence.stderrBytes > outputLimit) stop('output-limit');
        });
        child.once('close', (code, exitSignal) => {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', cancel);
            evidence.exitCode = code;
            evidence.signal = exitSignal;
            evidence.elapsedMs = Math.round(performance.now() - startedAt);
            evidence.outcome = stopped ?? (code === 0 ? 'invalid-result' : 'process-error');
            if (!stopped && code === 0 && evidence.stderrBytes === 0 &&
                Buffer.concat(chunks).toString('utf8') === JSON.stringify(expected)) {
                evidence.outcome = 'completed';
                evidence.result = expected;
            }
            resolve(evidence);
        });
        child.stdin.end(input);
    });
}
