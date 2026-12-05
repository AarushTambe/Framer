import { createHash } from 'node:crypto';
import { previewLocalEdits } from './local-edit-preview';
import { prepareNativeDevelopment } from './native-development';
import { canonicalJson, verifyPacket } from './packet-seal';
import { captureSources, createSourceManifest, inspectSources, restoreSources, verifySourceAbsence } from './source-manifest';

type Preparation = ReturnType<typeof prepareNativeDevelopment>;
const maxChanges=8;
const maxFileBytes=16*1024;
const maxChangeBytes=48*1024;
const digest=/^[a-f0-9]{64}$/;

function object(value:unknown, keys:string[]) {
    if(!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
        !keys.every(key=>Object.hasOwn(value,key))) throw new Error('Unsupported versioned staging format.');
    return value as Record<string,unknown>;
}

/** Check human-supplied changes and materialize a fresh snapshot without admitting execution. */
export function prepareNativeStage(root:string, input:unknown, expected:{
    sourceRevision:string;packetSha256:string;proposalSha256:string;
}, edits:unknown) {
    const bundle=input as Preparation['bundle'];
    const {sourceRevision,packetSha256,proposalSha256}=expected;
    if(![sourceRevision,packetSha256,proposalSha256].every(value=>digest.test(value))) {
        throw new Error('Supply the exact reviewed source, packet and proposal SHA-256 digests.');
    }
    verifyPacket(bundle?.packet,sourceRevision,packetSha256);
    const facts=bundle.packet.implementationPacket.repositoryFacts;
    const scope=facts.nativeDevelopmentRequest as Preparation['scope']|undefined;
    if(Object.hasOwn(facts,'nativePodman') || !scope || !Array.isArray(scope.sources)) {
        throw new Error('Staging requires a sealed staging-only development bundle.');
    }
    const paths=scope.sources.map(file=>file.path);
    const base=captureSources(root,paths);
    if(base.sha256!==sourceRevision) throw new Error('Reviewed source or protected tests changed. Prepare again.');
    const prepared=prepareNativeDevelopment(base,bundle.packet,{model:scope.model,editablePaths:scope.requestedEditablePaths,
        protectedTests:scope.protectedTests,expectedAbsentPaths:scope.expectedAbsentPaths});
    if(canonicalJson(prepared.bundle)!==canonicalJson(bundle) || prepared.review.proposalSha256!==proposalSha256) {
        throw new Error('The staging bundle differs from the reviewed scope.');
    }
    const absent=prepared.scope.expectedAbsentPaths ?? [];
    function assertOriginal() {
        if(captureSources(root,paths).sha256!==sourceRevision) throw new Error('Reviewed source or protected tests changed. Prepare again.');
        if(absent.length) verifySourceAbsence(root,base,absent);
    }
    assertOriginal();
    const changeSet=object(edits,['schemaVersion','changes']);
    if(changeSet.schemaVersion!==2 || !Array.isArray(changeSet.changes) ||
        changeSet.changes.length<1 || changeSet.changes.length>maxChanges) {
        throw new Error('Staging requires one to eight schema version 2 changes.');
    }
    const approvedEdits=new Set(prepared.scope.requestedEditablePaths);
    const approvedCreates=new Set(absent);
    const pending=new Set<string>();
    let size=0;
    const changes=changeSet.changes.map(input=>{
        const {path,expectedBaseSha256,content}=object(input,['path','expectedBaseSha256','content']);
        if(typeof path!=='string' || pending.has(path) ||
            (expectedBaseSha256===null ? !approvedCreates.has(path) : !approvedEdits.has(path))) {
            throw new Error('Change targets an unapproved, protected or duplicate path.');
        }
        if(typeof content!=='string' || content.includes('\0') || Buffer.byteLength(content)>maxFileBytes) {
            throw new Error('Changes must be bounded UTF-8 text without NUL bytes.');
        }
        const bytes=Buffer.from(content);
        if(bytes.toString('utf8')!==content) throw new Error('Changes must be lossless UTF-8 text.');
        size+=bytes.length;
        if(size>maxChangeBytes) throw new Error('Staged changes exceed the total byte budget.');
        pending.add(path);
        return {path,expectedBaseSha256,contentBase64:bytes.toString('base64'),bytes:bytes.length,
            sha256:createHash('sha256').update(bytes).digest('hex')};
    });
    const replacements=changes.filter(change=>change.expectedBaseSha256!==null).map(({path,expectedBaseSha256,contentBase64})=>
        ({path,expectedBaseSha256,contentBase64}));
    if(replacements.length) {
        previewLocalEdits({schemaVersion:1,packet:bundle.packet,base,
            proposal:{schemaVersion:1,packetSha256,baseSha256:sourceRevision,replacements}},
            {packetSha256,baseSha256:sourceRevision,approvedPaths:[...approvedEdits]});
        for(const replacement of replacements) {
            const before=Buffer.from(base.files.find(file=>file.path===replacement.path)!.contentBase64,'base64');
            try {
                if(before.includes(0)) throw new Error();
                new TextDecoder('utf-8',{fatal:true}).decode(before);
            } catch {throw new Error('Staging requires a UTF-8 text original to produce a lossless review diff.');}
        }
    }
    const changed=createSourceManifest(changes.map(({path,bytes,sha256,contentBase64})=>({path,bytes,sha256,contentBase64})));
    const byPath=new Map(changed.files.map(file=>[file.path,file]));
    const revision=createSourceManifest([...base.files.filter(file=>!byPath.has(file.path)),...changed.files]);
    inspectSources(revision,revision.sha256);
    const projectState=prepared.bundle.packet.implementationPacket.persistentProjectState;
    return {base,changed,projectState,changes:changes.map(({path,expectedBaseSha256})=>({path,expectedBaseSha256})),
        revision:revision.sha256,assertOriginal,materialize:()=>{
            assertOriginal();
            return restoreSources(revision,revision.sha256);
        }};
}
