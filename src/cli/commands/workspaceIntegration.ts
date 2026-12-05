import { integrateAssisted, integrateSources } from '../../v2/runtime/manifest-integration';
import { manifestInput } from './workspaceSnapshot';
import { previewLocalEdits } from '../../v2/runtime/local-edit-preview';

export async function previewWorkspaceEdits(options: { packetSha256: string; baseSha256: string; allow: string[] }) {
    console.log(JSON.stringify(previewLocalEdits(await manifestInput(12), {
        packetSha256: options.packetSha256, baseSha256: options.baseSha256, approvedPaths: options.allow,
    })));
}

export async function workspaceIntegrate(options: { baseSha256: string; replacementSha256: string }) {
    console.log(JSON.stringify(integrateSources(await manifestInput(6), options.baseSha256, options.replacementSha256)));
}

export async function workspaceIntegrateAssisted(options: { baseSha256: string; replacementSha256: string; packetSha256: string }) {
    console.log(JSON.stringify(integrateAssisted(await manifestInput(12), options.baseSha256, options.replacementSha256, options.packetSha256)));
}
