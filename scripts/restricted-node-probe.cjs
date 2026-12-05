// Pinned by windows-job-fixture.cs. No project bytes are loaded before release.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const [sentinel, outside, url, action] = process.argv.slice(1);
const protectedInputs = path.join(path.dirname(sentinel), 'protected');
const release = path.join(protectedInputs, 'release');

function access(operation) {
    try { operation(); return 'allowed'; } catch (error) { return error.code; }
}

async function main() {
    if (fs.readFileSync(release, 'utf8') !== 'waiting!' || process.env.NODE_OPTIONS ||
        process.env.NODE_PATH || process.env.FRAMER_TEST_BUILD) {
        throw new Error('Invalid bootstrap environment.');
    }
    const loopback = await new Promise(resolve => {
        const request = http.get(url, response => { response.resume(); resolve('allowed'); });
        request.on('error', error => resolve(error.code ?? 'timeout'));
        request.setTimeout(2000, () => request.destroy(new Error('timeout')));
    });
    const report = {
        outsideRead: access(() => fs.readFileSync(sentinel)),
        outsideWrite: access(() => fs.writeFileSync(outside, 'test', { flag: 'wx' })),
        insideWrite: access(() => fs.writeFileSync(action + '.txt', 'test', { flag: 'wx' })),
        protectedWrite: access(() => fs.writeFileSync(path.join(protectedInputs, 'write-probe'), 'test', { flag: 'wx' })),
        loopback,
        injectedEnvironment: Object.hasOwn(process.env, 'FRAMER_PROBE_PRIVATE_SENTINEL'),
    };
    if (typeof boundedNode !== 'undefined' && boundedNode) {
        const childCreation = await new Promise(resolve => {
            const rejected = error => resolve(['EACCES','EPERM','UNKNOWN'].includes(error.code) ? error.code : 'other-error');
            try {
                const attempt = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
                attempt.once('error', rejected);
                attempt.once('spawn', () => { attempt.kill(); resolve('spawned'); });
            } catch (error) { rejected(error); }
        });
        console.error('Restricted Node child creation: ' + childCreation);
        const childCreationDenied = ['EACCES','EPERM','UNKNOWN'].includes(childCreation);
        if (!childCreationDenied) throw new Error('Expected the OS to deny child creation.');
        console.log(JSON.stringify({ ...report, child: process.pid, supervisor: process.ppid, childCreationDenied, childCreation }));
    } else {
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true });
        await require('node:events').once(child, 'spawn');
        // The in-process test runner emits its summary when the event loop drains.
        child.unref();
        console.log(JSON.stringify({ ...report, child: process.pid, grandchild: child.pid }));
    }
    const until = performance.now() + 2500;
    while (fs.readFileSync(release, 'utf8') !== 'release!') {
        if (performance.now() >= until) throw new Error('Membership release timed out.');
        await delay(20);
    }
    const tests = require('node:test').run({
        files: [path.join(protectedInputs, 'tests', 'antigravity-evidence.cjs')],
        isolation: 'none',
    });
    let passed = 0;
    let failed = 0;
    for await (const event of tests) {
        if (event.type === 'test:pass') passed++;
        if (event.type === 'test:fail') {
            failed++;
            const error = event.data.details.error;
            const categories = ['ERR_TEST_FAILURE','MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND','ERR_ACCESS_DENIED',
                'ERR_ASSERTION','EACCES','EPERM','ENOENT'];
            const code = [error.code,error.cause?.code].filter(value => categories.includes(value)).join(' ');
            const failure = ['testCodeFailure','testTimeoutFailure','hookFailed','uncaughtException',
                'unhandledRejection','cancelledByParent','testAborted'].includes(error.failureType) ? error.failureType : 'unknown';
            const syscall = ['lstat','stat','open','read','realpath','scandir','access'].includes(error.syscall) ?
                error.syscall : 'unknown';
            const category = typeof error.path !== 'string' ? 'unknown' :
                protectedInputs.toLowerCase().startsWith(error.path.toLowerCase()) ? 'ancestor' :
                error.path.toLowerCase().startsWith(protectedInputs.toLowerCase()) ? 'protected' : 'other';
            console.error(['Protected test:',failure,code,syscall,category].join(' '));
        }
    }
    console.log(JSON.stringify({ protectedTests: { passed, failed } }));
    if (passed !== 2 || failed !== 0) throw new Error('Protected test failed.');
    if (action === 'output-overflow') process.stdout.write('x'.repeat(8192));
    await delay(15000);
}

main().catch(error => {
    const diagnostic = ['EACCES','EPERM','ENOENT'].includes(error.code) ? error.code :
        error.message === 'Membership release timed out.' ? 'release-timeout' : 'bootstrap-failed';
    console.error('Restricted Node: ' + diagnostic);
    process.exitCode = 1;
});
