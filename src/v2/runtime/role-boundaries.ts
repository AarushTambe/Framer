export type EngineeringRole = 'architect' | 'developer' | 'qa' | 'reviewer';

export interface RoleBoundary {
    readonly role: EngineeringRole;
    readonly canReadSource: boolean;
    readonly canWriteCandidate: boolean;
    readonly canRunCandidateChecks: boolean;
    readonly canReadProtectedOracles: boolean;
    readonly canAuthorizePromotion: boolean;
}

const ROLE_BOUNDARIES: Record<EngineeringRole, RoleBoundary> = {
    architect: {
        role: 'architect',
        canReadSource: true,
        canWriteCandidate: false,
        canRunCandidateChecks: false,
        canReadProtectedOracles: false,
        canAuthorizePromotion: false,
    },
    developer: {
        role: 'developer',
        canReadSource: true,
        canWriteCandidate: true,
        canRunCandidateChecks: false,
        canReadProtectedOracles: false,
        canAuthorizePromotion: false,
    },
    qa: {
        role: 'qa',
        canReadSource: true,
        canWriteCandidate: false,
        canRunCandidateChecks: true,
        canReadProtectedOracles: true,
        canAuthorizePromotion: false,
    },
    reviewer: {
        role: 'reviewer',
        canReadSource: true,
        canWriteCandidate: false,
        canRunCandidateChecks: false,
        canReadProtectedOracles: true,
        canAuthorizePromotion: false,
    },
};

export function getRoleBoundary(role: EngineeringRole): RoleBoundary {
    return ROLE_BOUNDARIES[role];
}

export function describeSequentialPipeline(editablePaths: readonly string[]) {
    return [
        { role: 'architect' as const, boundary: ROLE_BOUNDARIES.architect, scope: ['read-only context', 'proposal DAG'] },
        { role: 'developer' as const, boundary: ROLE_BOUNDARIES.developer, scope: [...editablePaths] },
        { role: 'qa' as const, boundary: ROLE_BOUNDARIES.qa, scope: ['compile', 'candidate-test'] },
        { role: 'reviewer' as const, boundary: ROLE_BOUNDARIES.reviewer, scope: ['independent-test', 'promotion-review'] },
    ];
}
