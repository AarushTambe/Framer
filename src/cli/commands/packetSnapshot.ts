import { canonicalJson, freezePacket, verifyPacket } from '../../v2/runtime/packet-seal';
import { assistedReceipt } from '../../v2/runtime/assisted-receipt';
import { validatePlanProposal } from '../../v2/runtime/proposal-dag';

async function readJson() {
    if (process.stdin.isTTY) throw new Error('Pipe packet JSON to standard input.');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const data of process.stdin) {
        const chunk = Buffer.from(data);
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw new Error('Packet JSON exceeds 8 MiB.');
        chunks.push(chunk);
    }
    try {
        return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks))) as unknown;
    } catch {
        throw new Error('Packet input must be valid UTF-8 JSON.');
    }
}

export async function packetFreeze(options: { sourceRevision: string }) {
    console.log(canonicalJson(freezePacket(await readJson(), options.sourceRevision)));
}

export async function packetVerify(options: { expectedRevision: string; expectedSha256?: string }) {
    const report = verifyPacket(await readJson(), options.expectedRevision, options.expectedSha256);
    console.log(JSON.stringify(report));
}

export async function importAssisted(options: { expectedRevision: string; expectedSha256: string }) {
    console.log(JSON.stringify(assistedReceipt(await readJson(), options.expectedRevision, options.expectedSha256)));
}

export async function packetValidatePlan(options: { expectedRevision: string; expectedSha256: string }) {
    console.log(JSON.stringify(validatePlanProposal(await readJson(), options.expectedRevision, options.expectedSha256)));
}
