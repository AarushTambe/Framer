import type { ImplementationPacket } from './index';

export function buildImplementationHandoff(packet: ImplementationPacket) {
    const { authoritativeAcceptanceCriteria, ...task } = packet.authoritativeTask;
    const criteria = authoritativeAcceptanceCriteria.items;
    if (criteria.some((criterion) => !criterion.trim())) {
        throw new Error('Handoff acceptance criteria must contain non-whitespace text.');
    }
    return {
        task,
        candidateFiles: packet.framerAnalysis.primaryModificationSurface.items.slice(0, 8).map((item) => ({
            filePath: item.filePath,
            confidenceRank: item.confidenceRank,
            evidenceSignals: [...new Set(item.evidence.map((record) => record.signal))],
        })),
        verification: {
            status: 'PENDING' as const,
            acceptanceCriteria: criteria.length > 0 ? 'SPECIFIED' as const : 'UNSPECIFIED' as const,
            checklist: criteria.map((criterion) => ({ criterion, status: 'PENDING' as const })),
        },
    };
}
