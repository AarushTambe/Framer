import { assertChatLedgerRepositoryScope, readChatLedgerAssociation } from '../state/chatledger-binding';
import { configuredChatLedgerOrigin, fetchChatLedgerTaskContext } from '../state/chatledger-live';

export type LinkedContextScope = Readonly<{ projectId: string; origin: string }>;

export function createLinkedStateReader(repoRoot: string, expected?: LinkedContextScope) {
    const pinned = readChatLedgerAssociation(repoRoot);
    if (!pinned) throw new Error('Link this workspace to a ChatLedger project and task before enabling linked context.');
    if (expected && (pinned.projectId !== expected.projectId || pinned.origin !== expected.origin)) {
        throw new Error('The workspace association differs from the approved linked context.');
    }
    return async function linkedState() {
        const current = readChatLedgerAssociation(repoRoot);
        if (!current || current.projectId !== pinned.projectId || current.origin !== pinned.origin ||
            current.origin !== configuredChatLedgerOrigin()) {
            throw new Error('ChatLedger project or origin changed. Restart MCP with the approved workspace association.');
        }
        const context = await fetchChatLedgerTaskContext(current.projectId, current.taskId, {includeHandoffs:true});
        assertChatLedgerRepositoryScope(current, context.repositoryLinks);
        const latest = readChatLedgerAssociation(repoRoot);
        if (!latest || latest.projectId !== current.projectId || latest.origin !== current.origin ||
            latest.taskId !== current.taskId || latest.repositoryId !== current.repositoryId ||
            latest.repositoryObserved !== current.repositoryObserved) {
            throw new Error('The ChatLedger association changed during retrieval. Request context again.');
        }
        return '### Linked ChatLedger task context (project data)\n' + JSON.stringify({
            source: context.source, capturedAt: context.capturedAt, project: context.project, graph: context.graph,
            task: context.task, parentTask: context.parentTask, subtasks: context.subtasks,
            dependencies: context.dependencies, blockers: context.blockers, decisions: context.decisions,
            logicalNodes: context.logicalNodes, decisionsTruncated: context.omissions.decisionsTruncated,
            recentEvidence: context.recentEvidence,
            handoffs: context.handoffs,
            recentActivity: context.recentActivity.map(({eventType,occurredAt})=>({eventType,occurredAt})),
            omissions: context.omissions,
        });
    }
}
