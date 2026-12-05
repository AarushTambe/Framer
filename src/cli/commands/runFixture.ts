import { runFixturePlan } from '../../v2/runtime/fixture-scheduler';
import { advanceFixtureJournal } from '../../v2/runtime/fixture-journal';

export async function readPlan() {
    if (process.stdin.isTTY) throw new Error('Pipe a version 1 JSON fixture plan to standard input.');
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > 64 * 1024) throw new Error('Fixture plan exceeds 64 KiB.');
        chunks.push(buffer);
    }
    let plan: unknown;
    try {
        plan = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new Error('Fixture plan must be valid JSON.');
    }
    return plan;
}

export async function runFixture() {
    const report = runFixturePlan(await readPlan());
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'failed') process.exitCode = 1;
}

export async function journalFixture(workspace: string, options: { after?: string; inspect?: boolean; stopAfter: string }) {
    const number = (value: string) => {
        if (!/^(0|[1-9][0-9]?)$/.test(value) || Number(value) > 64) {
            throw new Error('Fixture cursor and step count must be integers from 0 to 64.');
        }
        return Number(value);
    };
    const after = options.inspect ? 'inspect' : options.after === undefined ? undefined : number(options.after);
    const stopAfter = number(options.stopAfter);
    const report = advanceFixtureJournal(await readPlan(), workspace, after, stopAfter);
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'failed') process.exitCode = 1;
}
