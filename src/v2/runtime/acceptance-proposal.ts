import { canonicalJson } from './packet-seal';

export interface OracleCase {
    entry: string;
    name: string;
    args: unknown[];
    expected: unknown;
}

export interface AcceptanceProposalInput {
    objective: string;
    modelContext: {
        framerAnalysis?: {
            primaryModificationSurface?: { items?: Array<{ filePath?: unknown }> };
            recommendedInspectionOrder?: Array<{ filePath?: unknown }>;
        };
    };
    editablePaths?: readonly string[];
    expectedBehavior: string;
    acceptanceCriteria: readonly string[];
    candidateCases: readonly OracleCase[];
    independentCases: readonly OracleCase[];
}

export interface AcceptanceProposal {
    objective: string;
    relevantFiles: string[];
    editablePaths: string[];
    expectedBehavior: string;
    acceptanceCriteria: string[];
    candidateOracle: { schemaVersion: 1; cases: OracleCase[] };
    independentOracle: { schemaVersion: 1; cases: OracleCase[] };
    protectedTestPaths: ['tests/candidate.oracle.json', 'tests/independent.oracle.json'];
}

function validateCases(cases: readonly OracleCase[], allowedEntries: Set<string>, label: string): OracleCase[] {
    if (!Array.isArray(cases) || cases.length === 0 || cases.length > 16) {
        throw new Error(`${label} requires 1–16 declarative oracle cases.`);
    }
    return cases.map((c, idx) => {
        if (!c || typeof c !== 'object' || Array.isArray(c)) {
            throw new Error(`${label} case ${idx} must be an object.`);
        }
        if (typeof c.entry !== 'string' || !allowedEntries.has(c.entry)) {
            throw new Error(`${label} case ${idx} entry must be in the retrieved repository scope.`);
        }
        if (typeof c.name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(c.name)) {
            throw new Error(`${label} case ${idx} has an invalid exported symbol name.`);
        }
        if (!Array.isArray(c.args)) {
            throw new Error(`${label} case ${idx} args must be an array.`);
        }
        // Ensure JSON-serializable deterministic values
        JSON.parse(canonicalJson(c.args));
        JSON.parse(canonicalJson(c.expected));
        return { entry: c.entry, name: c.name, args: c.args, expected: c.expected };
    });
}

export function buildAcceptanceProposal(input: AcceptanceProposalInput): AcceptanceProposal {
    const objective = input.objective?.trim();
    const expectedBehavior = input.expectedBehavior?.trim();
    if (!objective || !expectedBehavior) {
        throw new Error('Acceptance specification requires a non-empty objective and expected behavior.');
    }
    const criteria = (input.acceptanceCriteria ?? []).map(c => String(c).trim()).filter(Boolean);
    if (!criteria.length) {
        throw new Error('Acceptance specification requires at least one explicit acceptance criterion.');
    }
    const surface = (input.modelContext?.framerAnalysis?.primaryModificationSurface?.items ?? [])
        .map(i => i?.filePath)
        .filter((p): p is string => typeof p === 'string' && p.length > 0);
    const inspected = (input.modelContext?.framerAnalysis?.recommendedInspectionOrder ?? [])
        .map(i => i?.filePath)
        .filter((p): p is string => typeof p === 'string' && p.length > 0);
    const relevantFiles = [...new Set([...surface, ...inspected])];
    const editable = [...new Set((input.editablePaths?.length ? input.editablePaths : surface)
        .filter(p => typeof p === 'string' && !p.startsWith('tests/')))];
    if (!editable.length) {
        throw new Error('Cannot prepare acceptance specification: no editable source files identified.');
    }
    const allowedEntries = new Set([...relevantFiles, ...editable]);
    const candidateCases = validateCases(input.candidateCases, allowedEntries, 'Candidate oracle');
    const independentCases = validateCases(input.independentCases, allowedEntries, 'Independent oracle');
    if (canonicalJson(candidateCases) === canonicalJson(independentCases)) {
        throw new Error('Independent oracle cases must differ from candidate oracle cases.');
    }
    return {
        objective,
        relevantFiles: [...allowedEntries],
        editablePaths: editable,
        expectedBehavior,
        acceptanceCriteria: criteria,
        candidateOracle: { schemaVersion: 1, cases: candidateCases },
        independentOracle: { schemaVersion: 1, cases: independentCases },
        protectedTestPaths: ['tests/candidate.oracle.json', 'tests/independent.oracle.json'],
    };
}
