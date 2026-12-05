import { createHash } from 'node:crypto';
import type { QuotaLedger, QuotaWindow } from './quota';

export interface MeasuredCandidate {
    provider: string;
    model: string;
    boundary: 'local' | 'external';
    availability: 'configured' | 'verified' | 'unavailable' | 'simulated' | 'manual-handoff';
    price: 'verified-zero' | 'paid' | 'unknown';
    format: 'text' | 'json';
    taskClass: string;
    successRate: number;
    p95Ms: number;
    samples: number;
    contextTokens: number;
    approvedForPublicData: boolean;
    resource: 'available' | 'queued' | 'unknown';
}

interface RoutingCriteria {
    deterministicAvailable: boolean;
    data: 'private' | 'public';
    format: 'text' | 'json';
    taskClass: string;
    requiredContextTokens: number;
    minimumSuccessRate: number;
    minimumSamples: number;
}

function validateCriteria(input: RoutingCriteria) {
    if (!Number.isSafeInteger(input.requiredContextTokens) || input.requiredContextTokens < 1 ||
        !Number.isSafeInteger(input.minimumSamples) || input.minimumSamples < 1 ||
        !Number.isFinite(input.minimumSuccessRate) || input.minimumSuccessRate < 0 || input.minimumSuccessRate > 1) {
        throw new Error('Invalid inference routing criteria.');
    }
}

function measuredEligible(input: RoutingCriteria, candidate: MeasuredCandidate) {
    return (
        candidate.availability === 'verified' && candidate.price === 'verified-zero' &&
        candidate.format === input.format && candidate.taskClass === input.taskClass &&
        Number.isSafeInteger(candidate.samples) && candidate.samples >= input.minimumSamples &&
        Number.isFinite(candidate.successRate) && candidate.successRate >= input.minimumSuccessRate && candidate.successRate <= 1 &&
        Number.isFinite(candidate.p95Ms) && candidate.p95Ms >= 0 &&
        Number.isSafeInteger(candidate.contextTokens) && candidate.contextTokens >= input.requiredContextTokens
    );
}

function compareCandidates(a: MeasuredCandidate,b: MeasuredCandidate) {
    return Number(a.boundary === 'external') - Number(b.boundary === 'external') ||
        b.successRate - a.successRate || a.p95Ms - b.p95Ms ||
        a.provider.localeCompare(b.provider, 'en') || a.model.localeCompare(b.model, 'en');
}

export function chooseInference(input: RoutingCriteria, candidates: readonly MeasuredCandidate[]) {
    validateCriteria(input);
    if (input.deterministicAvailable) return { kind: 'deterministic' as const };
    const compatible = candidates.filter(candidate=>measuredEligible(input,candidate) &&
        (candidate.boundary === 'local' ||
            (candidate.boundary === 'external' && input.data === 'public' && candidate.approvedForPublicData)));
    const best = compatible.filter(({ resource }) => resource === 'available').sort(compareCandidates)[0];
    if (best) return { kind: 'inference' as const, provider: best.provider, model: best.model };
    return { kind: compatible.some(({ resource }) => resource === 'queued') ? 'queued' as const : 'unavailable' as const };
}

type Envelope = { inputTokens: number; outputTokens: number };
type RouteQuota = { requests: QuotaWindow } & ({ tokens: QuotaWindow } |
    { inputTokens: QuotaWindow; outputTokens: QuotaWindow });

// Only the trusted provider registry supplies route capabilities and canonical quota windows.
export interface InferenceAllocationCandidate extends MeasuredCandidate {
    routeId: string;
    capabilities: readonly string[];
    maxOutputTokens: number;
    approvedForSyntheticData?: boolean;
    quota: RouteQuota;
}

export interface InferenceAllocationRequest extends Omit<RoutingCriteria,'data'>, Envelope {
    id: string;
    scopeDigest: string;
    data: RoutingCriteria['data'] | 'synthetic';
    requiredCapabilities: readonly string[];
    verification?: Envelope;
}

function validateEnvelope(envelope: Envelope) {
    if (![envelope.inputTokens,envelope.outputTokens].every(value=>
        Number.isSafeInteger(value)&&value>0&&value<=250_000_000)) throw new Error('Invalid inference token envelope.');
}

export function allocateInference(
    input: InferenceAllocationRequest, candidates: readonly InferenceAllocationCandidate[], ledger: QuotaLedger, now: number
) {
    validateEnvelope(input);
    if (input.verification) validateEnvelope(input.verification);
    if (!['private','public','synthetic'].includes(input.data) || !['text','json'].includes(input.format) ||
        typeof input.scopeDigest!=='string' || !/^[a-f0-9]{64}$/.test(input.scopeDigest) ||
        typeof input.taskClass!=='string' || input.taskClass.length<1 || input.taskClass.length>96 ||
        typeof input.deterministicAvailable!=='boolean' || !Array.isArray(input.requiredCapabilities) ||
        input.requiredCapabilities.length>32 ||
        input.requiredCapabilities.some(value=>typeof value!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(value)) ||
        new Set(input.requiredCapabilities).size!==input.requiredCapabilities.length ||
        !Number.isSafeInteger(now) || now<0 || candidates.length>128) {
        throw new Error('Invalid inference allocation request.');
    }
    const verification=input.verification;
    const outputCeiling=Math.max(input.outputTokens,verification?.outputTokens??0);
    const criteria: RoutingCriteria={...input,data:input.data==='synthetic'?'private':input.data};
    validateCriteria(criteria);
    criteria.requiredContextTokens=Math.max(criteria.requiredContextTokens,input.inputTokens+input.outputTokens,
        verification ? verification.inputTokens+verification.outputTokens : 0);
    const requestDigest=createHash('sha256').update(JSON.stringify([
        input.scopeDigest,input.deterministicAvailable,input.data,input.format,input.taskClass,input.requiredContextTokens,
        input.minimumSuccessRate,input.minimumSamples,[...input.requiredCapabilities].sort(),
        input.inputTokens,input.outputTokens,verification?[verification.inputTokens,verification.outputTokens]:null,
    ])).digest('hex');
    const replay=ledger.readAllocation(input.id,requestDigest);
    if (replay) return replay;
    if (input.deterministicAvailable) return {status:'deterministic' as const};

    const eligible=candidates.filter(candidate=>measuredEligible(criteria,candidate) &&
        typeof candidate.routeId==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(candidate.routeId) &&
        Number.isSafeInteger(candidate.maxOutputTokens)&&candidate.maxOutputTokens>=outputCeiling &&
        input.requiredCapabilities.every(capability=>candidate.capabilities.includes(capability)) &&
        (candidate.boundary==='local' || candidate.boundary==='external' && (
            input.data==='public' && candidate.approvedForPublicData ||
            input.data==='synthetic' && candidate.approvedForSyntheticData===true)));
    if (new Set(eligible.map(({routeId})=>routeId)).size!==eligible.length) throw new Error('Duplicate inference route identity.');
    const tokensIn=input.inputTokens+(verification?.inputTokens??0);
    const tokensOut=input.outputTokens+(verification?.outputTokens??0);
    let retryAt: number|undefined;
    for (const route of eligible.filter(({resource})=>resource==='available')
        .sort((a,b)=>compareCandidates(a,b)||a.routeId.localeCompare(b.routeId,'en'))) {
        const {quota,routeId}=route;
        const tokens='tokens' in quota ? [{window:quota.tokens,units:tokensIn+tokensOut}] :
            [{window:quota.inputTokens,units:tokensIn},{window:quota.outputTokens,units:tokensOut}];
        const allowed=ledger.reserveBatch(input.id,[{window:quota.requests,units:verification?2:1},...tokens],now,
            {requestDigest,routeId});
        if (allowed.status==='reserved') return {...allowed,routeId,provider:route.provider,model:route.model};
        if (allowed.status==='replay') {
            if (!('routeId' in allowed)) throw new Error('Quota allocation replay is missing its route.');
            return allowed;
        }
        if (allowed.status==='queued') retryAt=Math.min(retryAt??allowed.retryAt,allowed.retryAt);
    }
    if (retryAt!==undefined||eligible.some(({resource})=>resource==='queued')) return {status:'queued' as const,retryAt};
    return {status:'unavailable' as const};
}
