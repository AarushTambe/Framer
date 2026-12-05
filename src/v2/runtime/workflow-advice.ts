const modeNames = ['auto', 'explain', 'plan', 'implement', 'inspect', 'review', 'test', 'resume'] as const;
type Mode = typeof modeNames[number];
type Intent = Exclude<Mode, 'auto'>;

type ProposedTask = {
    id: string;
    summary: string;
    dependsOn: string[];
    acceptanceCriteria: number[];
};

const advisorySummary: Record<Exclude<Intent, 'implement'>, string> = {
    explain: 'Explain the observed behavior and cite the relevant evidence.',
    plan: 'Outline the requested work, dependencies and checks for operator review.',
    inspect: 'Inspect the scoped evidence and clarify the requested outcome.',
    review: 'Review the scoped evidence against the stated criteria and report findings.',
    test: 'Identify the approved verification checks and collect operator-reported results.',
    resume: 'Locate the saved run and check its recorded scope and current state.',
};

const advisoryActions: ReadonlyArray<[RegExp, Exclude<Intent, 'implement'>]> = [
    [/^(?:explain|describe|summari[sz]e)\b/i, 'explain'],
    [/^(?:plan|propose|design|outline)\b/i, 'plan'],
    [/^(?:inspect|investigate|diagnose|research|debug)\b/i, 'inspect'],
    [/^(?:review|audit|assess|evaluate)\b/i, 'review'],
    [/^(?:test|verify|run (?:the )?(?:tests|checks))\b/i, 'test'],
    [/^(?:resume|recover|reopen|continue)\b/i, 'resume'],
];
const editAction = /^(?:add|adjust|change|edit|fix|implement|modify|refactor|remove|rename|replace|update)\b\s+\S/i;
const ambiguousEdit = /\b(?:how to|ideas for|options? (?:for|to)|before edit(?:ing)?|only if|if (?:needed|appropriate|possible)|(?:after|until|once) (?:I|we|you) (?:approve|confirm|review)|(?:avoid|without) (?:any )?(?:edits?|changes?|editing)|(?:do not|don['’]t|never) (?:make (?:any )?)?(?:edits?|changes?|modify|write)|read[- ]only|(?:explain|review|inspect|test) only)\b/i;
const sensitiveBoundary = /\b(?:auth|authentication|authorization|credentials?|database|login|migrations?|permissions?|schema|secrets?|security|sign[ -]?in|tokens?)\b/i;
const readOnlyScope = /^(?:read[- ]only(?: request| mode)?|no (?:source |code |file )?(?:edits?|changes?|writes?)|(?:do not|don['’]t) (?:(?:edit|change|modify|write)(?: (?:source |project )?files| (?:the )?code)?|make (?:any )?(?:edits|changes)))[.!?]?$/i;

function developerRole(paths: readonly string[]) {
    if (paths.every(file=>/(?:^|\/)(?:migrations?|schema)(?:\/|\.)|\.sql$/i.test(file))) return 'Database developer';
    if (paths.every(file=>/\.(?:tsx|jsx|css|scss|html|vue|svelte)$|(?:^|\/)(?:components|frontend)\//i.test(file))) return 'Frontend developer';
    if (paths.every(file=>/(?:^|\/)(?:api|backend|server|service|services|controllers|routes)\//i.test(file))) return 'Backend developer';
    return 'Developer';
}

export function suggestWorkflow(requirement: string, mode: unknown, criteriaCount: number, editablePaths: string[],
    explicitCriteria: readonly string[] = []) {
    if (typeof mode !== 'string' || !modeNames.some(name => name === mode)) {
        throw new Error('Select a supported workflow mode.');
    }
    if (typeof requirement !== 'string' || !requirement.trim() || requirement.length > 2048 ||
        !Number.isSafeInteger(criteriaCount) || criteriaCount < 0 || criteriaCount > 128 ||
        !Array.isArray(editablePaths) || editablePaths.length > 64 ||
        editablePaths.some(file => typeof file !== 'string' || !file.trim() || file.length > 512)) {
        throw new Error('Workflow advice requires a bounded requirement, criteria and editable scope.');
    }

    const requested = mode as Mode;
    const command = requirement.trim().replace(/^(?:please\s+|(?:can|could|would) you\s+(?:please\s+)?)/i, '');
    const risky = [requirement, ...editablePaths].some(value =>
        sensitiveBoundary.test(value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' '))
    );
    const criteria = Array.from({length:criteriaCount}, (_,index) => index);
    let intent: Intent;
    let reason: string;
    if (requested !== 'auto') {
        intent = requested;
        reason = 'Using the workflow selected by the operator.';
    } else {
        const advisoryIntent = advisoryActions.find(([pattern]) => pattern.test(command))?.[1];
        if (advisoryIntent) {
            intent = advisoryIntent;
            reason = 'The request begins with an advisory action.';
        } else if (editAction.test(command) && !ambiguousEdit.test(command) && !risky) {
            intent = 'implement';
            reason = 'The request begins with a clear source change.';
        } else {
            intent = 'inspect';
            reason = risky
                ? 'A sensitive boundary needs an explicit implementation choice and scope review.'
                : 'The edit intent is unclear. Select Implement to request a source change.';
        }
    }

    if (intent==='implement' && [requirement,...explicitCriteria].some(text=>
        text.split(/(?:[.!?;]\s+|\r?\n)/).some(clause=>readOnlyScope.test(clause.trim())))) {
        intent='inspect';
        reason='The requirement or explicit acceptance criteria prohibit source changes.';
    }
    const tasks: ProposedTask[] = [];
    const suggestedRoles: string[] = [];
    const canDispatch = intent === 'implement' && editablePaths.length > 0;
    if (canDispatch) {
        suggestedRoles.push(developerRole(editablePaths));
        tasks.push({id:'implement',summary:'Implement the reviewed change in the approved editable scope.',
            dependsOn:[],acceptanceCriteria:[]});
        if (risky || editablePaths.length > 3 || /\b(?:and then|cross[- ](?:file|module|repository))\b/i.test(command)) {
            suggestedRoles.push('Independent reviewer');
            tasks.push({id:'review',summary:'Obtain an independent review of the contribution and its scope.',
                dependsOn:['implement'],acceptanceCriteria:[]});
        }
        suggestedRoles.push('Operator verification');
        tasks.push({id:'verify',summary:'Have the operator run the approved checks and report the outcomes.',
            dependsOn:[tasks[tasks.length-1].id],acceptanceCriteria:criteria});
    } else {
        if (intent === 'implement') {
            reason = 'Approve an editable file scope before requesting a source change.';
            tasks.push({id:'scope',summary:'Identify the files that need explicit edit approval.',
                dependsOn:[],acceptanceCriteria:criteria});
        } else {
            tasks.push({id:intent,summary:advisorySummary[intent],dependsOn:[],acceptanceCriteria:criteria});
        }
    }

    return {intent,reason,canDispatch,suggestedRoles,proposal:{schemaVersion:1 as const,tasks}};
}
