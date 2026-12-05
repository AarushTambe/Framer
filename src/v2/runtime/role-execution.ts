import type { InferenceProvider } from '../inference/contracts';
import { buildAcceptanceProposal, type AcceptanceProposal, type AcceptanceProposalInput } from './acceptance-proposal';
import { getRoleBoundary } from './role-boundaries';

export interface ArchitectRequest {
    provider: Pick<InferenceProvider, 'generate'>;
    model: string;
    modelDigest: string;
    objective: string;
    modelContext: AcceptanceProposalInput['modelContext'];
    signal?: AbortSignal;
}

export interface ReviewerRequest {
    provider: Pick<InferenceProvider, 'generate'>;
    model: string;
    modelDigest: string;
    objective: string;
    reviewedDiffJson: string;
    independentPassed: boolean;
    signal?: AbortSignal;
}

export interface ReviewerAssessment {
    advisoryOnly: true;
    approvedByModel: boolean;
    summary: string;
    concerns: string[];
}

export async function runArchitectProposal(request: ArchitectRequest): Promise<AcceptanceProposal> {
    const boundary = getRoleBoundary('architect');
    if (boundary.canWriteCandidate || boundary.canReadProtectedOracles) {
        throw new Error('Architect role must remain read-only and isolated from protected oracles.');
    }
    const prompt = JSON.stringify({
        role: 'architect',
        objective: request.objective,
        context: request.modelContext,
        requiredSchema: {
            editablePaths: ['string'],
            expectedBehavior: 'string',
            acceptanceCriteria: ['string'],
            candidateCases: [{ entry: 'string', name: 'string', args: ['unknown'], expected: 'unknown' }],
            independentCases: [{ entry: 'string', name: 'string', args: ['unknown'], expected: 'unknown' }],
        },
    });
    const reply = await request.provider.generate({
        model: request.model,
        expectedModelDigest: request.modelDigest,
        prompt,
        format: 'json',
        maxOutputTokens: 1024,
        contextTokens: 16384,
        timeoutMs: 60000,
        signal: request.signal,
    });
    const parsed = JSON.parse(reply.output) as Partial<AcceptanceProposalInput>;
    return buildAcceptanceProposal({
        objective: request.objective,
        modelContext: request.modelContext,
        editablePaths: parsed.editablePaths,
        expectedBehavior: String(parsed.expectedBehavior ?? ''),
        acceptanceCriteria: Array.isArray(parsed.acceptanceCriteria) ? parsed.acceptanceCriteria : [],
        candidateCases: Array.isArray(parsed.candidateCases) ? parsed.candidateCases : [],
        independentCases: Array.isArray(parsed.independentCases) ? parsed.independentCases : [],
    });
}

export async function runReviewerAssessment(request: ReviewerRequest): Promise<ReviewerAssessment> {
    const boundary = getRoleBoundary('reviewer');
    if (boundary.canWriteCandidate || boundary.canAuthorizePromotion) {
        throw new Error('Reviewer role cannot mutate candidates or authorize promotion.');
    }
    if (!request.independentPassed) {
        return {
            advisoryOnly: true,
            approvedByModel: false,
            summary: 'Independent verification did not pass; model review cannot override.',
            concerns: ['Independent acceptance failed.'],
        };
    }
    const prompt = JSON.stringify({
        role: 'reviewer',
        objective: request.objective,
        independentPassed: request.independentPassed,
        reviewedDiff: request.reviewedDiffJson.slice(0, 6000),
        requiredSchema: { approvedByModel: 'boolean', summary: 'string', concerns: ['string'] },
    });
    const reply = await request.provider.generate({
        model: request.model,
        expectedModelDigest: request.modelDigest,
        prompt,
        format: 'json',
        maxOutputTokens: 512,
        contextTokens: 16384,
        timeoutMs: 60000,
        signal: request.signal,
    });
    const parsed = JSON.parse(reply.output) as { approvedByModel?: unknown; summary?: unknown; concerns?: unknown };
    return {
        advisoryOnly: true,
        approvedByModel: parsed.approvedByModel === true,
        summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : 'No summary provided.',
        concerns: Array.isArray(parsed.concerns) ? parsed.concerns.map(c => String(c)) : [],
    };
}
