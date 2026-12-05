'use strict';

const page = String.raw`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Framer workspaces</title>
<script src="/ui.js" defer></script>
<body><main>
<h1>Framer workspaces</h1>
<form id="unlock-form">
  <label>Local workspace token <input id="token" type="password" autocomplete="off" required minlength="43" maxlength="128"></label>
  <button>Unlock workspaces</button>
</form>
<p id="status" role="status" aria-live="polite">Unlock to open a workspace.</p>
<section id="active" hidden aria-labelledby="active-title">
  <h2 id="active-title">Open workspace</h2>
  <p id="active-name"></p>
  <nav aria-label="Workspace views"><ul>
    <li><a id="planner" target="_blank" rel="noreferrer noopener">Open development planner</a></li>
    <li><a id="projects" target="_blank" rel="noreferrer noopener">Open ChatLedger project history</a></li>
    <li><a id="graph" target="_blank" rel="noreferrer noopener">Open ChatLedger relationship graph</a></li>
  </ul></nav>
  <p>The development planner accepts the same Framer token. ChatLedger uses a separate token.</p>
  <button type="button" id="copy-token">Copy planner token</button>
  <label id="planner-token-fallback" hidden>Planner token <input id="planner-token" type="password" readonly autocomplete="off"></label>
  <button type="button" id="copy-ledger-token">Copy ChatLedger token</button>
  <label id="ledger-token-fallback" hidden>ChatLedger token <input id="ledger-token" type="password" readonly autocomplete="off"></label>
  <button type="button" id="stop">Close workspace</button>
</section>
<section id="selection" hidden aria-labelledby="resume-title">
  <h2 id="resume-title">Resume a workspace</h2>
  <p id="empty" hidden>No saved workspaces yet.</p>
  <form id="resume-form" hidden>
    <label>Saved workspace <select id="profile" required></select></label>
    <button>Resume workspace</button>
    <p id="profile-scope"></p>
  </form>
  <h2>Open a repository</h2>
  <form id="suggest-form">
    <p><label>Repository folder <input id="repository" maxlength="512" required spellcheck="false" placeholder="C:\Projects\my-repository"></label></p>
    <p><label>Workspace name <input id="name" maxlength="120" required></label></p>
    <p><label>Development requirement <textarea id="requirement" maxlength="2048" rows="4" required></textarea></label></p>
    <button>Suggest source files</button>
  </form>
  <section id="approval" hidden aria-labelledby="approval-title">
    <h3 id="approval-title">Approve source scope</h3>
    <p>Choose files Framer may include in the packet. Mark each file that the contribution may replace. Leave acceptance tests read-only.</p>
    <p id="omitted" hidden>The search is bounded. Add any missing path below.</p>
    <form id="add-form">
      <label>Additional repository-relative file <input id="manual-path" maxlength="512" required spellcheck="false" placeholder="src/example.ts"></label>
      <button>Add file for review</button>
    </form>
    <ul id="suggestions"></ul>
    <p id="scope-count" role="status"></p>
    <button type="button" id="start" disabled>Open workspace with approved scope</button>
  </section>
</section>
</main></body></html>`;

const script = String.raw`"use strict";
const get = id => document.getElementById(id);
const show = text => { get("status").textContent = text; };
const credential = /^[A-Za-z0-9_-]{43,128}$/;
let token, active, approvedInput, busy = false;
let profiles = [];
const choices = new Map();

async function request(route, body) {
    const response = await fetch("/api/" + route, {
        method: "POST", headers: {
            "Content-Type": "application/json",
            ...(route === "unlock" ? {} : {Authorization: "Bearer " + token})
        },
        body: JSON.stringify(body), redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(route === "start" || route === "stop" ? 120000 : 15000)
    });
    if ([401, 403].includes(response.status)) throw new Error("Access denied. Unlock the workspace with the current local launcher token.");
    if (response.status === 409) throw new Error("The workspace state changed. Reopen the chooser or unlock it again to refresh.");
    if (!response.ok) {
        const guidance = {
            suggest: "Could not suggest files. Check that the folder is an accessible local repository.",
            start: "Could not open the workspace. Check the approved files and the local launcher output, then unlock again to refresh.",
            stop: "Could not close the workspace. Check the local launcher output before starting another workspace.",
            "ledger-access": "Could not get the ChatLedger token. Confirm that the workspace is open and try again."
        };
        throw new Error(guidance[route] || "Could not load workspaces. Check that the local launcher is still running.");
    }
    return response.json();
}
async function perform(message, action) {
    if (busy) return;
    busy = true;
    for (const id of ["unlock-form", "resume-form", "suggest-form", "add-form", "approval", "active"]) get(id).inert = true;
    show(message);
    try {
        await action();
    } catch (error) {
        show(error.name === "TimeoutError" || error instanceof TypeError ?
            "The launcher did not respond. Unlock again to refresh the open workspace before retrying." : error.message);
    } finally {
        busy = false;
        for (const id of ["unlock-form", "resume-form", "suggest-form", "add-form", "approval", "active"]) get(id).inert = false;
    }
}
function localLink(raw, pathname) {
    if (typeof raw !== "string") return;
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})(\/[a-z/]*)$/.exec(raw);
    if (match && Number(match[1]) <= 65535 && match[2] === pathname && match[0] === raw) return raw;
}
function updateActive(value) {
    active = value;
    get("active").hidden = !active;
    get("selection").hidden = Boolean(active);
    for (const [id, label] of [["planner-token", "planner-token-fallback"], ["ledger-token", "ledger-token-fallback"]]) {
        get(id).value = "";
        get(label).hidden = true;
    }
    if (!active) return;
    const selected = profiles.find(profile => profile.id === value.id);
    get("active-name").textContent = selected ? selected.name : "Local assisted workspace";
    for (const [id, pathname] of [["planner", "/"], ["projects", "/framer/control"], ["graph", "/framer/graph"]]) {
        const link = get(id);
        const href = localLink(value[id], pathname);
        if (href) link.href = href;
        else link.removeAttribute("href");
        link.closest("li").hidden = !href;
    }
}
function showSavedScope() {
    const selected = profiles.find(profile => profile.id === get("profile").value);
    if (!selected) {
        get("profile-scope").textContent = "";
        return;
    }
    const read = selected.sources.join(", ");
    const editable = selected.editable.join(", ");
    get("profile-scope").textContent = selected.repository + " · Selected files: " + read + " · Editable: " + editable;
}
async function loadProfiles() {
    const result = await request("profiles", {});
    const selection = get("profile").value;
    profiles = result.profiles;
    get("profile").replaceChildren(...profiles.map(profile => {
        const option = document.createElement("option");
        option.value = profile.id;
        option.textContent = profile.name;
        return option;
    }));
    if (profiles.some(profile => profile.id === selection)) get("profile").value = selection;
    get("empty").hidden = profiles.length > 0;
    get("resume-form").hidden = profiles.length === 0;
    showSavedScope();
    updateActive(result.active);
}
function resetApproval() {
    choices.clear();
    approvedInput = undefined;
    get("suggestions").replaceChildren();
    get("approval").hidden = true;
    get("manual-path").value = "";
    updateChoices();
}
function updateChoices() {
    const rows = [...choices.values()];
    const sources = rows.filter(row => row.read.checked).map(row => row.path);
    const editable = rows.filter(row => row.read.checked && row.edit.checked).map(row => row.path);
    get("scope-count").textContent = sources.length + " selected · " + editable.length + " editable";
    get("start").disabled = !approvedInput || !sources.length || !editable.length;
    return {sources, editable};
}
function addChoice(path, reason) {
    const key = path.toUpperCase().normalize("NFC");
    if (choices.has(key) || choices.size >= 64) return false;
    const item = document.createElement("li");
    const label = document.createElement("strong");
    label.textContent = path;
    const details = document.createElement("p");
    details.textContent = reason;
    const controls = [["Include in packet", "read"], ["Allow replacement", "edit"]];
    const entry = {path};
    item.append(label, details);
    for (const [caption, id] of controls) {
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.setAttribute("aria-label", caption + " " + path);
        const field = document.createElement("label");
        field.append(checkbox, " " + caption + " ");
        item.append(field);
        entry[id] = checkbox;
    }
    entry.edit.disabled = true;
    entry.read.addEventListener("change", () => {
        entry.edit.disabled = !entry.read.checked;
        if (!entry.read.checked) entry.edit.checked = false;
        updateChoices();
    });
    entry.edit.addEventListener("change", updateChoices);
    choices.set(key, entry);
    get("suggestions").append(item);
    return true;
}

get("unlock-form").addEventListener("submit", event => {
    event.preventDefault();
    const value = get("token").value.trim();
    get("token").value = "";
    void perform("Loading local workspaces…", async () => {
        if (!credential.test(value)) throw new Error("Enter the current local launcher token.");
        token = value;
        updateActive();
        get("selection").hidden = true;
        await loadProfiles();
        show(active ? "A workspace is open." : "Choose a saved workspace or open a repository.");
    });
});
get("profile").addEventListener("change", showSavedScope);
get("resume-form").addEventListener("submit", event => {
    event.preventDefault();
    void perform("Opening saved workspace…", async () => {
        updateActive(await request("start", {id: get("profile").value}));
        show("Workspace open. Use the planner to resume the latest assisted run.");
    });
});
get("suggest-form").addEventListener("input", resetApproval);
get("suggest-form").addEventListener("submit", event => {
    event.preventDefault();
    void perform("Finding relevant source files…", async () => {
        resetApproval();
        const repository = get("repository").value.trim();
        const name = get("name").value.trim();
        const requirement = get("requirement").value.trim();
        if (!repository || !name || !requirement) throw new Error("Enter a repository folder, workspace name, and requirement.");
        const suggestions = await request("suggest", {repository, requirement});
        approvedInput = {repository, name, requirement};
        for (const file of suggestions.files) addChoice(file.path, file.reason);
        get("approval").hidden = false;
        get("omitted").hidden = !suggestions.omitted;
        updateChoices();
        show(choices.size ? "Review and approve the suggested files." : "No matching files found. Add the files you want to review.");
    });
});
get("add-form").addEventListener("submit", event => {
    event.preventDefault();
    if (busy || !approvedInput) return;
    const path = get("manual-path").value.trim().replaceAll("\\", "/");
    if (!path || path.startsWith("/") || /[<>:"|?*]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
        show("Enter a file path relative to the selected repository.");
        return;
    }
    if (!addChoice(path, "Added for your review.")) {
        show("This file is listed already or the 64-file limit has been reached.");
        return;
    }
    get("manual-path").value = "";
    updateChoices();
});
get("start").addEventListener("click", () => {
    const scope = updateChoices();
    if (!approvedInput || !scope.sources.length || !scope.editable.length) return;
    void perform("Opening workspace with the approved source scope…", async () => {
        const result = await request("start", {...approvedInput, ...scope});
        const {name, repository} = approvedInput;
        profiles = [...profiles, {id: result.id, name, repository, ...scope}];
        updateActive(result);
        resetApproval();
        get("suggest-form").reset();
        show("Workspace open. Copy the planner token, then load your requirement in the development planner.");
    });
});
async function copyToClipboard(value, input, fallback, done, selection) {
    const field = get(input);
    field.value = "";
    get(fallback).hidden = true;
    try {
        await navigator.clipboard.writeText(value);
        if (active === selection) show(done);
    } catch {
        if (active !== selection) return;
        get(fallback).hidden = false;
        field.value = value;
        field.focus();
        field.select();
        show("Clipboard unavailable. Copy the selected field.");
    }
}
get("copy-token").addEventListener("click", () => {
    if (active) void copyToClipboard(token, "planner-token", "planner-token-fallback",
        "Planner token copied. Paste it into the development planner.", active);
});
get("copy-ledger-token").addEventListener("click", async () => {
    if (!active || busy) return;
    const selection = active;
    get("copy-ledger-token").disabled = true;
    try {
        const result = await request("ledger-access", {});
        if (active !== selection) return;
        if (!credential.test(result.token)) throw new Error("The launcher did not return a valid ChatLedger token.");
        await copyToClipboard(result.token, "ledger-token", "ledger-token-fallback",
            "ChatLedger token copied. Paste it into the project or graph view.", selection);
    } catch (error) {
        if (active === selection) show(error.message);
    } finally {
        get("copy-ledger-token").disabled = false;
    }
});
get("stop").addEventListener("click", () => {
    void perform("Closing the local workspace…", async () => {
        await request("stop", {});
        await loadProfiles();
        show("Workspace closed. Its saved history is ready to resume.");
    });
});
const code = location.hash.slice(1);
if (location.hash) history.replaceState(null, "", location.pathname + location.search);
if (/^[A-Za-z0-9_-]{43}$/.test(code)) {
    void perform("Unlocking local workspaces…", async () => {
        const result = await request("unlock", {code});
        if (!credential.test(result.token)) throw new Error("The launcher did not return a valid token.");
        token = result.token;
        await loadProfiles();
        show(active ? "A workspace is open." : "Choose a saved workspace or open a repository.");
    });
}
`;

module.exports = {page, script};
