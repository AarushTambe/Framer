import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { canonicalJson } from './packet-seal';
import { multiPodmanProfileSha256, podmanImage } from './podman-execution';
import { typescriptPodmanProfileSha256, typescriptPodmanImage } from './podman-execution';

const digest = /^[a-f0-9]{64}$/;
const liveChecks = [
    'fixed containment and acceptance',
    'output and timeout limits',
    'exact-name running cancellation',
    'exact-name startup cancellation',
];
const localHost = () => createHash('sha256').update(hostname()).digest('hex');
export type QualificationProfile = 'commonjs'|'typescript';
function qualificationProfile(profile:QualificationProfile) {
    return profile==='typescript' ? {
        profileSha256:typescriptPodmanProfileSha256,image:typescriptPodmanImage,label:'typescript live: ',
        checks:['compiler dependency and architecture acceptance','output and timeout limits','exact-name running cancellation','exact-name startup cancellation'],
    } : {profileSha256:multiPodmanProfileSha256,image:podmanImage,label:'multi-file live: ',checks:liveChecks};
}

interface QualificationBody {
    schemaVersion: 1;
    profileSha256: string;
    image: string;
    hostSha256: string;
    evidenceSha256: string;
    acceptedAt: number;
}

function sign(body:QualificationBody, key:string|undefined) {
    if (!key || !digest.test(key)) throw new Error('Load the owner-held Framer signing key privately.');
    return createHmac('sha256',Buffer.from(key,'hex')).update('framer:multifile-qualification:v1\n').update(canonicalJson(body)).digest();
}

/** Explicit local owner acceptance of the exact qualification output. */
export function acceptMultiQualification(tap:string, evidenceSha256:string, key:string|undefined, profile:QualificationProfile='commonjs') {
    const {profileSha256,image,label,checks}=qualificationProfile(profile);
    const lines = tap.split(/\r?\n/).map(line=>line.trim());
    const passes = lines.filter(line=>/^ok \d+ - /.test(line) && line.includes(' - '+label));
    if (passes.length!==checks.length || checks.some(check=>!passes.some(line=>line.endsWith(' - '+label+check))) ||
        !lines.includes('# tests '+checks.length) || !lines.includes('# fail 0') || !lines.includes('# skipped 0') ||
        !lines.includes('# profile-sha256='+profileSha256)) {
        throw new Error('Qualification evidence must report all four passing live checks for this exact profile.');
    }
    const body:QualificationBody={schemaVersion:1,profileSha256,image,
        hostSha256:localHost(),evidenceSha256,acceptedAt:Date.now()};
    if (!digest.test(evidenceSha256) || createHash('sha256').update(tap,'utf8').digest('hex')!==evidenceSha256) {
        throw new Error('Qualification evidence SHA-256 mismatch.');
    }
    return {...body,signature:sign(body,key).toString('hex')};
}

export function verifyMultiQualification(receipt:unknown,key:string|undefined,profile:QualificationProfile='commonjs') {
    if (!receipt || typeof receipt!=='object' || Array.isArray(receipt)) {
        throw new Error('Multi-file execution requires accepted live qualification for this profile.');
    }
    const {signature,...body}=receipt as QualificationBody & {signature:string};
    const {profileSha256,image}=qualificationProfile(profile);
    if (Object.keys(body).length!==6 || body.schemaVersion!==1 || body.profileSha256!==profileSha256 ||
        body.image!==image || body.hostSha256!==localHost() || typeof body.evidenceSha256!=='string' || !digest.test(body.evidenceSha256) ||
        !Number.isSafeInteger(body.acceptedAt) || body.acceptedAt<1 || body.acceptedAt>Date.now() ||
        typeof signature!=='string' || !digest.test(signature) || !timingSafeEqual(Buffer.from(signature,'hex'),sign(body,key))) {
        throw new Error('Accepted multi-file qualification does not match this host, profile or signing key.');
    }
    return {...body,signature};
}
