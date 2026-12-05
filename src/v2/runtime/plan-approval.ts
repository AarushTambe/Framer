import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './packet-seal';
import { validatePlanProposal } from './proposal-dag';

const digest = /^[a-f0-9]{64}$/;
const approvalLifetimeMs = 15 * 60 * 1000;

interface ReviewBinding {
    expectedRevision: string;
    expectedSha256: string;
}

interface ApprovalBinding extends ReviewBinding {
    expectedProposalSha256: string;
    mode: string;
    approvalKey: string;
    now?: number;
    allowManagedInventoryPilot?: boolean;
    allowNativePodman?: boolean;
}

type ExecutionMode = 'fixture' | 'assisted' | 'managed-inventory-pilot' | 'native-podman';

function object(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid plan approval bundle.');
    return input as Record<string, unknown>;
}

export function reviewPlan(input: unknown, binding: ReviewBinding) {
    const analysis = validatePlanProposal(input, binding.expectedRevision, binding.expectedSha256);
    const envelope = object(input);
    const proposalSha256 = createHash('sha256').update(canonicalJson(envelope.proposal), 'utf8').digest('hex');
    const authority = object(object(envelope.packet).implementationPacket).authoritativeTask;
    return {
        schemaVersion: 1,
        status: 'review-required',
        proposalSha256,
        sourceRevision: analysis.framerAnalysis.planProposal.sourceRevision,
        packetSha256: analysis.framerAnalysis.planProposal.packetSha256,
        authoritativeTask: authority,
        framerAnalysis: analysis.framerAnalysis,
        executionModes: ['fixture', 'assisted'] as const,
    } as const;
}

function approvalInputs(input: unknown, binding: ApprovalBinding) {
    const review = reviewPlan(input, binding);
    if (!digest.test(binding.expectedProposalSha256) || review.proposalSha256 !== binding.expectedProposalSha256) {
        throw new Error('Reviewed proposal SHA-256 mismatch.');
    }
    const { mode } = binding;
    if (mode !== 'fixture' && mode !== 'assisted' &&
        !(mode === 'managed-inventory-pilot' && binding.allowManagedInventoryPilot === true) &&
        !(mode === 'native-podman' && binding.allowNativePodman === true)) {
        throw new Error('Only fixture and assisted modes are available for plan approval.');
    }
    if (!digest.test(binding.approvalKey)) throw new Error('Set a private FRAMER_PLAN_APPROVAL_KEY with 32 random bytes encoded as lowercase hex.');
    const now = binding.now ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - approvalLifetimeMs) {
        throw new Error('Invalid plan approval clock.');
    }
    return { review, mode, now, key: Buffer.from(binding.approvalKey, 'hex') } as const;
}

function approvalBody(review: ReturnType<typeof reviewPlan>, mode: ExecutionMode, issuedAt: number) {
    return {
        schemaVersion: 1,
        sourceRevision: review.sourceRevision,
        packetSha256: review.packetSha256,
        proposalSha256: review.proposalSha256,
        mode,
        issuedAt,
        expiresAt: issuedAt + approvalLifetimeMs,
    } as const;
}

function mac(body: ReturnType<typeof approvalBody>, key: Buffer) {
    return createHmac('sha256', key).update('framer:plan-approval:v1\n').update(canonicalJson(body), 'utf8').digest();
}

export function approvePlan(input: unknown, binding: ApprovalBinding) {
    const { review, mode, now, key } = approvalInputs(input, binding);
    const body = approvalBody(review, mode, now);
    return { ...body, signature: mac(body, key).toString('hex') };
}

export function verifyPlanApproval(input: unknown, approval: unknown, binding: ApprovalBinding) {
    const { review, mode, now, key } = approvalInputs(input, binding);
    const { signature, ...submitted } = object(approval);
    const { issuedAt } = submitted;
    if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt < 0 || issuedAt > now ||
        typeof signature !== 'string' || !digest.test(signature)) {
        throw new Error('Invalid plan approval.');
    }
    const body = approvalBody(review, mode, issuedAt);
    if (now >= body.expiresAt) throw new Error('Plan approval expired. Review and approve it again.');
    if (canonicalJson(submitted) !== canonicalJson(body) ||
        !timingSafeEqual(mac(body, key), Buffer.from(signature, 'hex'))) {
        throw new Error('Plan approval does not match the reviewed plan, execution mode, or signing key.');
    }
    return { ...body, integrity: 'verified', status: 'approved-for-review-mode' } as const;
}
