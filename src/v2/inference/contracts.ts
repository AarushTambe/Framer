export type Availability = 'configured' | 'verified' | 'unavailable' | 'simulated' | 'manual-handoff';

export interface ModelCapability {
    provider: string;
    model: string;
    digest: string;
    availability: Availability;
    dataBoundary: 'local';
    formats: readonly ('text' | 'json')[];
}

export interface InferenceRequest {
    model: string;
    prompt: string;
    format: 'text' | 'json';
    jsonSchema?: Readonly<Record<string, unknown>>;
    maxOutputTokens: number;
    contextTokens?: 4096 | 16384;
    expectedModelDigest?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onText?: (text: string) => void;
}

export interface InferenceResult {
    capability: ModelCapability;
    output: string;
    outcome: 'complete' | 'truncated' | 'unknown';
    usage: { inputTokens: number | null; outputTokens: number | null; source: 'provider' };
    elapsedMs: number;
}

export type InferenceErrorCode = 'invalid' | 'unavailable' | 'busy' | 'cancelled' | 'timeout' | 'protocol';

export class InferenceError extends Error {
    constructor(readonly code: InferenceErrorCode, message: string) {
        super(message);
    }
}

export interface InferenceProvider {
    discover(signal?: AbortSignal): Promise<ModelCapability[]>;
    generate(request: InferenceRequest): Promise<InferenceResult>;
}
