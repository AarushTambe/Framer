import { canonicalJson, freezePacket, verifyPacket } from './packet-seal';
import { inspectSources, validateSourceCreations, type captureSources } from './source-manifest';
import { reviewPlan } from './plan-approval';
import { suggestWorkflow } from './workflow-advice';

type SourceManifest = ReturnType<typeof captureSources>;
type Packet = ReturnType<typeof freezePacket>;

export interface NativeDevelopmentRequest {
    model: string;
    editablePaths: string[];
    protectedTests: string[];
    expectedAbsentPaths?: string[];
}

/** Prepare a review bundle only. No permit, model call, source edit or test execution. */
export function prepareNativeDevelopment(base: SourceManifest, packet: Packet, request: NativeDevelopmentRequest) {
    const source = inspectSources(base, base.sha256).verified;
    verifyPacket(packet, source.sha256, packet.sha256);
    const {model, editablePaths, protectedTests, expectedAbsentPaths} = request;
    const creationPaths=expectedAbsentPaths===undefined ? [] : validateSourceCreations(source,expectedAbsentPaths);
    const names = new Set(source.files.map(file => file.path));
    const validSubset = (paths: string[]) => Array.isArray(paths) && paths.length > 0 &&
        paths.length <= 64 && new Set(paths).size === paths.length && paths.every(file => names.has(file));
    if (typeof model !== 'string' || !/^[a-z\d_./:-]{1,150}$/i.test(model) || /(?:cloud|remote)/i.test(model) ||
        (!validSubset(editablePaths) && !(creationPaths.length && Array.isArray(editablePaths) && editablePaths.length===0)) ||
        !validSubset(protectedTests) || protectedTests.some(file => editablePaths.includes(file))) {
        throw new Error('Select a local model, distinct editable files and disjoint protected tests within the captured source.');
    }
    const authority = packet.implementationPacket.authoritativeTask;
    const rawTask = authority.rawTask;
    const criteria = (authority.authoritativeAcceptanceCriteria as {items: string[]}).items;
    if (typeof rawTask !== 'string' || !rawTask.trim() || rawTask.includes('\0') || rawTask.length > 2048 ||
        Buffer.byteLength(JSON.stringify(authority)) > 2500 || !criteria.length || criteria.length > 12 ||
        criteria.some(value => !value.trim() || value.includes('\0') || value.length > 512)) {
        throw new Error('Supply a bounded requirement and explicit acceptance criteria within the coding loop envelope.');
    }
    const workflow = suggestWorkflow(rawTask, 'implement', criteria.length, [...editablePaths,...creationPaths], criteria);
    if (!workflow.canDispatch) throw new Error('The requested workflow is advisory, not an implementation request.');
    const scope = {
        status: 'execution-gated' as const, model, capacity: 'expanded' as const,
        sources: source.files.map(({path,sha256,bytes}) => ({path,sha256,bytes})),
        requestedEditablePaths: [...editablePaths].sort(), protectedTests: [...protectedTests].sort(),
        ...(creationPaths.length ? {expectedAbsentPaths:creationPaths} : {}),
    };
    const sealed = freezePacket({implementationPacket: {
        ...packet.implementationPacket,
        repositoryFacts: {...packet.implementationPacket.repositoryFacts, nativeDevelopmentRequest: scope},
    }}, source.sha256);
    const proposal = {schemaVersion: 1, tasks: [
        {id:'implement',summary:'Implement the reviewed requirement only after qualified native admission.',dependsOn:[],acceptanceCriteria:[]},
        {id:'verify',summary:'Independently verify the exact candidate using separately qualified protected tests.',
            dependsOn:['implement'],acceptanceCriteria:criteria.map((_,index)=>index)},
    ]};
    const bundle = {schemaVersion:1,packet:sealed,proposal};
    const review = reviewPlan(bundle,{expectedRevision:source.sha256,expectedSha256:sealed.sha256});
    // Canonical bytes are the existing review-bundle format, not a new execution permit.
    return {bundle, bytes: canonicalJson(bundle), review, scope};
}
