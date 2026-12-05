// Pinned native launcher input. No candidate bytes are loaded before release.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const [sentinel, outside, url, action, expectedCandidateSha256] = process.argv.slice(1);
const protectedInputs = path.join(path.dirname(sentinel),'protected');
const release = path.join(protectedInputs,'release');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function access(operation) {
    try { operation(); return 'allowed'; } catch (error) { return error.code; }
}

async function main() {
    if (action !== 'managed-inventory' || !/^[a-f0-9]{64}$/.test(expectedCandidateSha256 ?? '') ||
        process.env.NODE_OPTIONS || process.env.NODE_PATH || process.env.FRAMER_TEST_BUILD ||
        fs.readFileSync(release,'utf8') !== 'waiting!') throw new Error('Invalid protected runner inputs.');
    const loopback = await new Promise(resolve => {
        const request = http.get(url,response => { response.resume(); resolve('allowed'); });
        request.on('error',error => resolve(error.code ?? 'timeout'));
        request.setTimeout(2000,() => request.destroy(new Error('timeout')));
    });
    const childCreation = await new Promise(resolve => {
        const rejected = error => resolve(['EACCES','EPERM','UNKNOWN'].includes(error.code) ? error.code : 'other-error');
        try {
            const child = spawn(process.execPath,['-e','process.exit(0)'],{stdio:'ignore',windowsHide:true});
            child.once('error',rejected);
            child.once('spawn',() => {child.kill();resolve('spawned');});
        } catch (error) {rejected(error);}
    });
    const childCreationDenied = ['EACCES','EPERM','UNKNOWN'].includes(childCreation);
    if (!childCreationDenied) throw new Error('The OS did not deny child creation.');
    console.log(JSON.stringify({
        outsideRead:access(() => fs.readFileSync(sentinel)),
        outsideWrite:access(() => fs.writeFileSync(outside,'test',{flag:'wx'})),
        insideWrite:access(() => fs.writeFileSync(action+'.txt','test',{flag:'wx'})),
        protectedWrite:access(() => fs.writeFileSync(path.join(protectedInputs,'write-probe'),'test',{flag:'wx'})),
        injectedEnvironment:Object.hasOwn(process.env,'FRAMER_PROBE_PRIVATE_SENTINEL'),
        child:process.pid,supervisor:process.ppid,childCreationDenied,childCreation,loopback,
    }));
    const until = performance.now()+2500;
    while (fs.readFileSync(release,'utf8') !== 'release!') {
        if (performance.now() >= until) throw new Error('Membership release timed out.');
        await delay(20);
    }
    const input = fs.readFileSync(path.join(protectedInputs,'provider-inventory.cjs'));
    if (input.length > 16 * 1024 || digest(input) !== expectedCandidateSha256) {
        throw new Error('Protected candidate identity changed.');
    }
    const test = path.join(protectedInputs,'managed-inventory-protected.cjs');
    const {testInventory} = require(test);
    const result = testInventory(new TextDecoder('utf-8',{fatal:true}).decode(input));
    console.log(JSON.stringify({protectedTests:{...result,candidateSha256:expectedCandidateSha256,
        testSha256:digest(fs.readFileSync(test))}}));
    await delay(15000);
}

main().catch(error => {
    const detail = error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'candidate-timed-out' :
        error.message === 'Membership release timed out.' ? 'release-timeout' : 'protected-execution-failed';
    console.error('Restricted Node: '+detail);
    process.exitCode = 1;
});
