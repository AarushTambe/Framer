import { setTimeout } from 'node:timers/promises';
import { runFixturePlan } from './fixture-scheduler';
import { fixtureDelayLimitMs, fixtureInputLimit } from './supervised-fixture';

async function main() {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > fixtureInputLimit) throw new Error('Fixture input is too large.');
        chunks.push(buffer);
    }
    const { plan, fixtureDelayMs } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Number.isInteger(fixtureDelayMs) || fixtureDelayMs < 0 || fixtureDelayMs > fixtureDelayLimitMs) {
        throw new Error('Invalid fixture delay.');
    }
    const result = runFixturePlan(plan);
    if (fixtureDelayMs > 0) await setTimeout(fixtureDelayMs);
    process.stdout.write(JSON.stringify(result));
}

void main().catch(() => { process.exitCode = 2; });
