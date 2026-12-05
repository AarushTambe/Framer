import { createHash } from 'node:crypto';
import { previewLocalEdits, type LocalEditPolicy } from './local-edit-preview';
import { canonicalJson, verifyPacket } from './packet-seal';
import { createSourceManifest, inspectSources, restoreSources, validateSourceCreations } from './source-manifest';

const maxEditBytes = 16 * 1024;
const maxReadBytes = 2048;
const maxReadLines = 32;
const maxSearchResults = 10;
const maxSearchLineBytes = 160;
const digest = /^[a-f0-9]{64}$/;

function fileText(contentBase64: string) {
    const bytes = Buffer.from(contentBase64, 'base64');
    if (bytes.includes(0)) return null;
    try { return new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes); }
    catch { return null; }
}

function clip(text: string, bytes: number) {
    const source = Buffer.from(text);
    if (source.length <= bytes) return text;
    let end = bytes;
    while (end && (source[end] & 0xc0) === 0x80) end--;
    return source.subarray(0,end).toString('utf8');
}

/** Only the trusted caller supplies the sealed input and writable paths. Model tools never receive a host path. */
export function createCodingWorkspace(options: {
    base:unknown; baseSha256:string; packet:unknown; packetSha256:string; approvedPaths:readonly string[]; hiddenPaths?:readonly string[];
    approvedNewPaths?:readonly string[];
}) {
    const { baseSha256, packetSha256, packet } = options;
    if (!digest.test(baseSha256) || !digest.test(packetSha256) || !Array.isArray(options.approvedPaths) ||
        (!options.approvedPaths.length && !options.approvedNewPaths?.length) || options.approvedPaths.length > 64) {
        throw new Error('Coding workspace requires exact scope and sealed input digests.');
    }
    verifyPacket(packet,baseSha256,packetSha256);
    const {implementationPacket} = packet as {implementationPacket:{authoritativeTask:Record<string,unknown>;
        persistentProjectState?:{chatLedgerTaskContext?:{task?:{id?:unknown};graph?:{reviewContextAlgorithm?:unknown};
            decisions?:{taskId?:unknown;title?:unknown;rationale?:unknown;details?:unknown;status?:unknown}[]}}}};
    const authority = canonicalJson(implementationPacket.authoritativeTask);
    const context=implementationPacket.persistentProjectState?.chatLedgerTaskContext;
    const decisions=context?.decisions;
    const accepted=Array.isArray(decisions) && context?.graph?.reviewContextAlgorithm==='review-context:v2'
        ? decisions.filter(decision=>decision?.status==='accepted' && typeof decision.title==='string' &&
            (decision.taskId===null || decision.taskId===context.task?.id))
            .map(({title,rationale,details})=>({title:title as string,status:'accepted' as const,
                rationale:typeof rationale==='string'?rationale:null,details:typeof details==='string'?details:null}))
        : undefined;
    const guidance=accepted ?? (Array.isArray(decisions) ? decisions.filter(decision=>decision?.taskId===null ||
        typeof context?.task?.id==='string' && decision?.taskId===context.task.id).slice(0,2).flatMap(decision=>{
        if (typeof decision?.title!=='string') return [];
        return [{title:clip(decision.title,100),rationale:typeof decision.rationale==='string'?clip(decision.rationale,130):null}];
    }) : []);
    const base = inspectSources(options.base,baseSha256).verified;
    const originals = new Map(base.files.map(file => [file.path,file]));
    const newPaths = options.approvedNewPaths === undefined ? [] : validateSourceCreations(base,[...options.approvedNewPaths]);
    if (newPaths.length) {
        const scope = (packet as {implementationPacket:{repositoryFacts:{nativeDevelopmentRequest?:{expectedAbsentPaths?:string[]}}}})
            .implementationPacket.repositoryFacts.nativeDevelopmentRequest;
        if (!scope || canonicalJson(scope.expectedAbsentPaths ?? []) !== canonicalJson(newPaths)) {
            throw new Error('Workspace creation paths differ from the sealed expected-absent scope.');
        }
    }
    const approvedNew = new Set(newPaths);
    const approved = new Set(options.approvedPaths);
    if (approved.size !== options.approvedPaths.length || [...approved].some(name => !originals.has(name))) {
        throw new Error('Coding workspace approvals must name distinct existing source files.');
    }
    const hidden = new Set(options.hiddenPaths ?? []);
    if (options.hiddenPaths !== undefined && (!Array.isArray(options.hiddenPaths) ||
        hidden.size !== options.hiddenPaths.length || [...hidden].some(name => !originals.has(name) || approved.has(name)))) {
        throw new Error('Hidden acceptance inputs must be distinct captured read-only paths.');
    }
    const policy: LocalEditPolicy = {baseSha256,packetSha256,approvedPaths:[...approved]};
    let current = base;

    function list() {
        return current.files.filter(file=>!hidden.has(file.path)).map(({path,bytes,sha256}) =>
            ({path,bytes,sha256,writable:approved.has(path) || approvedNew.has(path)}));
    }

    function read(path: string, startLine = 1) {
        const file = current.files.find(entry => entry.path === path);
        if (!file || hidden.has(path)) throw new Error('File is outside the captured workspace.');
        if (!Number.isSafeInteger(startLine) || startLine < 1) throw new Error('Invalid source line.');
        const source = fileText(file.contentBase64);
        if (source === null) throw new Error('Only UTF-8 source can be read as text.');
        const parts = source.split(/(\r?\n)/);
        const totalLines = (parts.length+1)/2;
        if (startLine > totalLines) throw new Error('Source line is outside the file.');
        const excerpt: string[] = [];
        let left = maxReadBytes;
        let clipped = false;
        for (let lineNo=startLine;lineNo<=totalLines && lineNo<startLine+maxReadLines;lineNo++) {
            const index = (lineNo-1)*2;
            const separator = lineNo === startLine ? '' : parts[index-1];
            left -= separator.length;
            if (left < 1) break;
            const line = parts[index];
            const part = clip(line,left);
            excerpt.push(separator+part);
            left -= Buffer.byteLength(part);
            if (part !== line) { clipped = true; break; }
        }
        const endLine = startLine + excerpt.length - 1;
        return {path,sha256:file.sha256,startLine,endLine,totalLines,
            text:excerpt.join(''),truncated:clipped || endLine < totalLines};
    }

    /** Byte offsets allow continuation even within a long line; never split UTF-8. */
    function readPage(path: string, byteOffset: number) {
        const file = current.files.find(entry => entry.path === path);
        if (!file || hidden.has(path)) throw new Error('File is outside the captured workspace.');
        const source = fileText(file.contentBase64);
        if (source === null) throw new Error('Only UTF-8 source can be read as text.');
        const bytes = Buffer.from(source);
        if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset > bytes.length ||
            (byteOffset < bytes.length && (bytes[byteOffset] & 0xc0) === 0x80)) {
            throw new Error('Invalid UTF-8 byte offset.');
        }
        let size = Math.min(4096,bytes.length-byteOffset);
        while (true) {
            const text = clip(bytes.subarray(byteOffset).toString('utf8'),size);
            const endByte = byteOffset+Buffer.byteLength(text);
            const result = {path,sha256:file.sha256,byteOffset,endByte,totalBytes:bytes.length,
                nextByteOffset:endByte < bytes.length ? endByte : null,text};
            // Bound the serialized observation too, including escaped characters.
            if (Buffer.byteLength(JSON.stringify(result)) <= 5500) return result;
            size = Math.floor(size/2);
            if (size < 4) throw new Error('Source page exceeds the observation envelope.');
        }
    }

    function search(query: string) {
        if (typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > 96 || /[\x00-\x1f\x7f]/.test(query)) {
            throw new Error('Search needs a bounded literal query.');
        }
        const results: {path:string;line:number;text:string}[] = [];
        for (const file of current.files) {
            if (hidden.has(file.path)) continue;
            const source = fileText(file.contentBase64);
            if (source === null) continue;
            for (const [index,line] of source.split(/\r?\n/).entries()) {
                const match = line.indexOf(query);
                if (match < 0) continue;
                results.push({path:file.path,line:index+1,text:clip(line.slice(Math.max(0,match-32)),maxSearchLineBytes)});
                if (results.length === maxSearchResults) return results;
            }
        }
        return results;
    }

    function apply(edit: {path:string;expectedSha256:string;content:string}) {
        if (!edit || typeof edit !== 'object' || Object.keys(edit).length !== 3 ||
            !Object.hasOwn(edit,'path') || !Object.hasOwn(edit,'expectedSha256') || !Object.hasOwn(edit,'content')) {
            throw new Error('Invalid workspace replacement format.');
        }
        const prior = current.files.find(entry => entry.path === edit.path);
        if ((!approved.has(edit.path) && !approvedNew.has(edit.path)) || !prior) {
            throw new Error('Replacement targets an unapproved workspace path.');
        }
        if (prior.sha256 !== edit.expectedSha256) throw new Error('Replacement conflicts with the current file digest.');
        return stage(edit.path,edit.content,prior.sha256);
    }

    function create(edit: {path:string;expectedBaseSha256:null;content:string}) {
        if (!edit || edit.expectedBaseSha256 !== null || !approvedNew.has(edit.path) ||
            current.files.some(file=>file.path===edit.path)) {
            throw new Error('Creation requires an approved path that is still absent.');
        }
        return stage(edit.path,edit.content,null);
    }

    function changesIn(snapshot:typeof base) {
        return snapshot.files.filter(file=>originals.get(file.path)?.sha256 !== file.sha256);
    }

    function stage(path:string, content:string, prior:string|null) {
        if (typeof content !== 'string' || Buffer.byteLength(content) > maxEditBytes ||
            content.includes('\0')) throw new Error('Replacement or creation must be bounded UTF-8 text.');
        const contents = Buffer.from(content);
        const contentBase64 = contents.toString('base64');
        if (fileText(contentBase64) !== content) throw new Error('Replacement or creation must be lossless UTF-8 text.');
        const sha256 = createHash('sha256').update(contents).digest('hex');
        if (sha256 === prior) throw new Error('Replacement leaves the file unchanged.');
        const staged = createSourceManifest([...current.files.filter(file=>file.path!==path),
            {path,bytes:contents.length,sha256,contentBase64}]);
        const changed = changesIn(staged);
        if (newPaths.length && (changed.length > 8 || changed.reduce((total,file)=>total+file.bytes,0)>48*1024)) {
            throw new Error('Workspace changes exceed the staging budget.');
        }
        const replacements = changed.flatMap(file => {
            const original = originals.get(file.path);
            return original ? [{path:file.path,expectedBaseSha256:original.sha256,contentBase64:file.contentBase64}] : [];
        });
        if (replacements.length) {
            previewLocalEdits({schemaVersion:1,packet,base,proposal:{schemaVersion:1,packetSha256,baseSha256,replacements}},policy);
        }
        current = inspectSources(staged,staged.sha256).verified;
        return {path,beforeSha256:prior,afterSha256:sha256,revision:current.sha256};
    }

    return {
        list,read,readPage,search,apply,create,
        creationPaths: () => newPaths.filter(path=>!current.files.some(file=>file.path===path)),
        replacementManifest: () => {
            const files = changesIn(current);
            if (!files.length) throw new Error('The workspace has no staged replacements.');
            const manifest = createSourceManifest(files);
            return inspectSources(manifest,manifest.sha256).verified;
        },
        authoritativeTask:(): Record<string,unknown> => JSON.parse(authority),
        projectGuidance:()=>guidance.map(decision=>({...decision})),
        changes:() => changesIn(current).map(file=>({path:file.path,expectedBaseSha256:originals.get(file.path)?.sha256 ?? null})),
        snapshot:() => inspectSources(current,current.sha256).verified,
        materialize:() => restoreSources(current,current.sha256),
    };
}
