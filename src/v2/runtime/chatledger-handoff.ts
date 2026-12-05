import fs from 'node:fs';
import path from 'node:path';
import { assertChatLedgerReady, fetchReviewedChatLedgerTaskContext } from '../../core/state/chatledger-live';

export interface SessionContinuityRecord {
    schemaVersion: 1;
    workflow: string;
    chatLedgerProject: string | null;
    chatLedgerTask: string | null;
    graphRevision: string | null;
    contextSha256: string | null;
    lastStage: string;
    updatedAt: string;
}

export async function retrieveLinkedTaskContext(projectId: string, taskId: string) {
    await assertChatLedgerReady();
    return fetchReviewedChatLedgerTaskContext(projectId, taskId);
}

export function saveSessionContinuity(artifactsDir: string, record: Omit<SessionContinuityRecord, 'schemaVersion' | 'updatedAt'>) {
    const payload: SessionContinuityRecord = {
        schemaVersion: 1,
        ...record,
        updatedAt: new Date().toISOString(),
    };
    const filePath = path.join(artifactsDir, 'session-continuity.json');
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    return payload;
}

export function readSessionContinuity(artifactsDir: string): SessionContinuityRecord | undefined {
    const filePath = path.join(artifactsDir, 'session-continuity.json');
    if (!fs.existsSync(filePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as SessionContinuityRecord;
    if (parsed?.schemaVersion !== 1 || typeof parsed.workflow !== 'string') {
        throw new Error('Invalid session-continuity.json format.');
    }
    return parsed;
}
