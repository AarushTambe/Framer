import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FixtureWorker } from './fixture-worker';

const tokenFormat = /^[A-Za-z0-9_-]{43,128}$/;
const hash = (value: string) => createHash('sha256').update(value).digest();

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Framer fixture control</title><script src="/ui.js" defer></script>
<main><h1>Fixture control</h1><p>Deterministic fixture · Managed coding agents unavailable</p>
<form id="login"><label>Fixture access token <input id="token" type="password" autocomplete="off" required></label>
<button>Connect</button></form><p id="status" role="status">Connect to inspect this fixture.</p>
<button id="refresh" type="button" disabled>Refresh status</button>
<button id="cancel" type="button" disabled>Request cancellation</button>
<button id="leave" type="button" disabled>Disconnect</button></main></html>`;

const script = `"use strict";
const get = id => document.getElementById(id);
let token = "", requestId, session = 0;
function leave() {
    token = ""; requestId = undefined; session++;
    for (const id of ["refresh", "cancel", "leave"]) get(id).disabled = true;
}
async function call(cancel = false) {
    const current = ++session;
    const status = get("status");
    status.textContent = cancel ? "Requesting cancellation…" : "Loading fixture…";
    get("cancel").disabled = get("refresh").disabled = true;
    try {
        if (cancel) requestId ??= crypto.randomUUID();
        const response = await fetch(cancel ? "/api/cancel" : "/api/state", {
            method: cancel ? "POST" : "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
            headers: { Authorization: "Bearer " + token, ...(cancel ? {"Content-Type": "application/json"} : {}) },
            body: cancel ? JSON.stringify({ requestId }) : undefined,
        });
        if (session !== current) return;
        if (response.status === 401 || response.status === 403) {
            leave(); status.textContent = "Access denied."; return;
        }
        if (!response.ok) throw new Error();
        const state = await response.json();
        if (session !== current) return;
        status.textContent = "Fixture " + state.status + " · " + state.cursor + " committed steps · Cancellation " + state.cancellation;
        get("cancel").disabled = state.terminal || state.cancellation !== "none";
        get("refresh").disabled = false;
    } catch {
        if (session !== current) return;
        status.textContent = "Fixture request failed. Refresh to check its recorded state.";
        get("refresh").disabled = false;
        if (cancel) get("cancel").disabled = false;
    }
}
get("login").addEventListener("submit", e => {
    e.preventDefault(); leave();
    token = get("token").value.trim(); get("token").value = "";
    get("leave").disabled = false; void call();
});
get("leave").addEventListener("click", () => { leave(); get("status").textContent = "Disconnected."; });
get("refresh").addEventListener("click", () => void call());
get("cancel").addEventListener("click", () => void call(true));`;

function state(worker: FixtureWorker) {
    const { status, cursor, cancelId } = worker.status();
    return {
        mode: 'fixture', status, cursor,
        terminal: ['completed', 'failed', 'cancelled'].includes(status),
        cancellation: status === 'cancelled' ? 'acknowledged' : cancelId ? 'requested' : 'none',
    };
}

async function readRequest(req: http.IncomingMessage): Promise<string | undefined> {
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding']) return;
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 1 || length > 256) return;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > length) return;
        chunks.push(chunk);
    }
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 || !('requestId' in input) ||
        typeof input.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(input.requestId)) return;
    return input.requestId;
}

export function fixtureControlServer(worker: FixtureWorker, token: string) {
    if (!tokenFormat.test(token)) throw new Error('Set FRAMER_FIXTURE_CONTROL_TOKEN to a random base64url token of at least 43 characters.');
    const expected = hash(token);
    return http.createServer({ requestTimeout: 5000, headersTimeout: 4000, keepAliveTimeout: 1000 }, (req, res) => {
        const host = `127.0.0.1:${req.socket.localPort}`;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
        const send = (code: number, payload: object) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        };
        if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host ||
            (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host)) {
            send(403, { error: 'Direct local access required.' });
            return;
        }
        if (req.method === 'GET' && (req.url === '/' || req.url === '/ui.js')) {
            res.writeHead(200, { 'Content-Type': req.url === '/' ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8' });
            res.end(req.url === '/' ? html : script);
            return;
        }
        const credentials = req.headersDistinct.authorization;
        const supplied = credentials?.length === 1 ? /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(credentials[0])?.[1] : undefined;
        if (!supplied || !timingSafeEqual(expected, hash(supplied))) {
            req.resume();
            send(401, { error: 'Authentication required.' });
            return;
        }
        void (async () => {
            if (req.method === 'GET' && req.url === '/api/state') { send(200, state(worker)); return; }
            if (req.method === 'POST' && req.url === '/api/cancel') {
                let requestId;
                try { requestId = await readRequest(req); } catch { /* Return a bounded error. */ }
                if (!requestId) { req.resume(); send(400, { error: 'Invalid cancellation request.' }); return; }
                const receipt = worker.cancel(requestId);
                send(200, { ...state(worker), requestStatus: receipt.status, replayed: receipt.replayed });
                return;
            }
            send(404, { error: 'Unknown fixture control endpoint.' });
        })().catch(() => send(503, { error: 'Fixture state unavailable.' }));
    });
}
