import { allocateInference, type InferenceAllocationCandidate, type InferenceAllocationRequest } from './routing';
import type { QuotaLedger } from './quota';

export interface QualificationReceipt {
    platform: string;
    model: string;
    outcome: string;
    usage: { inputTokens: number | null; outputTokens: number | null };
}

export interface ExactQualificationRoute<T extends QualificationReceipt> {
    candidate: InferenceAllocationCandidate;
    envelope: { inputTokens: number; outputTokens: number };
    // The trusted adapter owns the fixed synthetic request. It receives no project data.
    run: (signal?: AbortSignal) => Promise<T>;
}

/** Reserve a measured exact route and run it at most once. A reservation is retained on ambiguity. */
export async function dispatchQualification<T extends QualificationReceipt>(
    request: InferenceAllocationRequest, routes: readonly ExactQualificationRoute<T>[],
    ledger: QuotaLedger, signal?: AbortSignal,
) {
    if (request.data !== 'synthetic') throw new Error('Qualification dispatch accepts only synthetic evidence.');
    signal?.throwIfAborted();
    const inputCeiling = request.inputTokens;
    const outputCeiling = request.outputTokens;
    if (new Set(routes.map(route => route.candidate.routeId)).size !== routes.length) {
        throw new Error('Duplicate exact qualification route.');
    }
    const eligible = routes.filter(({ envelope, candidate }) => {
        if (!Number.isSafeInteger(envelope.inputTokens) || envelope.inputTokens < 1 ||
            !Number.isSafeInteger(envelope.outputTokens) || envelope.outputTokens < 1 ||
            envelope.outputTokens > candidate.maxOutputTokens) throw new Error('Invalid exact qualification envelope.');
        return inputCeiling >= envelope.inputTokens && outputCeiling >= envelope.outputTokens;
    });
    const candidates = eligible.map(route => route.candidate);
    const allocation = allocateInference(request, candidates, ledger, Date.now());
    if (allocation.status !== 'reserved') return allocation;
    const selected = eligible.find(route => route.candidate.routeId === allocation.routeId);
    if (!selected) throw new Error('The reserved qualification route is unavailable.');
    signal?.throwIfAborted();
    const receipt = await selected.run(signal);
    signal?.throwIfAborted();
    const { inputTokens, outputTokens } = receipt.usage;
    if (receipt.platform !== allocation.provider || receipt.model !== allocation.model ||
        (inputTokens !== null && (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || inputTokens > inputCeiling)) ||
        (outputTokens !== null && (!Number.isSafeInteger(outputTokens) || outputTokens < 0 || outputTokens > outputCeiling))) {
        throw new Error('Provider reported an unexpected route or usage. Reservation retained.');
    }
    // Keep the full reservation until provider usage is reconciled at the shared-window boundary.
    // The same allocation ID cannot trigger another outbound attempt even after an error.
    return {status:'dispatched' as const,routeId:allocation.routeId,receipt};
}
