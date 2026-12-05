import { approvePlan, reviewPlan, verifyPlanApproval } from '../../v2/runtime/plan-approval';
import { manifestInput } from './workspaceSnapshot';

interface ReviewOptions {
    expectedRevision: string;
    expectedSha256: string;
}

interface ApprovalOptions extends ReviewOptions {
    expectedProposalSha256: string;
    mode: string;
}

const approvalBinding = (options: ApprovalOptions) => ({
    ...options,
    approvalKey: process.env.FRAMER_PLAN_APPROVAL_KEY ?? '',
});

export async function packetReviewPlan(options: ReviewOptions) {
    console.log(JSON.stringify(reviewPlan(await manifestInput(8), options)));
}

export async function packetApprovePlan(options: ApprovalOptions) {
    console.log(JSON.stringify(approvePlan(await manifestInput(8), approvalBinding(options))));
}

export async function packetVerifyPlanApproval(options: ApprovalOptions) {
    const input = await manifestInput(8);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
        !Object.hasOwn(input, 'review') || !Object.hasOwn(input, 'approval')) {
        throw new Error('Expected a review and approval bundle.');
    }
    const { review, approval } = input as Record<string, unknown>;
    console.log(JSON.stringify(verifyPlanApproval(review, approval, approvalBinding(options))));
}
