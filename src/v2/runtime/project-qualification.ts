import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { canonicalJson } from './packet-seal';
import { projectPodmanArguments } from './podman-execution';
import type { RealProjectProfileV1 } from './project-profile';

const digest = /^[a-f0-9]{64}$/;
const localHost = () => createHash('sha256').update(hostname()).digest('hex');

export const projectLiveQualificationChecks = [
    'startup input withholding and rootless isolation',
    'network and mount denial',
    'output and timeout limits',
    'independent observer acceptance',
    'exact-name running and startup cancellation',
] as const;

export interface ProjectQualificationBody {
    schemaVersion: 1;
    profileSha256: string;
    imageDigest: string;
    dependencyLayerDigest: string;
    lockfileSha256: string;
    transportSha256: string;
    hostSha256: string;
    evidenceSha256: string;
    acceptedAt: number;
}

export type ProjectQualificationReceiptV1 = ProjectQualificationBody & { signature: string };

export function projectTransportSha256(profile: RealProjectProfileV1): string {
    return createHash('sha256').update(canonicalJson({
        argv: projectPodmanArguments('framer-00000000-0000-0000-0000-000000000000', profile),
        protocol: 'project-check-v1',
        dependencyLayerDigest: profile.dependencyLayerDigest,
        lockfileSha256: profile.lockfileSha256,
    })).digest('hex');
}

function sign(body: ProjectQualificationBody, key: string | undefined): Buffer {
    if (!key || !digest.test(key)) {
        throw new Error('Load the owner-held Framer signing key privately.');
    }
    return createHmac('sha256', Buffer.from(key, 'hex'))
        .update('framer:project-qualification:v1\n')
        .update(canonicalJson(body))
        .digest();
}

/** Explicit local owner acceptance of exact live DEC04 project Podman qualification evidence. */
export function acceptProjectQualification(options: {
    tap: string;
    evidenceSha256: string;
    profile: RealProjectProfileV1;
    key: string | undefined;
}): ProjectQualificationReceiptV1 {
    const { tap, evidenceSha256, profile, key } = options;
    const transportSha256 = projectTransportSha256(profile);
    const lines = tap.split(/\r?\n/).map(line => line.trim().replace(/^#\s*\\#/, '#'));
    const label = 'project live: ';
    const passes = lines.filter(line => /^ok \d+ - /.test(line) && line.includes(' - ' + label));
    if (passes.length !== projectLiveQualificationChecks.length ||
        projectLiveQualificationChecks.some(check => !passes.some(line => line.endsWith(' - ' + label + check))) ||
        !lines.includes('# tests ' + projectLiveQualificationChecks.length) ||
        !lines.includes('# fail 0') || !lines.includes('# skipped 0') ||
        !lines.includes('# profile-sha256=' + profile.profileSha256) ||
        !lines.includes('# image-digest=' + profile.imageDigest) ||
        !lines.includes('# transport-sha256=' + transportSha256)) {
        throw new Error('Project qualification evidence must report all five passing live checks for this exact profile, image, and transport.');
    }
    if (!digest.test(evidenceSha256) || createHash('sha256').update(tap, 'utf8').digest('hex') !== evidenceSha256) {
        throw new Error('Project qualification evidence SHA-256 mismatch.');
    }
    const body: ProjectQualificationBody = {
        schemaVersion: 1,
        profileSha256: profile.profileSha256,
        imageDigest: profile.imageDigest,
        dependencyLayerDigest: profile.dependencyLayerDigest,
        lockfileSha256: profile.lockfileSha256,
        transportSha256,
        hostSha256: localHost(),
        evidenceSha256,
        acceptedAt: Date.now(),
    };
    return { ...body, signature: sign(body, key).toString('hex') };
}

export function verifyProjectQualification(
    receipt: unknown,
    key: string | undefined,
    expected: { profileSha256: string; imageDigest: string; transportSha256: string },
): ProjectQualificationReceiptV1 {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
        throw new Error('Real-project execution requires accepted live qualification for this profile.');
    }
    const { signature, ...body } = receipt as ProjectQualificationReceiptV1;
    if (Object.keys(body).length !== 9 || body.schemaVersion !== 1 ||
        body.profileSha256 !== expected.profileSha256 ||
        body.imageDigest !== expected.imageDigest ||
        body.transportSha256 !== expected.transportSha256 ||
        !digest.test(body.dependencyLayerDigest) || !digest.test(body.lockfileSha256) ||
        body.hostSha256 !== localHost() || !digest.test(body.evidenceSha256) ||
        !Number.isSafeInteger(body.acceptedAt) || body.acceptedAt < 1 || body.acceptedAt > Date.now() ||
        typeof signature !== 'string' || !digest.test(signature) ||
        !timingSafeEqual(Buffer.from(signature, 'hex'), sign(body, key))) {
        throw new Error('Accepted project qualification does not match this host, profile, image, transport, or signing key.');
    }
    return { ...body, signature };
}

/** Returns an `assertEnvironmentQualified` guard compatible with `createProjectPodmanSandbox` and `runProjectDevelopment`. */
export function createProjectEnvironmentGuard(receipt: unknown, key: string | undefined) {
    return (profileSha256: string, imageDigest: string, transportSha256: string) => {
        verifyProjectQualification(receipt, key, { profileSha256, imageDigest, transportSha256 });
    };
}
