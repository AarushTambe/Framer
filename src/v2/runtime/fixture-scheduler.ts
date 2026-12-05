const MAX_TASKS = 64;
const validId = (id: unknown): id is string =>
    typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

interface FixtureTask {
    id: string;
    dependsOn: string[];
    outcome: 'pass' | 'fail';
}

function parseTask(value: unknown): FixtureTask {
    if (!record(value) || !validId(value.id) || !Array.isArray(value.dependsOn) ||
        value.dependsOn.length >= MAX_TASKS || !value.dependsOn.every(validId) ||
        new Set(value.dependsOn).size !== value.dependsOn.length ||
        (value.outcome !== 'pass' && value.outcome !== 'fail')) {
        throw new Error('Each fixture task needs a unique ID, distinct dependency IDs and a pass/fail outcome.');
    }
    const handoff = value.handoff;
    if (!record(handoff) || !record(handoff.task) ||
        typeof handoff.task.rawTask !== 'string' || !handoff.task.rawTask.trim()) {
        throw new Error('Each fixture task needs an explicit handoff.task.rawTask.');
    }
    return { id: value.id, dependsOn: value.dependsOn, outcome: value.outcome };
}

export function orderedTasks(plan: unknown): FixtureTask[] {
    if (!record(plan) || plan.schemaVersion !== 1 || !Array.isArray(plan.tasks) ||
        plan.tasks.length === 0 || plan.tasks.length > MAX_TASKS) {
        throw new Error('Expected a version 1 fixture plan with 1–64 tasks.');
    }
    const tasks = plan.tasks.map(parseTask);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    if (byId.size !== tasks.length) throw new Error('Duplicate fixture task ID.');
    const ordered: FixtureTask[] = [];
    const active = new Set<string>();
    const visited = new Set<string>();
    function visit(task: FixtureTask) {
        if (visited.has(task.id)) return;
        if (active.has(task.id)) throw new Error('Cycle in fixture dependencies.');
        active.add(task.id);
        for (const id of task.dependsOn) {
            const dependency = byId.get(id);
            if (!dependency) throw new Error('Unknown fixture dependency.');
            visit(dependency);
        }
        active.delete(task.id);
        visited.add(task.id);
        ordered.push(task);
    }
    tasks.forEach(visit);
    return ordered;
}

export function fixtureResult({ id, dependsOn, outcome }: FixtureTask, passed: Set<string>) {
    const blockedBy = dependsOn.filter((dependency) => !passed.has(dependency));
    if (blockedBy.length) return { id, status: 'blocked', attempts: 0, blockedBy };
    if (outcome === 'fail') return { id, status: 'failed', attempts: 1 };
    passed.add(id);
    return { id, status: 'passed', attempts: 1 };
}

export function runFixturePlan(plan: unknown) {
    // Fully validate the plan before recording the first simulated attempt.
    const ordered = orderedTasks(plan);
    const passed = new Set<string>();
    const results = ordered.map((task) => fixtureResult(task, passed));
    return { schemaVersion: 1, adapter: 'deterministic-fixture',
        status: passed.size === ordered.length ? 'passed' : 'failed', results };
}
