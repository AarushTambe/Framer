import fs from 'fs';

const maxSnapshotBytes = 16 * 1024;
const taskStatuses = ['Proposed', 'Open', 'In Progress', 'Blocked', 'Done', 'Cancelled'] as const;

interface SnapshotTask {
    id: string;
    projectId: string;
    title: string;
    status: typeof taskStatuses[number];
    version: number;
    updatedAt: string;
}

export interface ChatLedgerSnapshot {
    schemaVersion: 1;
    source: 'chatledger';
    capturedAt: string;
    project: { id: string; name: string; updatedAt: string };
    tasks: { status: 'available' | 'unavailable'; items: SnapshotTask[] };
}

function invalid(field: string): never {
    throw new Error(`Invalid ChatLedger snapshot: ${field}.`);
}

function record(value: unknown, field: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        invalid(field);
    }
    return value as Record<string, unknown>;
}

function id(value: unknown, field: string): string {
    if (typeof value !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
        invalid(field);
    }
    return value;
}

function text(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 160) {
        invalid(field);
    }
    return value;
}

function timestamp(value: unknown, field: string): string {
    if (typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
        invalid(field);
    }
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) invalid(field);
    return value;
}

export function parseChatLedgerSnapshot(input: unknown): ChatLedgerSnapshot {
    const snapshot = record(input, 'expected an object');
    if (snapshot.schemaVersion !== 1 || snapshot.source !== 'chatledger') {
        invalid('unsupported version or source');
    }
    const project = record(snapshot.project, 'project');
    const projectId = id(project.id, 'project.id');
    const tasks = record(snapshot.tasks, 'tasks');
    const { status, items } = tasks;
    if ((status !== 'available' && status !== 'unavailable') ||
        !Array.isArray(items) || items.length > 20 ||
        (status === 'unavailable' && items.length !== 0)) {
        invalid('tasks must contain an explicit status and at most 20 items');
    }

    const taskIds = new Set<string>();
    const parsedTasks = Array.from(items, (value, index): SnapshotTask => {
        const field = `tasks.items[${index}]`;
        const task = record(value, field);
        const taskId = id(task.id, `${field}.id`);
        if (taskIds.has(taskId)) invalid(`${field}.id is duplicated`);
        taskIds.add(taskId);
        if (task.projectId !== projectId) invalid(`${field}.projectId does not match the project`);
        const taskStatus = taskStatuses.find((candidate) => candidate === task.status);
        if (!taskStatus) invalid(`${field}.status`);
        if (typeof task.version !== 'number' || !Number.isSafeInteger(task.version) || task.version < 1) {
            invalid(`${field}.version`);
        }
        return {
            id: taskId,
            projectId,
            title: text(task.title, `${field}.title`),
            status: taskStatus,
            version: task.version,
            updatedAt: timestamp(task.updatedAt, `${field}.updatedAt`),
        };
    });

    return {
        schemaVersion: 1,
        source: 'chatledger',
        capturedAt: timestamp(snapshot.capturedAt, 'capturedAt'),
        project: {
            id: projectId,
            name: text(project.name, 'project.name'),
            updatedAt: timestamp(project.updatedAt, 'project.updatedAt'),
        },
        tasks: { status, items: parsedTasks },
    };
}

export function readChatLedgerSnapshotFile(filePath: string): unknown {
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) invalid('expected a regular file');
        if (stat.size > maxSnapshotBytes) invalid('file exceeds 16 KiB');
        const buffer = Buffer.alloc(maxSnapshotBytes + 1);
        let length = 0;
        while (length < buffer.length) {
            const bytesRead = fs.readSync(fd, buffer, length, buffer.length - length, null);
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        if (length > maxSnapshotBytes) invalid('file exceeds 16 KiB');
        try {
            return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
        } catch {
            invalid('file is not valid UTF-8 JSON');
        }
    } finally {
        fs.closeSync(fd);
    }
}
