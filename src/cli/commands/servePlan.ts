import { once } from 'node:events';
import { planControlServer } from '../../v2/runtime/plan-control';
import { PlanSession } from '../../v2/runtime/plan-session';
import { captureSources } from '../../v2/runtime/source-manifest';
import { runDataAcceptance } from '../../v2/runtime/data-acceptance';
import { AssistedArtifactStore } from '../../v2/runtime/assisted-artifacts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

function permanentWorkspaceRoot(directory: string) {
    const localSetting=process.env.LOCALAPPDATA??'';
    if (process.platform!=='win32' || !path.isAbsolute(localSetting) || !fs.lstatSync(localSetting,{throwIfNoEntry:false})?.isDirectory()) {
        throw new Error('Permanent Framer state requires a private LocalAppData directory.');
    }
    const local=fs.realpathSync.native(localSetting);
    if (local.toLowerCase()!==path.resolve(localSetting).toLowerCase()) {
        throw new Error('Permanent Framer state requires a private LocalAppData directory without redirection.');
    }
    const root=path.resolve(directory);
    const framer=path.join(local,'Framer');
    const installation=path.join(framer,'assisted-v1');
    const profiles=path.join(installation,'projects');
    if (!path.isAbsolute(directory) || path.dirname(root)!==profiles ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path.basename(root))) {
        throw new Error('Select an existing private permanent Framer profile under LocalAppData.');
    }
    for (const dir of [local,framer,installation,profiles,root]) {
        if (!fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory() || fs.realpathSync.native(dir)!==dir) {
            throw new Error('Permanent Framer state requires canonical directories without junctions.');
        }
    }
    return root;
}

export async function servePlan(repoRoot: string, paths: string[], options: {
    evidenceTask?: string; observationRepository?: string; previewState?: string; workspaceState?: string; operatorVerification?: boolean;
    chatledgerProject?: string; chatledgerNavigationOrigin?: string; fixtureNavigationOrigin?: string; allowEdit?: string[]; acceptanceJson?: string;
}) {
    const key = process.env.FRAMER_PLAN_APPROVAL_KEY ?? '';
    const token = process.env.FRAMER_PLAN_CONTROL_TOKEN ?? '';
    const permanent = options.workspaceState!==undefined;
    const initialRequirement=permanent?process.env.FRAMER_WORKSPACE_REQUIREMENT:undefined;
    delete process.env.FRAMER_WORKSPACE_REQUIREMENT;
    if (permanent && (options.previewState!==undefined || !options.operatorVerification)) {
        throw new Error('A permanent workspace requires operator verification and its own state directory.');
    }
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Set a private 32-byte hex FRAMER_PLAN_APPROVAL_KEY.');
    if (key === token) throw new Error('Generate independent approval and plan control credentials.');
    captureSources(repoRoot, paths);
    const approvedPaths = options.allowEdit ?? [];
    if (approvedPaths.some(p => !paths.includes(p))) throw new Error('Every editable file must be in the selected source.');
    if (options.acceptanceJson && (!paths.includes(options.acceptanceJson) || approvedPaths.includes(options.acceptanceJson))) {
        throw new Error('Select a protected acceptance specification.');
    }
    const baseline = options.acceptanceJson ? runDataAcceptance(repoRoot, options.acceptanceJson, approvedPaths) : undefined;
    if (options.operatorVerification && options.acceptanceJson) throw new Error('Choose one verification mode.');
    const publication = options.chatledgerProject && options.evidenceTask && options.observationRepository && (baseline || options.operatorVerification) ?
        { project: options.chatledgerProject, task: options.evidenceTask, repository: options.observationRepository } : undefined;
    if ((options.evidenceTask || options.observationRepository || options.operatorVerification) && !publication) throw new Error('Publication requires project, task, repository and an explicit verification mode.');
    let persistence;
    if (options.previewState || permanent) {
        if ((!options.acceptanceJson&&!options.operatorVerification) || !approvedPaths.length) throw new Error('Persistent state requires a verification mode and explicit editable files.');
        const root=permanent?permanentWorkspaceRoot(options.workspaceState!):path.resolve(options.previewState!);
        const authorizationKey=process.env.FRAMER_ASSISTED_PREVIEW_KEY ?? '';
        if (!/^[a-f0-9]{64}$/.test(authorizationKey)||authorizationKey===key||authorizationKey===token ||
            (!permanent && (path.dirname(root)!==fs.realpathSync.native(os.tmpdir()) || !/^framer-assisted-preview-[A-Za-z0-9-]+$/.test(path.basename(root)) ||
            fs.realpathSync.native(root)!==root))) throw new Error('Select a private state root and a separate state signing key.');
        const artifacts = new AssistedArtifactStore(root);
        const filename=path.join(root,'assisted.sqlite');
        for (const f of [filename,filename+'-wal',filename+'-shm',filename+'-journal']) if (fs.existsSync(f)) {
            const stat=fs.lstatSync(f);
            if (!stat.isFile()||stat.nlink!==1) throw new Error('Invalid assisted database file.');
        }
        const ownerId=createHash('sha256').update(JSON.stringify({
            repoRoot:fs.realpathSync.native(repoRoot),paths:[...paths].sort(),approved:[...approvedPaths].sort(),
            acceptance:options.acceptanceJson??null,project:options.chatledgerProject??null,publication:publication??null,
            ...(options.operatorVerification?{operatorVerification:true}:{}),
            ...(permanent?{permanentWorkspace:true}:{}),
            ledgerOrigin:options.chatledgerProject?(process.env.CHATLEDGER_ORIGIN??'http://127.0.0.1:3002'):null,
        })).digest('hex');
        persistence={database:new Database(filename),artifacts,ownerId,authorizationKey};
    }
    const session = new PlanSession(repoRoot, paths, key, options.chatledgerProject,persistence);
    const server = planControlServer(session, token, {
        chatLedgerOrigin: options.chatledgerNavigationOrigin,
        fixtureControlOrigin: options.fixtureNavigationOrigin,
        approvedPaths, protectedPaths: paths.filter(p => !approvedPaths.includes(p)),
        acceptanceJson: options.acceptanceJson,
        publication,
        operatorVerification: options.operatorVerification,
        initialRequirement,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Plan control did not bind IPv4 loopback.');
    let closing=false;
    const close = () => {
        if (closing) return;
        closing=true;
        server.close();
        server.closeAllConnections();
    };
    const onMessage=(message:unknown)=>{if (message==='stop-assisted-workspace') close();};
    const timer = permanent?undefined:setTimeout(close, 10 * 60 * 1000);
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    if (permanent && process.connected) {
        process.once('disconnect',close);
        process.on('message',onMessage);
    }
    try {
        console.log(JSON.stringify({ mode: 'plan-review', persistence: permanent?'permanent-workspace':session.durable?'disposable-preview':'session',
            url: `http://127.0.0.1:${address.port}/` }));
        await once(server, 'close');
    } finally {
        session.close();
        clearTimeout(timer);
        process.removeListener('SIGINT', close);
        process.removeListener('SIGTERM', close);
        process.removeListener('disconnect',close);
        process.removeListener('message',onMessage);
    }
}
