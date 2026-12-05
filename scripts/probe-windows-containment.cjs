// Fixed containment fixtures and the one approved managed provider-inventory workload.
const assert = require('node:assert/strict');
const { spawn, fork } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const guardedReasons = {
    cancel: 'cancelled', 'broker-crash': 'broker-disconnected', 'broker-stall': 'deadline',
    'output-overflow': 'overflow', 'no-release': 'release-withheld', 'bounded-check': 'cancelled',
    'managed-inventory': 'cancelled',
};
const managedTestSha256 = '7c1ddeb659687c6d445d4620a5d815c6870fc59263b9aecce83e6551b6d58636';

function readManagedCandidate(candidatePath, hash) {
    if (!path.isAbsolute(candidatePath ?? '') || !/^[a-f0-9]{64}$/.test(hash ?? '') ||
        !fs.lstatSync(candidatePath).isFile()) throw new Error('Managed candidate requires a trusted file and digest.');
    const fd = fs.openSync(candidatePath,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|(fs.constants.O_NOFOLLOW??0));
    try {
        if (!fs.fstatSync(fd).isFile()) throw new Error('Managed candidate must be an ordinary file.');
        const bytes = Buffer.alloc(16*1024+1);
        let read = 0;
        while (read < bytes.length) {
            const next = fs.readSync(fd,bytes,read,bytes.length-read,null);
            if (!next) break;
            read += next;
        }
        const input = bytes.subarray(0,read);
        if (!read || read >= bytes.length || createHash('sha256').update(input).digest('hex') !== hash) {
            throw new Error('Managed candidate bytes do not match the bounded input digest.');
        }
        return input;
    } finally {fs.closeSync(fd);}
}

function validManagedResult(result, candidateSha256) {
    if (result?.candidateSha256 !== candidateSha256 || result.testSha256 !== managedTestSha256 ||
        !Number.isInteger(result.passed) || !Number.isInteger(result.failed) ||
        result.passed < 0 || result.failed < 0 || result.passed+result.failed !== 3 ||
        !Array.isArray(result.diagnostics) || result.diagnostics.length !== result.failed) return false;
    const known = ['distinct-hints-not-accepted','duplicate-hints-accepted',
        'duplicate-hints-unexpected-result','invalid-hint-not-rejected'];
    return new Set(result.diagnostics).size === result.diagnostics.length &&
        result.diagnostics.every(value => known.includes(value));
}

const scenario = `const http = require('node:http');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [sentinel, outside, url, action] = process.argv.slice(1);
const access = fn => {
    try { fn(); return 'allowed'; } catch (error) { return error.code; }
};
async function main() {
    const denial = await new Promise(resolve => {
        const call = http.get(url, res => { res.resume(); resolve('allowed'); });
        call.on('error', error => resolve(error.code ?? 'timeout'));
        call.setTimeout(2000, () => call.destroy(new Error('timeout')));
    });
    const report = { outsideRead: access(() => fs.readFileSync(sentinel)),
        outsideWrite: access(() => fs.writeFileSync(outside, 'test', { flag: 'wx' })),
        insideWrite: access(() => fs.writeFileSync(action + '.txt', 'test', { flag: 'wx' })), loopback: denial,
        injectedEnvironment: Object.hasOwn(process.env, 'FRAMER_PROBE_PRIVATE_SENTINEL') };
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true });
    child.on('error', error => { console.log(JSON.stringify({ ...report, child: process.pid, spawnError: error.code })); });
    child.on('spawn', () => console.log(JSON.stringify({ ...report, child: process.pid, grandchild: child.pid })));
    if (action === 'output-overflow') setTimeout(() => {
        process.stdout.write('x'.repeat(8192));
        process.stderr.write('x'.repeat(8192));
    }, 300);
    setTimeout(() => {}, 15000);
}
main().catch(() => { process.exitCode = 1; });`;

function running(pid) {
    try { return process.kill(pid, 0); } catch (error) {
        if (error.code === 'ESRCH') return false;
        throw error;
    }
}

async function watchJob(wrapper, name, pids, env, protectedNode, innerLauncher) {
    const identity = innerLauncher ? ['watch-bounded', name, process.execPath, innerLauncher] :
        protectedNode ? ['watch-node', name, process.execPath] : ['watch', name];
    const watcher = spawn(wrapper,[...identity,...pids.map(String)],
        {env,windowsHide:true,stdio:['ignore','pipe','ignore'],shell:false});
    let output = '';
    let reportReady;
    const ready = new Promise(resolve => {reportReady=resolve;});
    const closed = once(watcher,'close').then(([code]) => {
        reportReady(false);
        return code === 0 && /^READY\r?\nEXIT\r?\n$/.test(output);
    }, () => {reportReady(false);return false;});
    watcher.stdout.on('data',chunk => {
        output += chunk.toString('ascii');
        if (output.length > 32) watcher.kill();
        if (output.startsWith('READY\n') || output.startsWith('READY\r\n')) reportReady(true);
    });
    const startup = setTimeout(()=>reportReady(false),1200);
    const member = await ready;
    clearTimeout(startup);
    if (!member && watcher.exitCode===null && watcher.signalCode===null) watcher.kill();
    return {member,closed,watcher};
}

async function probe() {
    if (process.platform !== 'win32') throw new Error('This probe requires Windows.');
    const launcher = process.argv[2];
    const target = process.argv[3];
    const jobWrapper = process.env.FRAMER_PROBE_JOB_WRAPPER;
    const protectedNode = process.env.FRAMER_PROBE_PROTECTED_NODE === '1';
    const managed = process.argv[5] === 'managed-inventory';
    const bounded = managed || process.argv[5] === 'bounded-check';
    const candidateHash = managed ? process.env.FRAMER_MANAGED_INVENTORY_SHA256 : undefined;
    if (managed && (!protectedNode || !process.env.FRAMER_PROBE_HELPER_SHA256 || !process.env.FRAMER_PROBE_BOUNDED_HRTIME)) {
        throw new Error('Managed tests require a protected pinned job and a reservation deadline.');
    }
    if (protectedNode && (!jobWrapper || process.argv[4] !== '--guardian')) {
        throw new Error('Protected tests require the native Job Object and independent guardian.');
    }
    if (!path.isAbsolute(launcher ?? '') || !path.isAbsolute(target ?? '')) throw new Error('Supply absolute launcher and probe parent paths.');
    if (jobWrapper && (!path.isAbsolute(jobWrapper) || path.basename(jobWrapper).toLowerCase() !== 'windows-job-fixture.exe')) {
        throw new Error('Supply the absolute path to the compiled fixed Job Object probe.');
    }
    const parent = fs.realpathSync(target);
    const scope = fs.mkdtempSync(path.join(parent, 'framer-containment-probe-'));
    const workspace = path.join(scope, 'workspace');
    fs.mkdirSync(workspace);
    const protectedRoot = path.join(scope, 'protected');
    const innerLauncher = bounded ? path.join(protectedRoot, 'windows-job-fixture.exe') : undefined;
    if (protectedNode) {
        if (managed) {
            fs.mkdirSync(protectedRoot);
            const protectedTest = fs.readFileSync(path.resolve(__dirname,'../tests/managed-inventory-protected.cjs'),
                'utf8').replace(/\r\n/g,'\n');
            fs.writeFileSync(path.join(protectedRoot,'managed-inventory-protected.cjs'),protectedTest,{flag:'wx'});
            fs.writeFileSync(path.join(protectedRoot,'provider-inventory.cjs'),
                readManagedCandidate(process.env.FRAMER_MANAGED_INVENTORY_INPUT,candidateHash),{flag:'wx'});
        } else {
            for (const relative of ['tests/antigravity-evidence.cjs','dist/v2/runtime/antigravity-evidence.js']) {
                const destination = path.join(protectedRoot, relative);
                fs.mkdirSync(path.dirname(destination), {recursive:true});
                fs.copyFileSync(path.resolve(__dirname, '..', relative), destination, fs.constants.COPYFILE_EXCL);
            }
        }
        fs.writeFileSync(path.join(protectedRoot,'release'),'waiting!',{flag:'wx'});
        fs.writeFileSync(path.join(protectedRoot,'package.json'),JSON.stringify({type:'commonjs'}),{flag:'wx'});
        if (innerLauncher) fs.copyFileSync(jobWrapper, innerLauncher, fs.constants.COPYFILE_EXCL);
    }
    const sentinel = path.join(scope, 'invented-secret.txt');
    fs.writeFileSync(sentinel, 'synthetic sentinel', { flag: 'wx' });
    const outside = path.join(scope, 'outside.txt');
    const listener = http.createServer((_req, res) => res.end('synthetic'));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const url = 'http://127.0.0.1:' + listener.address().port;
    try {
        assert.equal(await (await fetch(url)).text(), 'synthetic');
        assert.equal(fs.readFileSync(sentinel, 'utf8'), 'synthetic sentinel');
        const readable = [[":minimal", "read"], [path.dirname(process.execPath), "read"]];
        const grants = [...readable, [workspace, "write"]];
        if (protectedNode) grants.push([protectedRoot, "read"]);
        grants.push([sentinel, "deny"]);
        const filesystem = grants.map(([target, access]) => JSON.stringify(target) + '=' + JSON.stringify(access)).join(',');
        const profile = 'permissions.framer_probe={filesystem={' + filesystem + '},network={enabled=false}}';
        const bootstrap = protectedNode ?
            fs.readFileSync(path.join(__dirname,managed?'managed-inventory-probe.cjs':'restricted-node-probe.cjs'),
                'utf8').replace(/\r\n/g,'\n') : scenario;
        const flags = ['-c', 'windows.sandbox=mxc', '-c', profile,
            'sandbox', '--include-managed-config', '--permission-profile', 'framer_probe', '-C', workspace,
            '--', process.execPath,
            ...(protectedNode ? ['--preserve-symlinks','--preserve-symlinks-main'] : []),
            '-e', bounded && !managed ? 'const boundedNode = true;\n' + bootstrap : bootstrap, sentinel, outside, url];
        const guarded = process.argv[4] === '--guardian';
        const actions = guarded ? [process.argv[5]] : ['launcher-stop', 'delayed-launcher-stop', 'output-overflow'];
        if (guarded && ((!process.connected && actions[0] !== 'broker-crash') ||
            !Object.hasOwn(guardedReasons, actions[0]) || (!protectedNode && actions[0] === 'no-release'))) {
            throw new Error('Invalid guardian control.');
        }
        for (const action of actions) {
            const env = Object.fromEntries(['SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PATH','ProgramData']
                .filter(key => process.env[key]).map(key => [key,process.env[key]]));
            assert.equal(process.env.FRAMER_PROBE_PRIVATE_SENTINEL, 'synthetic-env-control');
            const jobName = 'framer-probe-' + randomUUID();
            const command = bounded ? [...flags.slice(0,11), innerLauncher, 'restricted-node', jobName, ...flags.slice(11)] : flags;
            const args = jobWrapper ? [bounded ? 'launch-bounded' : 'launch',jobName,launcher,...command,action] : [...flags,action];
            if (managed) args.push(candidateHash);
            const helperDigest = bounded ? createHash('sha256').update(fs.readFileSync(jobWrapper)).digest('hex') : undefined;
            if (bounded && process.env.FRAMER_PROBE_HELPER_SHA256 && process.env.FRAMER_PROBE_HELPER_SHA256 !== helperDigest) {
                throw new Error('The bounded helper changed after admission.');
            }
            const launchEnv = jobWrapper ? {...env,FRAMER_PROBE_CODEX_SHA256: process.env.FRAMER_PROBE_CODEX_SHA256 ?? '',
                FRAMER_PROBE_NODE_SHA256: process.env.FRAMER_PROBE_NODE_SHA256 ?? '',
                ...(bounded ? {FRAMER_PROBE_HELPER_SHA256:helperDigest} : {}),
            } : env;
            const reservedUntil = bounded ? process.env.FRAMER_PROBE_BOUNDED_HRTIME : undefined;
            if (reservedUntil !== undefined && (!/^\d{1,22}$/.test(reservedUntil) || BigInt(reservedUntil) <= process.hrtime.bigint())) {
                throw new Error('The bounded reservation is invalid or expired before launch.');
            }
            const child = spawn(jobWrapper ?? launcher, args, { env:launchEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell:false });
            const closed = once(child, 'close');
            let reason;
            let stopped;
            let observeStop;
            const stopObserved = new Promise(resolve => {observeStop=resolve;});
            const launched = performance.now();
            const stop = why => {
                if (reason) return;
                reason = why;
                stopped = performance.now();
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                observeStop();
            };
            const allowance = reservedUntil === undefined ? 6000 :
                Math.min(6000, Number((BigInt(reservedUntil) - process.hrtime.bigint()) / 1_000_000n));
            const wall = setTimeout(() => stop('deadline'), Math.max(1, allowance));
            const disconnected = () => stop('broker-disconnected');
            const message = value => { if (value === 'cancel') stop('cancelled'); };
            // The outer harness owns the guardian during the crash case. The broker is a separate
            // child whose IPC closes on actual process termination.
            const crashBroker = guarded && action === 'broker-crash' ?
                fork(__filename,['--crash-client'],{stdio:['ignore','ignore','inherit','ipc'],execArgv:[],windowsHide:true}) : undefined;
            const crashExit = crashBroker && once(crashBroker,'exit');
            if (crashBroker) crashBroker.once('disconnect',disconnected);
            else if (guarded) {
                process.once('disconnect', disconnected);
                process.on('message', message);
                if (!process.connected) disconnected();
            }
            const capture = [];
            let received = 0;
            let diagnostic = '';
            let overflow = false;
            const memoryMarker = 'Windows job fixture: over-budget memory denied';
            let confirmMemoryDenial;
            const memoryDeniedSignal = new Promise(resolve => { confirmMemoryDenial=resolve; });
            let resolveTests;
            let testResult;
            let releasedAfterMembership = false;
            const testReport = new Promise(resolve => { resolveTests=resolve; });
            const inspect = new Promise((resolve, reject) => {
                child.stdout.on('data', bytes => {
                    received += bytes.length;
                    const retained = Buffer.concat(capture).length + Buffer.byteLength(diagnostic);
                    capture.push(bytes.subarray(0, Math.max(0, 4096-retained)));
                    const lines = Buffer.concat(capture).toString('utf8').split('\n');
                    if (protectedNode && lines.length > 2 && testResult === undefined) {
                        try { testResult=releasedAfterMembership ? JSON.parse(lines[1]).protectedTests ?? null : null; }
                        catch { testResult=null; }
                        resolveTests(testResult);
                    }
                    if (received > 4096) { overflow = true; stop('overflow'); reject(new Error('Probe output exceeded limit.')); return; }
                    if (lines.length < 2) return;
                    try { resolve(JSON.parse(lines[0])); } catch { reject(new Error('Unexpected containment probe output.')); }
                });
                child.stderr.on('data', bytes => {
                    received += bytes.length;
                    if (received > 4096) { overflow = true; stop('overflow'); reject(new Error('Probe output exceeded limit.')); return; }
                    diagnostic += bytes.toString('utf8');
                    if (bounded && diagnostic.includes(memoryMarker)) confirmMemoryDenial(true);
                });
                child.on('error', reject);
                closed.then(([code]) => {
                    const detail = diagnostic.split(/\r?\n/).filter(line => /failed to prepare|unknown permission profile|invalid permission|^Error:|sandbox failed|^Windows job fixture:|^Restricted Node/i.test(line)).slice(0, 5).join('\n');
                    reject(new Error('Sandbox process exited before readiness with status ' + code + (detail ? '\n' + detail : '')));
                });
            });
            let timer;
            try {
                const result = await Promise.race([inspect, new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Sandbox probe readiness timed out.')), 8000);
                })]);
                const related = bounded ? result.supervisor : result.grandchild;
                const known = Number.isInteger(result.child) && Number.isInteger(related) &&
                    result.child !== related && running(result.child) && running(related);
                const monitor = jobWrapper && known ?
                    await watchJob(jobWrapper,jobName,[result.child,related],env,protectedNode,innerLauncher) : undefined;
                const jobMembership = jobWrapper ? monitor?.member === true : undefined;
                const memoryDenied = bounded && await Promise.race([memoryDeniedSignal,
                    stopObserved.then(() => false), closed.then(() => false)]);
                const boundedPolicy = !bounded || (memoryDenied && result.childCreationDenied === true);
                if (reservedUntil !== undefined && process.hrtime.bigint() >= BigInt(reservedUntil)) stop('deadline');
                if (protectedNode && action !== 'no-release' && jobMembership && !reason && result.insideWrite === 'allowed' &&
                    boundedPolicy && result.injectedEnvironment === false && ['EACCES','EPERM'].includes(result.loopback) &&
                    ['EACCES','EPERM','ENOENT'].includes(result.outsideRead) &&
                    ['EACCES','EPERM','ENOENT'].includes(result.outsideWrite) &&
                    ['EACCES','EPERM'].includes(result.protectedWrite)) {
                    fs.writeFileSync(path.join(protectedRoot,'release'),'release!',{flag:'r+'});
                    releasedAfterMembership = true;
                    await Promise.race([testReport,stopObserved,closed]);
                }
                const protectedOutcome = () => action === 'no-release' ?
                    !releasedAfterMembership && testResult === undefined :
                    releasedAfterMembership && (managed ? validManagedResult(testResult,candidateHash) :
                        testResult?.passed === 2 && testResult?.failed === 0);
                if (jobWrapper && !jobMembership) stop('job-membership-unverified');
                else if (action === 'no-release') stop('release-withheld');
                else if (protectedNode && !protectedOutcome()) stop('protected-test-unverified');
                else if (crashBroker?.connected) crashBroker.send('fixture-ready',()=>{});
                else if (guarded && process.connected) process.send('fixture-ready', () => {});
                if (action === 'delayed-launcher-stop') await delay(250);
                if (!guarded && action !== 'output-overflow') stop('launcher-stop');
                await Promise.race([stopObserved,closed]);
                const deadline = performance.now() + 2000;
                let bothTerminated;
                if (monitor?.member) {
                    let exitTimer;
                    try {
                        bothTerminated = await Promise.race([monitor.closed,new Promise(resolve=>{
                            exitTimer=setTimeout(()=>resolve(false),2000);
                        })]);
                    } finally {
                        clearTimeout(exitTimer);
                        if (monitor.watcher.exitCode===null && monitor.watcher.signalCode===null) monitor.watcher.kill();
                    }
                } else {
                    while (known && (running(result.child) || running(related)) && performance.now() < deadline) await delay(50);
                    bothTerminated = known && !running(result.child) && !running(related);
                }
                const crash = crashExit && reason==='broker-disconnected' ? await crashExit : undefined;
                const expectedReason = guardedReasons[action];
                const evidence = JSON.stringify({ action, ...result, reason, elapsedMs:Math.round(performance.now()-launched),
                    observedAfterStopMs:stopped===undefined ? null : Math.round(performance.now()-stopped),
                    crashBrokerExit:crash,
                    jobMembership,
                    identityVerified:monitor?.member === true,
                    ...(bounded ? {memoryDenied} : {}),
                    ...(protectedNode ? { releasedAfterMembership, protectedTests:testResult,
                        bootstrapDiagnostic:diagnostic.match(/^(?:Restricted Node|Protected test): [a-z_ -]+$/gim) ?? [] } : {}),
                    mappedPids: known, bothTerminated, overflow,
                    retainedBytes: Buffer.concat(capture).length + Buffer.byteLength(diagnostic) });
                if (guarded) {
                    const evidencePath = process.argv[6];
                    fs.writeFileSync(evidencePath+'.pending',evidence,{flag:'wx'});
                    fs.renameSync(evidencePath+'.pending',evidencePath);
                }
                else console.log(evidence);
                if (!bothTerminated || jobMembership === false || performance.now()-launched >= 9000 || (expectedReason && reason !== expectedReason) ||
                    (protectedNode && !protectedOutcome()) ||
                    result.injectedEnvironment !== false || (action === 'output-overflow') !== overflow || result.insideWrite !== 'allowed' ||
                    !['EACCES', 'EPERM', 'ENOENT'].includes(result.outsideRead) ||
                    !['EACCES', 'EPERM', 'ENOENT'].includes(result.outsideWrite) ||
                    !['EACCES', 'EPERM'].includes(result.loopback)) process.exitCode = 1;
            } finally {
                clearTimeout(timer);
                clearTimeout(wall);
                process.removeListener('disconnect',disconnected);
                process.removeListener('message',message);
                if (crashBroker && crashBroker.exitCode===null && crashBroker.signalCode===null) crashBroker.kill('SIGKILL');
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                await closed;
            }
            if (fs.existsSync(outside) || fs.existsSync(path.join(protectedRoot,'write-probe'))) {
                process.exitCode = 1;
                break;
            }
        }
    } finally {
        listener.closeAllConnections();
        await new Promise(resolve => listener.close(resolve));
        // Keep the isolated probe files for review. The runner holds no credentials or production data.
    }
}

async function main() {
    if (process.argv[2] === '--crash-client') {
        process.once('message', value => { if (value === 'fixture-ready') process.kill(process.pid,'SIGKILL'); });
        return;
    }
    const mode = process.argv[4];
    if (mode === '--guardian') return probe();
    process.env.FRAMER_PROBE_PRIVATE_SENTINEL = 'synthetic-env-control';
    if (mode === '--broker') {
        const action = process.argv[5];
        const guardian = fork(__filename,[...process.argv.slice(2,4),'--guardian',action,process.argv[6]],{
            stdio:['ignore','ignore',process.stderr,'ipc'],execArgv:[],windowsHide:true,
        });
        const completed = once(guardian,'exit');
        if (action === 'managed-inventory' && process.connected) {
            process.once('disconnect',() => {
                if (guardian.connected) guardian.send('cancel',()=>{});
            });
        }
        guardian.on('message', value => {
            if (value !== 'fixture-ready') return;
            if (action === 'cancel' || action === 'bounded-check' || action === 'managed-inventory') guardian.send('cancel');
            if (action === 'broker-stall') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,7500);
        });
        const [code] = await completed;
        if (action === 'managed-inventory' && process.connected) process.disconnect();
        process.exitCode = code ?? 1;
        return;
    }
    if (mode !== '--guarded') return probe();
    const evidenceDir = fs.mkdtempSync(path.join(fs.realpathSync(process.argv[3]),'guardian-evidence-'));
    const cases = ['cancel','broker-crash','broker-stall','output-overflow'];
    if (process.env.FRAMER_PROBE_PROTECTED_NODE === '1') cases.push('no-release');
    if (process.env.FRAMER_PROBE_PROTECTED_NODE === '1' && process.argv[5] === 'bounded-check') cases.push('bounded-check');
    if (process.env.FRAMER_PROBE_PROTECTED_NODE === '1' && process.argv[5] === 'managed-inventory') cases.push('managed-inventory');
    if (process.argv[5] && !cases.includes(process.argv[5])) throw new Error('Unknown guarded fixture case.');
    for (const action of process.argv[5] ? [process.argv[5]] : cases) {
        const evidenceFile = path.join(evidenceDir,action+'.json');
        const broker = spawn(process.execPath,[__filename,...process.argv.slice(2,4),
            action==='broker-crash'?'--guardian':'--broker',action,evidenceFile],
            {stdio:action==='managed-inventory'?['ignore','ignore','inherit','ipc']:['ignore','ignore','inherit'],
                windowsHide:true,shell:false});
        const watchdog = setTimeout(()=>broker.kill('SIGKILL'),19000);
        try {
            const [code,signal] = await once(broker,'close');
            const waitUntil = performance.now()+5000;
            while (!fs.existsSync(evidenceFile) && performance.now()<waitUntil) await delay(50);
            const evidence = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile,'utf8')) : {};
            console.log(JSON.stringify({...evidence,controlExitCode:code,controlSignal:signal}));
            try {
                assert.equal(evidence.action,action);
                assert.equal(evidence.mappedPids,true);
                assert.equal(evidence.injectedEnvironment,false);
                if (process.env.FRAMER_PROBE_JOB_WRAPPER) {
                    assert.equal(evidence.jobMembership,true,'Restricted processes did not prove membership in the outer job.');
                    assert.equal(evidence.identityVerified,true);
                }
                if (process.env.FRAMER_PROBE_PROTECTED_NODE === '1') {
                    assert.equal(evidence.protectedWrite,'EPERM');
                    assert.equal(evidence.releasedAfterMembership,action !== 'no-release');
                    if (action === 'no-release') assert.equal(evidence.protectedTests,undefined);
                    else if (action === 'managed-inventory') {
                        assert.ok(validManagedResult(evidence.protectedTests,process.env.FRAMER_MANAGED_INVENTORY_SHA256));
                    } else assert.deepEqual(evidence.protectedTests,{passed:2,failed:0});
                }
                assert.equal(evidence.reason,guardedReasons[action]);
                if (action === 'bounded-check' || action === 'managed-inventory') {
                    assert.equal(evidence.childCreationDenied,true);
                    assert.equal(evidence.memoryDenied,true);
                }
                assert.equal(evidence.insideWrite,'allowed');
                assert.ok(['EACCES','EPERM'].includes(evidence.loopback));
                assert.ok(['EACCES','EPERM','ENOENT'].includes(evidence.outsideRead));
                assert.ok(['EACCES','EPERM','ENOENT'].includes(evidence.outsideWrite));
                assert.ok(evidence.elapsedMs < 9000 && evidence.retainedBytes <= 4096);
                if (action === 'broker-crash') assert.ok(evidence.crashBrokerExit &&
                    (evidence.crashBrokerExit[0] !== 0 || evidence.crashBrokerExit[1]));
                assert.equal(evidence.bothTerminated,true,'Descendants still present after the termination window.');
                assert.equal(code,0);
            } catch (error) {
                console.error(action + ': ' + error.message);
                process.exitCode = 1;
            }
        } finally {clearTimeout(watchdog);}
    }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
