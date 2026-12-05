import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { PlanSession } from './plan-session';
import { importAssistedContribution } from './assisted-control-import';
import { runDataAcceptance } from './data-acceptance';
import { repositoryGraph } from '../intelligence/graph';
import { captureProjectCheckpoint, publishRepositoryGraph, publishRunEvidence, readProjectRevision } from '../../core/state/chatledger-live';
import { captureSources, restoreSources } from './source-manifest';

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Framer plan control</title><script src="/ui.js" defer></script><body data-preview="false"><main><h1>Plan control</h1>
<p>Assisted handoff uses an operator-reviewed contribution. Fixture runs use synthetic execution. Managed execution is unavailable.</p>
<p id="preview-label" hidden>Restartable assisted preview. Resume your latest run or enter a saved run ID and packet digest.</p>
<nav id="navigation" aria-label="Local engineering views" hidden><ul>
<li id="projects-item" hidden><a id="projects" rel="noreferrer">ChatLedger projects, tasks and run evidence</a></li>
<li id="graph-item" hidden><a id="graph" rel="noreferrer">ChatLedger graph and history</a></li>
<li id="fixture-item" hidden><a id="fixture" rel="noreferrer">Fixture run status and cancellation</a></li></ul>
<p>Each view uses its own local credentials.</p></nav>
<form id="intake"><label>Plan control token <input id="token" type="password" autocomplete="off"></label>
<button id="load-workspace-requirement" hidden type="button">Load workspace requirement</button>
<p><label>Requirement <textarea id="requirement" maxlength="2048" required></textarea></label></p>
<p><label>Explicit acceptance criteria, one per line <textarea id="criteria" maxlength="6144"></textarea></label></p>
<p><label for="workflow">Workflow</label> <select id="workflow"><option value="auto">Suggest from request</option>
<option value="implement">Assisted implementation</option><option value="explain">Explain</option>
<option value="inspect">Inspect</option><option value="plan">Plan only</option><option value="review">Review only</option>
<option value="test">Verification plan only</option><option value="resume">Resume planning</option></select></p>
<button>Retrieve context and seal packet</button></form><p role="status" id="status"></p>
<form id="recover-form" hidden><label>Dispatched run ID <input id="resume-run" required></label>
<label>Dispatched packet SHA-256 <input id="resume-packet" required pattern="[a-f0-9]{64}"></label>
<button>Recover assisted run</button><button type="button" id="resume-latest">Resume latest assisted run</button></form>
<section id="review-area" hidden><h2>Plan proposal</h2><button id="packet" type="button">Download sealed packet</button>
<details id="context"><summary>Selected files and project context</summary><p id="context-project"></p>
<ul id="context-tasks"></ul><ul id="context-files"></ul></details>
<form id="review"><label>Version 1 proposal JSON <textarea id="proposal" maxlength="64000" required></textarea></label><button>Validate proposal</button></form>
<pre id="dag"></pre><form id="approve" hidden><label>Approval mode <select id="mode"><option value="assisted">Assisted review</option>
<option value="fixture">Fixture review</option></select></label><button>Confirm approval for the reviewed plan</button></form>
<button id="approval" type="button" hidden>Download approval</button>
<section id="assisted" hidden><h3>Assisted handoff</h3>
<button id="bundle" type="button">Download assisted review bundle</button>
<button id="dispatch" type="button">Dispatch assisted handoff</button>
<form id="import-form" hidden><label>Replacement manifest <input type="file" id="replacement" required></label>
<label>Independently recorded replacement SHA-256 <input id="replacement-hash" required pattern="[a-f0-9]{64}"></label>
<label>Contribution supplied by <select id="surface"><option>codex</option><option>antigravity</option><option>claude-code</option></select></label>
<button>Verify and integrate contribution</button></form><p id="import-result" role="note"></p>
<p id="publication-state" hidden></p>
<ol>
<li>Record the source, packet and proposal digests shown below separately. Verify the bundle with <code>framer packet verify-plan-approval --mode assisted --expected-revision &lt;source-digest&gt; --expected-sha256 &lt;packet-digest&gt; --expected-proposal-sha256 &lt;proposal-digest&gt;</code>, supplying the downloaded JSON on standard input. Keep the approval signing key private.</li>
<li>Review the packet for data sharing and use a disposable workspace. Send only reviewed context to the coding agent you open yourself.</li>
<li>Inspect the returned diff and run the original acceptance tests against the candidate before integrating.</li>
<li>Verify the reported result with <code>framer packet verify-assisted</code>, then use <code>framer workspace integrate-assisted</code> with independently recorded hashes and a reviewed file allowlist. Run the original tests again in the resulting workspace.</li></ol>
<p>Review approval binds the plan and packet. Integration receipts report artifact integrity. Keep independent test output as execution evidence.</p>
<p id="operator-report" hidden><label>Operator-run verification
<select id="operator-outcome"><option value="">Select the observed result</option><option value="completed">Passed outside Framer</option>
<option value="failed">Failed outside Framer</option></select></label>
ChatLedger records your report. Run tests outside this page and keep the original output.</p>
<button hidden id="publish" type="button">Publish assisted evidence and graph</button>
<button hidden id="save-checkpoint" type="button">Save project checkpoint</button>
<button hidden id="continue-source" type="button">Use integrated source for next task</button>
<dl id="digests"><dt>Source revision</dt><dd id="export-source"></dd><dt>Packet digest</dt><dd id="export-packet"></dd><dt>Proposal digest</dt><dd id="export-proposal"></dd></dl>
</section></section></main></body></html>`;

const script = String.raw`"use strict";
const get = key => document.getElementById(key);
let token, draft, review, proposal, approval, runId, continuation, generation = 0;
const show = text => { get("status").textContent = text; };
if (document.body.dataset.preview === "true") get("recover-form").hidden = get("preview-label").hidden = false;
function download(obj, filename) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], {type:"application/json"}));
    const link = document.createElement("a"); link.href = url; link.download = filename; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function send(endpoint, body) {
    const result = await fetch("/api/" + endpoint, {method:"POST", cache:"no-store", redirect:"error",
        signal:AbortSignal.timeout(15000), headers:{Authorization:"Bearer " + token,"Content-Type":"application/json"},
        body:JSON.stringify(body)});
    if (!result.ok) throw new Error(result.status === 401 || result.status === 403 ? "Access denied." :
        result.status === 409 ? "The source, context or reviewed proposal is stale. Retrieve a fresh packet." :
        "Request rejected. Check the requirement, proposal JSON and selected scope.");
    return result.json();
}
function resetApproval() { approval = runId = undefined; get("approval").hidden = get("assisted").hidden = get("import-form").hidden = true;
    get("dispatch").disabled = get("bundle").disabled = false; get("publish").hidden = get("save-checkpoint").hidden = get("continue-source").hidden = get("operator-report").hidden = true;
    get("operator-outcome").value = ""; get("operator-outcome").disabled = false; get("import-result").textContent = "";
    showPublicationState(); get("import-form").reset(); }
function resetReview() {
    review = proposal = undefined;
    resetApproval(); get("approve").hidden = true; get("dag").textContent = "";
}
function showNavigation(links = {}) {
    const views = ["projects", "graph", "fixture"];
    for (const key of views) {
        get(key + "-item").hidden = !links[key];
        if (links[key]) get(key).href = links[key];
        else get(key).removeAttribute("href");
    }
    get("navigation").hidden = !views.some(key => links[key]);
}
function showContext(next) {
    get("context-project").textContent = next.projectContext?.name ?? "No ChatLedger project selected.";
    for (const [target, items] of [["context-tasks",(next.projectContext?.tasks ?? []).map(task=>task.title+" · "+task.status)],
        ["context-files",next.consideredFiles]]) {
        get(target).replaceChildren(...items.map(text=>{const item=document.createElement("li");item.textContent=text;return item;}));
    }
}
get("load-workspace-requirement").addEventListener("click", async () => {
    const field = get("requirement");
    if (field.value) { show("The requirement field already contains text."); field.focus(); return; }
    const credential = get("token");
    token = credential.value.trim() || token;
    credential.value = "";
    if (!token) { show("Enter the plan control token to load the workspace requirement."); credential.focus(); return; }
    const current = generation;
    const button = get("load-workspace-requirement");
    button.disabled = true;
    try {
        const result = await send("initial-requirement", {});
        if (generation !== current || field.value) return;
        field.value = result.requirement;
        field.focus();
        show("Workspace requirement loaded. Review it before retrieving context and sealing a packet.");
    } catch (error) { if (generation === current && !field.value) show(error.message); }
    finally { button.disabled = false; }
});
get("intake").addEventListener("submit", async event => {
    event.preventDefault(); const current = ++generation; token = get("token").value.trim() || token; get("token").value = "";
    if (!continuation) {draft = undefined; resetReview(); showNavigation(); get("review-area").hidden = true;}
    show("Retrieving context…");
    try {
        const next = await send("intake", {requirement:get("requirement").value,
            criteria:get("criteria").value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean),
            workflowMode:get("workflow").value,
            ...(continuation?{continueFrom:continuation}:{})});
        if (generation !== current) return;
        continuation=undefined; resetReview();
        draft = next; showNavigation(next.navigation); get("review-area").hidden = false;
        get("context").hidden=false; showContext(next);
        get("packet").hidden = get("review").hidden = false;
        get("proposal").value = JSON.stringify(next.workflow.proposal,null,2);
        const roles=next.workflow.suggestedRoles;
        show("Packet sealed using " + next.consideredFiles.length + " selected files. " + next.workflow.reason +
            (roles.length ? " Suggested roles for assisted work: " + roles.join(", ") + "." : ""));
    } catch (error) { if (generation === current) show(error.message); }
});
get("packet").addEventListener("click", async () => {
    const current = generation;
    try {
        const packet = await send("packet", {packetSha256:draft.packetSha256});
        if (generation === current) download(packet, "framer-packet.json");
    } catch (error) { if (generation === current) show(error.message); }
});
get("review").addEventListener("submit", async event => {
    event.preventDefault(); const current = ++generation; resetReview();
    try {
        const submitted = JSON.parse(get("proposal").value);
        const next = await send("review", {packetSha256:draft.packetSha256, proposal:submitted});
        if (generation !== current) return;
        review = next; proposal = submitted;
        const tasks = next.framerAnalysis.planProposal.tasks;
        const claim = next.framerAnalysis.planProposal.diagnosticClaim;
        const criteria = next.authoritativeTask.authoritativeAcceptanceCriteria.items;
        get("dag").textContent = "Explicit criteria\n" + criteria.map((c, i) => (i+1) + ". " + c).join("\n") +
            "\n\nProposed tasks · unverified\n" + tasks.map(t => t.id + " · " + t.summary +
            (t.dependsOn.length ? " · after " + t.dependsOn.join(", ") : "") +
            (t.acceptanceCriteria.length ? " · criteria " + t.acceptanceCriteria.map(i => i + 1).join(", ") : "")).join("\n") +
            (claim ? "\n\nUnverified diagnostic · " + claim.text : "");
        get("approve").hidden = !draft.workflow?.canDispatch;
        show(draft.workflow?.canDispatch ? "Review the exact proposal before confirming an approval." :
            "Advisory workflow reviewed. This intake cannot approve or dispatch a contribution.");
    } catch (error) { if (generation === current) show(error.message); }
});
get("proposal").addEventListener("input", () => { generation++; resetReview(); });
get("workflow").addEventListener("change", () => {
    if (runId) { show("The workflow selection applies to the next intake."); return; }
    generation++;
    draft = undefined;
    resetReview();
    get("review-area").hidden = true;
    show("Retrieve context again to apply the selected workflow.");
});
get("mode").addEventListener("change", () => { generation++; resetApproval(); });
get("approve").addEventListener("submit", async event => {
    event.preventDefault(); const current = ++generation; resetApproval();
    const mode = get("mode").value;
    try {
        const next = await send("approve", {packetSha256:draft.packetSha256, proposalSha256:review.proposalSha256, mode});
        if (generation !== current) return;
        approval = next; get("approval").hidden = false; get("assisted").hidden = mode !== "assisted";
        get("export-source").textContent = draft.sourceRevision;
        get("export-packet").textContent = draft.packetSha256;
        get("export-proposal").textContent = review.proposalSha256;
        show("Review approval ready to download. No job was started.");
    } catch (error) { if (generation === current) show(error.message); }
});
get("approval").addEventListener("click", () => download(approval, "framer-plan-approval.json"));
get("dispatch").addEventListener("click", async () => {
    const current = generation;
    get("dispatch").disabled = get("workflow").disabled = true;
    try {
        const result = await send("dispatch", {packetSha256:draft.packetSha256,proposalSha256:review.proposalSha256,approval});
        if (current !== generation) return;
        runId = result.runId;
        get("resume-run").value = runId; get("resume-packet").value = draft.packetSha256;
        download(result.bundle,"framer-dispatched-review.json");
        get("import-form").hidden = !result.importEnabled;
        show("Assisted handoff dispatched. Run " + runId + (result.importEnabled ? ". Import the reviewed contribution when ready." : ". Source import requires an explicit --allow-edit path at startup."));
    } catch (error) { if (current === generation) { get("dispatch").disabled = false; show(error.message); } }
    finally { get("workflow").disabled = false; }
});
function showIntegratedResult({ workspace, replacedPaths, integratedRevision, artifactSha256 }) {
    const summary = ["Changed files: " + replacedPaths.join(", "), "Restored workspace: " + workspace, "Integrated revision " + integratedRevision];
    if (artifactSha256) summary.push("Contribution artifact SHA-256 " + artifactSha256);
    get("import-result").textContent = summary.join(". ") + ".";
}
function showPublicationState(state) {
    const message = {
        "unsubmitted": "Assisted evidence has not been submitted for publication.",
        "pending": "Assisted evidence is staged. Retry publication to finish sending it to ChatLedger.",
        "published": "Assisted evidence and graph were published to ChatLedger."
    }[state];
    get("publication-state").hidden = !message;
    get("publication-state").textContent = message ?? "";
}
async function recover(latest) {
    const current = ++generation;
    token = get("token").value.trim() || token; get("token").value = "";
    try {
        const selected=latest ? await send("latest",{}) :
            {runId:get("resume-run").value.trim(),packetSha256:get("resume-packet").value.trim()};
        const {runId:resumedRun,packetSha256}=selected;
        if (!resumedRun) {if(generation===current) show("No saved assisted run for this workspace.");return;}
        const restored = await send("recover",{runId:resumedRun,packetSha256});
        if (current !== generation) return;
        continuation=undefined; resetReview(); draft={packetSha256}; runId=resumedRun;
        get("resume-run").value=resumedRun;get("resume-packet").value=packetSha256;
        get("export-source").textContent=restored.sourceRevision;
        get("export-packet").textContent=packetSha256;
        get("export-proposal").textContent=restored.proposalSha256;
        showNavigation(restored.navigation);
        get("review-area").hidden = get("assisted").hidden = false;
        get("packet").hidden = get("review").hidden = true;
        get("context").hidden=true;
        get("dispatch").disabled = true;
        get("bundle").disabled = !restored.handoffAvailable;
        get("import-form").hidden = restored.status !== "dispatched" || restored.importExpired;
        get("publish").hidden = !restored.publicationEnabled;
        get("save-checkpoint").hidden = !restored.checkpointEnabled;
        get("operator-report").hidden = !restored.operatorVerification;
        get("operator-outcome").value=restored.operatorOutcome??"";
        get("operator-outcome").disabled=Boolean(restored.operatorOutcome);
        get("continue-source").hidden = !restored.continuationEnabled;
        show(restored.status === "import-ambiguous" ? "The import was interrupted. Start a new approved run." :
            restored.status === "dispatched" && restored.importExpired ? "The import authorization expired. Start a new review and approval." :
                "Recovered assisted run: " + restored.status);
        if (restored.workspace) showIntegratedResult(restored);
        showPublicationState(restored.publicationState);
    } catch(error) {if(current===generation) show(error.message);}
}
get("recover-form").addEventListener("submit",event=>{event.preventDefault();void recover(false);});
get("resume-latest").addEventListener("click",()=>void recover(true));
get("import-form").addEventListener("submit", async event => {
    event.preventDefault();
    const current = generation;
    try {
        const file = get("replacement").files[0];
        if (!file || file.size > 120*1024) throw new Error("Choose a replacement manifest under 120 KiB.");
        const receipt = await send("import", {packetSha256:draft.packetSha256,runId,replacement:JSON.parse(await file.text()),
            expectedReplacementSha256:get("replacement-hash").value,surface:get("surface").value});
        if (current !== generation) return;
        get("import-form").hidden = true;
        get("publish").hidden = !receipt.publicationEnabled;
        get("save-checkpoint").hidden = !receipt.checkpointEnabled;
        get("operator-report").hidden = !receipt.operatorVerification;
        get("continue-source").hidden = !receipt.continuationEnabled;
        showIntegratedResult({workspace:receipt.workspace,replacedPaths:receipt.replacedPaths,
            integratedRevision:receipt.sha256,artifactSha256:receipt.handoff.artifactSha256});
        if (receipt.acceptance) {
            get("import-result").textContent += "\n" + receipt.acceptance.checks.map(c => (c.passed ? "PASS " : "FAIL ") + c.path + " · " + c.key).join("\n");
            show("Contribution integrated. Fixed catalog acceptance " + (receipt.acceptance.passed ? "passed." : "failed."));
        } else show("Contribution integrated. Acceptance testing is pending.");
    } catch (error) { if (current === generation) show(error.message); }
});
get("continue-source").addEventListener("click",()=>{
    continuation={runId,packetSha256:draft.packetSha256};
    get("requirement").value=get("criteria").value="";
    get("requirement").focus();
    show("Enter the next requirement. The planner will use the reviewed integrated files and refresh project context.");
});
get("bundle").addEventListener("click", async () => {
    const current = generation;
    try {
        if (runId && !proposal) {
            const bundle = await send("handoff", {runId,packetSha256:draft.packetSha256});
            if (generation === current) download(bundle,"framer-dispatched-review.json");
            return;
        }
        const packet = await send("packet", {packetSha256:draft.packetSha256});
        if (generation !== current) return;
        download({review:{schemaVersion:1, packet, proposal}, approval}, "framer-assisted-review.json");
    } catch (error) { if (generation === current) show(error.message); }
});
get("publish").addEventListener("click", async () => {
    const current = generation;
    const operatorOutcome=get("operator-report").hidden?undefined:get("operator-outcome").value;
    if (operatorOutcome==="") {show("Select the result from your operator-run tests.");return;}
    get("publish").disabled = true;
    try {
        const saved = await send("publish",{runId,packetSha256:draft.packetSha256,...(operatorOutcome?{operatorOutcome}:{})});
        if (generation === current) {
            if (operatorOutcome) {get("continue-source").hidden=operatorOutcome!=="completed";get("operator-outcome").disabled=true;}
            if (saved.continuationEnabled) get("continue-source").hidden=false;
            get("save-checkpoint").hidden=true;
            showPublicationState("published");
            show("Published assisted evidence for " + saved.runId + ". Graph selection " + saved.selectionId);
        }
    } catch (error) { if (generation === current) show(error.message); }
    finally {get("publish").disabled = false;}
});
get("save-checkpoint").addEventListener("click",async()=>{
    const current=generation;
    try {
        await send("checkpoint",{runId,packetSha256:draft.packetSha256});
        if(generation===current) show("Project checkpoint saved. You can publish the assisted evidence.");
    } catch(error) {if(generation===current) show(error.message);}
});`;

const hash = (value: string) => createHash('sha256').update(value).digest();
const credential = /^[A-Za-z0-9_-]{43,128}$/;
const digest = /^[a-f0-9]{64}$/;

async function input(req: http.IncomingMessage) {
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 2 || length > 128 * 1024 ||
        req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding']) {
        throw new Error('Invalid body.');
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const part of req) {
        bytes += part.length;
        if (bytes > length) throw new Error('Invalid body.');
        chunks.push(part);
    }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid body.');
    return value as Record<string, unknown>;
}

type PlanNavigation = { chatLedgerOrigin?: string; fixtureControlOrigin?: string; approvedPaths?: string[]; protectedPaths?: string[];
    acceptanceJson?: string; publication?: {project:string;task:string;repository:string}; operatorVerification?: boolean;
    initialRequirement?: string };

function loopbackOrigin(value: string | undefined) {
    if (value === undefined) return undefined;
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
    if (!match || match[0] !== value || Number(match[1]) > 65535) {
        throw new Error('Navigation origins must be explicit HTTP IPv4 loopback addresses with a port.');
    }
    return `http://127.0.0.1:${match[1]}`;
}

export function planControlServer(session: PlanSession, token: string, navigation: PlanNavigation = {}) {
    if (!credential.test(token)) throw new Error('Set a random FRAMER_PLAN_CONTROL_TOKEN of at least 43 base64url characters.');
    const initialRequirement = navigation.initialRequirement;
    if (initialRequirement !== undefined &&
        (typeof initialRequirement !== 'string' || !initialRequirement.trim() || initialRequirement.length > 2048)) {
        throw new Error('Invalid initial workspace requirement.');
    }
    let page = session.durable ? html.replace('data-preview="false"','data-preview="true"') : html;
    if (initialRequirement !== undefined) {
        page = page.replace('id="load-workspace-requirement" hidden','id="load-workspace-requirement"');
    }
    const chatLedger = loopbackOrigin(navigation.chatLedgerOrigin);
    const fixture = loopbackOrigin(navigation.fixtureControlOrigin);
    const links = {
        projects: chatLedger && `${chatLedger}/framer/control`,
        graph: chatLedger && `${chatLedger}/framer/graph`,
        fixture: fixture && `${fixture}/`,
    };
    const expected = hash(token);
    type Imported = ReturnType<typeof importAssistedContribution> & {
        acceptance?:ReturnType<typeof runDataAcceptance>; launchingBaseline?:ReturnType<typeof runDataAcceptance>;
        integrated?:ReturnType<typeof captureSources>; graph?:ReturnType<typeof repositoryGraph>;
    };
    let reportWorkspace: {runId:string;packetSha256:string;workspace:string;revision:string}|undefined;
    function restoreResult(result: Imported, rematerialize=true) {
        const {integrated,graph,...receipt}=result;
        return {...receipt,...(integrated&&rematerialize?{workspace:restoreSources(integrated,receipt.sha256).workspace}:{}),
            publicationEnabled:Boolean(navigation.publication && graph && receipt.handoff.artifactSha256)};
    }
    async function publishDurable(runId:string,packetSha256:string,operatorOutcome:unknown) {
        const p=navigation.publication!;
        const {receipt}=session.recoverAssisted<Imported>(runId,packetSha256);
        if (!receipt?.graph||!receipt.handoff.artifactSha256) throw new Error('Verified import is required.');
        return session.withDurablePublication(runId,packetSha256,async(journal,scope,worker)=>{
            const revision=scope.sourceRevision;
            let state=journal.recover(scope,revision,worker);
            if (!state.publicationPayloads) {
                if (navigation.operatorVerification && (operatorOutcome!=='completed' && operatorOutcome!=='failed')) {
                    throw new Error('An explicit operator result is required.');
                }
                const current=await readProjectRevision(p.project);
                // Only a previously saved exact revision is eligible in this preview.
                await readProjectRevision(p.project,current.revision);
                if (navigation.operatorVerification && (!reportWorkspace || reportWorkspace.runId!==runId ||
                    reportWorkspace.packetSha256!==packetSha256 ||
                    !session.hasIntegratedRevision(reportWorkspace.workspace,reportWorkspace.revision))) {
                    throw new Error('The integrated source is stale. Recover the reviewed workspace before reporting.');
                }
                journal.confirmPublication(scope,revision,worker,{taskId:p.task,repositoryId:p.repository},{
                    checkpoint:session.storePublication(current),
                    observation:session.storePublication(receipt.graph),
                    evidence:session.storePublication({runId,outcome:navigation.operatorVerification ? operatorOutcome :
                        receipt.acceptance?.passed?'completed':'failed',
                        checkpointRevision:current.revision,artifactSha256:receipt.handoff.artifactSha256}),
                });
                state=journal.recover(scope,revision,worker);
            }
            if (state.publicationTarget?.taskId!==p.task||state.publicationTarget?.repositoryId!==p.repository) {
                throw new Error('Assisted publication target is stale.');
            }
            const payload=state.publicationPayloads!;
            const evidence=session.readPublication<Parameters<typeof publishRunEvidence>[2]>(payload.evidence);
            if (operatorOutcome!==undefined&&operatorOutcome!==evidence.outcome) {
                throw new Error('The operator verification result has changed.');
            }
            const checkpoint=session.readPublication<{revision:string}>(payload.checkpoint);
            const confirm=await readProjectRevision(p.project,checkpoint.revision);
            journal.recordPublication(scope,revision,worker,'checkpoint',payload.checkpoint,session.storePublication(confirm));
            const graph=state.publicationReceipts.observation ?
                session.readPublication<Awaited<ReturnType<typeof publishRepositoryGraph>>>(state.publicationReceipts.observation) :
                await publishRepositoryGraph(p.project,p.repository,session.readPublication(payload.observation));
            journal.recordPublication(scope,revision,worker,'observation',payload.observation,session.storePublication(graph));
            if (!state.publicationReceipts.evidence) {
                const saved=await publishRunEvidence(p.project,p.task,evidence,'assisted-user-reported');
                journal.recordPublication(scope,revision,worker,'evidence',payload.evidence,session.storePublication(saved));
            }
            return {runId,selectionId:graph.selectionId,continuationEnabled:evidence.outcome==='completed'};
        });
    }
    let ready: {runId:string;packetSha256:string;graph:ReturnType<typeof repositoryGraph>;artifactSha256:string;
        passed?:boolean;reported?:'completed'|'failed';checkpoint?:string;pending?:Promise<{runId:string;selectionId:string}>} | undefined;
    let continuation: {runId:string;packetSha256:string;workspace:string;sourceRevision:string} | undefined;
    let recordContinuation: typeof continuation;
    return http.createServer({ requestTimeout: 6000, headersTimeout: 4000, keepAliveTimeout: 1000 }, (req, res) => {
        const host = `127.0.0.1:${req.socket.localPort}`;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
        const send = (code: number, value: unknown) => {
            const body = JSON.stringify(value);
            if (Buffer.byteLength(body) > 8 * 1024 * 1024) { res.writeHead(413).end(); return; }
            res.writeHead(code, { 'Content-Type': 'application/json' }).end(body);
        };
        if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host ||
            (req.headers.origin && req.headers.origin !== 'http://' + host)) {
            req.resume(); send(403, { error: 'Direct local access required.' }); return;
        }
        if (req.method === 'GET' && (req.url === '/' || req.url === '/ui.js')) {
            res.writeHead(200, { 'Content-Type': req.url === '/' ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8' })
                .end(req.url === '/' ? page : script);
            return;
        }
        const auth = req.headersDistinct.authorization;
        const supplied = auth?.length === 1 ? /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(auth[0])?.[1] : undefined;
        if (!supplied || !timingSafeEqual(hash(supplied), expected)) {
            req.resume(); send(401, { error: 'Authentication required.' }); return;
        }
        void (async () => {
            if (req.method !== 'POST') { req.resume(); send(404, { error: 'Unknown plan endpoint.' }); return; }
            const body = await input(req);
            const keys = Object.keys(body);
            if (req.url === '/api/initial-requirement' && keys.length === 0 && initialRequirement !== undefined) {
                send(200, {requirement: initialRequirement}); return;
            }
            if(req.url==='/api/latest' && session.durable && keys.length===0) {
                send(200,session.latestAssisted()??{});return;
            }
            if (req.url === '/api/intake' && typeof body.requirement === 'string' && Array.isArray(body.criteria) &&
                keys.every(key=>['requirement','criteria','continueFrom','workflowMode'].includes(key))) {
                const requested=body.continueFrom as {runId?:unknown;packetSha256?:unknown}|undefined;
                if ('continueFrom' in body && (!requested || Object.keys(requested).length!==2 ||
                    typeof requested.runId!=='string'||typeof requested.packetSha256!=='string'||
                    (!session.durable&&(!continuation||requested.runId!==continuation.runId||requested.packetSha256!==continuation.packetSha256)))) {
                    throw new Error('The assisted continuation is stale.');
                }
                if (session.durable&&requested&&navigation.publication) {
                    const state=session.recoverAssisted<Imported>(String(requested.runId),String(requested.packetSha256));
                    if (!state.publicationReceipts.evidence||!state.continuationEnabled) {
                        throw new Error('Publish a successful assisted result before continuing.');
                    }
                }
                const next=await session.intake(body.requirement,body.criteria,requested&&session.durable?
                    {runId:requested.runId as string,packetSha256:requested.packetSha256 as string}:requested?continuation:undefined,
                    'workflowMode' in body?{mode:body.workflowMode,editablePaths:navigation.approvedPaths??[]}:undefined);
                ready = undefined;
                continuation = undefined;
                recordContinuation = undefined;
                reportWorkspace = undefined;
                send(200, { ...next, navigation: links }); return;
            }
            const {packetSha256, proposalSha256, mode} = body;
            if (typeof packetSha256 === 'string' && digest.test(packetSha256)) {
                if (req.url==='/api/handoff' && session.durable && keys.length===2 && typeof body.runId==='string') {
                    send(200,session.recoverHandoff(body.runId,packetSha256));return;
                }
                if (req.url==='/api/recover' && session.durable && keys.length===2 && typeof body.runId==='string') {
                    const result=session.recoverAssisted<Imported>(body.runId,packetSha256);
                    const receipt=result.receipt&&restoreResult(result.receipt);
                    if(receipt) reportWorkspace={runId:body.runId,packetSha256,workspace:receipt.workspace,revision:receipt.sha256};
                    const outcome=result.publicationPayloads
                        ? session.readPublication<{outcome:string}>(result.publicationPayloads.evidence).outcome : undefined;
                    const publicationState = receipt?.publicationEnabled ?
                        !result.publicationPayloads ? 'unsubmitted' :
                            result.pendingPublication === null && result.publicationReceipts.evidence ? 'published' : 'pending'
                        : undefined;
                    send(200,{status:result.status,workspace:receipt?.workspace,publicationEnabled:receipt?.publicationEnabled,
                        replacedPaths:receipt?.replacedPaths,integratedRevision:receipt?.sha256,
                        artifactSha256:receipt?.handoff.artifactSha256,publicationState,
                        sourceRevision:result.sourceRevision,proposalSha256:result.proposalSha256,
                        importExpired:result.importExpired,handoffAvailable:result.status==='dispatched'&&result.handoffAvailable,
                        operatorVerification:Boolean(receipt?.publicationEnabled&&navigation.operatorVerification),operatorOutcome:outcome,
                        checkpointEnabled:Boolean(receipt?.publicationEnabled&&!result.publicationPayloads),
                        continuationEnabled:result.continuationEnabled&&
                            (!navigation.publication||Boolean(result.publicationReceipts.evidence)),navigation:links});return;
                }
                if (req.url==='/api/checkpoint' && session.durable && keys.length===2 && typeof body.runId==='string' && navigation.publication) {
                    const run=session.recoverAssisted<Imported>(body.runId,packetSha256);
                    if(!run.receipt?.graph||run.publicationPayloads) throw new Error('This run cannot save a new checkpoint.');
                    send(200,{revision:await captureProjectCheckpoint(navigation.publication.project)});return;
                }
                if (req.url==='/api/publish' && session.durable &&
                    (keys.length===2||(keys.length===3&&navigation.operatorVerification&&'operatorOutcome'in body)) &&
                    typeof body.runId==='string' && navigation.publication) {
                    send(200,await publishDurable(body.runId,packetSha256,body.operatorOutcome));return;
                }
                if (req.url === '/api/publish' && keys.length === (navigation.operatorVerification?3:2) && ready && ready.runId === body.runId &&
                    ready.packetSha256 === packetSha256 && navigation.publication) {
                    session.packet(packetSha256);
                    const record = ready;
                    const p = navigation.publication;
                    const reported=body.operatorOutcome;
                    if (navigation.operatorVerification && reported!=='completed' && reported!=='failed') {
                        throw new Error('An explicit operator result is required.');
                    }
                    if (navigation.operatorVerification && (!recordContinuation ||
                        recordContinuation.runId!==record.runId ||
                        !session.hasIntegratedRevision(recordContinuation.workspace,recordContinuation.sourceRevision))) {
                        throw new Error('The integrated source is stale.');
                    }
                    const outcome=navigation.operatorVerification ? reported as 'completed'|'failed' : record.passed?'completed':'failed';
                    if (record.reported && record.reported!==outcome) throw new Error('The operator verification result has changed.');
                    record.reported=outcome;
                    record.pending ??= (async () => {
                        record.checkpoint ??= await captureProjectCheckpoint(p.project);
                        const graph = await publishRepositoryGraph(p.project,p.repository,record.graph);
                        await publishRunEvidence(p.project,p.task,{runId:record.runId, outcome,
                            checkpointRevision:record.checkpoint, artifactSha256:record.artifactSha256},'assisted-user-reported');
                        return {runId:record.runId,selectionId:graph.selectionId};
                    })().catch(error => {record.pending=undefined;throw error;});
                    const published=await record.pending;
                    if (navigation.operatorVerification && outcome==='completed' && ready===record && recordContinuation?.runId===record.runId) {
                        continuation=recordContinuation;
                    }
                    send(200,published); return;
                }
                if (req.url === '/api/dispatch' && keys.length === 3 && typeof proposalSha256 === 'string' && 'approval' in body) {
                    send(200, { ...await session.dispatch(packetSha256, proposalSha256, body.approval), importEnabled: Boolean(navigation.approvedPaths?.length) }); return;
                }
                if (req.url === '/api/import' && keys.length === 5 && typeof body.runId === 'string' &&
                    typeof body.expectedReplacementSha256 === 'string' && digest.test(body.expectedReplacementSha256) &&
                    ['codex','antigravity','claude-code'].includes(String(body.surface)) && navigation.approvedPaths?.length) {
                    let materialized=false;
                    const result = await session.withAssistedImport<Imported>(body.runId, packetSha256, scope => {
                        const baseline=navigation.acceptanceJson ? runDataAcceptance(scope.base,navigation.acceptanceJson,navigation.approvedPaths!) : undefined;
                        const receipt=importAssistedContribution({ ...scope, approvedPaths: navigation.approvedPaths!, protectedPaths: navigation.protectedPaths ?? [] },
                            {replacement: body.replacement, expectedReplacementSha256: body.expectedReplacementSha256 as string,
                            surface: body.surface as 'codex'|'antigravity'|'claude-code', reportedOutcome:'completed'});
                        const acceptance=navigation.acceptanceJson ? runDataAcceptance(receipt.workspace,navigation.acceptanceJson,navigation.approvedPaths!) : undefined;
                        const graph=navigation.publication&&(acceptance||navigation.operatorVerification) ? repositoryGraph(receipt.workspace,{depth:4,limit:60,direction:'outgoing',
                            catalogPaths:[...new Set((acceptance?.checks??[]).map(check=>check.path))]}) : undefined;
                        const integrated=session.durable ? captureSources(receipt.workspace,scope.base.files.map(file=>file.path)) : undefined;
                        materialized=true;
                        return {...receipt,...(acceptance?{acceptance}:{}),...(baseline?{launchingBaseline:baseline}:{}),
                            ...(graph?{graph}:{}),...(integrated?{integrated}:{})};
                    },body);
                    if (!session.durable&&navigation.publication && result.graph && result.handoff.artifactSha256) {
                        ready = {runId:body.runId,packetSha256,artifactSha256:result.handoff.artifactSha256,
                            passed:result.acceptance?.passed,graph:result.graph};
                    }
                    if (!session.durable && result.acceptance?.passed!==false) {
                        recordContinuation={runId:body.runId,packetSha256,workspace:result.workspace,sourceRevision:result.sha256};
                        if (!navigation.operatorVerification) continuation=recordContinuation;
                    }
                    const response=restoreResult(result,!materialized);
                    if(session.durable) reportWorkspace={runId:body.runId,packetSha256,workspace:response.workspace,revision:response.sha256};
                    send(200,{...response,operatorVerification:Boolean(navigation.operatorVerification),
                        checkpointEnabled:session.durable&&response.publicationEnabled,
                        continuationEnabled:continuation?.runId===body.runId||
                            (session.durable&&!navigation.publication&&result.acceptance?.passed===true)}); return;
                }
                if (req.url === '/api/packet' && keys.length === 1) { send(200, session.packet(packetSha256)); return; }
                if (req.url === '/api/review' && keys.length === 2 && 'proposal' in body) {
                    send(200, session.review(packetSha256, body.proposal)); return;
                }
                if (req.url === '/api/approve' && keys.length === 3 && typeof proposalSha256 === 'string' &&
                    digest.test(proposalSha256) && (mode === 'assisted' || mode === 'fixture')) {
                    send(200, await session.approve(packetSha256, proposalSha256, mode)); return;
                }
            }
            send(400, { error: 'Invalid plan request.' });
        })().catch((error: unknown) => {
            req.resume();
            const stale = error instanceof Error && /stale|changed|current proposal/.test(error.message);
            send(stale ? 409 : 400, { error: stale ? 'Plan review is stale.' : 'Plan request rejected.' });
        });
    });
}
