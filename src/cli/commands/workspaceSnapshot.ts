import { captureSources, restoreSources, verifySources } from '../../v2/runtime/source-manifest';

export async function manifestInput(limitMiB = 3) {
    if (process.stdin.isTTY) throw new Error('Pipe workspace manifest JSON to standard input.');
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of process.stdin) {
        const bytes = Buffer.from(chunk);
        length += bytes.length;
        if (length > limitMiB * 1024 * 1024) throw new Error('Workspace manifest input exceeds ' + limitMiB + ' MiB.');
        chunks.push(bytes);
    }
    try {
        return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks))) as unknown;
    } catch {
        throw new Error('Workspace manifest must be valid UTF-8 JSON.');
    }
}

export function workspaceCapture(root: string, paths: string[]) {
    console.log(JSON.stringify(captureSources(root, paths)));
}

export async function workspaceVerify(options: { expectedSha256?: string }) {
    console.log(JSON.stringify(verifySources(await manifestInput(), options.expectedSha256)));
}

export async function workspaceRestore(options: { expectedSha256: string }) {
    console.log(JSON.stringify(restoreSources(await manifestInput(), options.expectedSha256)));
}
