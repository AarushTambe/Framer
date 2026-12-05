// Disposable qualification only. The permitted executable and invocation are fixed.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const Database = require('better-sqlite3');
const { ExecutionAuthorizationStore } = require('../dist/v2/runtime/execution-authorization.js');
const { freezePacket } = require('../dist/v2/runtime/packet-seal.js');
const { approvePlan, reviewPlan } = require('../dist/v2/runtime/plan-approval.js');
const { RunBudgetStore } = require('../dist/v2/runtime/run-budget.js');
const { FixtureRunEvents } = require('../dist/v2/runtime/run-events.js');
const { RunLeaseStore } = require('../dist/v2/runtime/run-lease.js');

const maximum = {wallMs:6000, toolCalls:1, modelCalls:0, modelTokens:0, retries:0, outputBytes:4096};
const fixture = path.join(__dirname, 'probe-windows-containment.cjs');
const execute = promisify(execFile);

function provision(db, runId, clock, sourceRevision, caps = maximum) {
    const key = randomBytes(32).toString('hex');
    const approvalKey = randomBytes(32).toString('hex');
    const packet = freezePacket({implementationPacket:{
        authoritativeTask:{
            rawTask:'Qualify the fixed Windows worker',
            specificationCompleteness:'ARCHITECT_SPECIFIED',
            unspecifiedDimensions:['desiredBehavior','explicitRequirements','explicitConstraints','explicitNonGoals'],
            authoritativeAcceptanceCriteria:{status:'POPULATED',items:['Pass the fixed protected checks']},
        },
        persistentProjectState:{}, repositoryFacts:{}, framerAnalysis:{}, diagnosticTelemetry:{},
    }}, sourceRevision);
    const proposal = {schemaVersion:1,tasks:[{id:'verify',summary:'Verify qualification',dependsOn:[],acceptanceCriteria:[0]}]};
    const bundle = {schemaVersion:1,packet,proposal};
    const trust = {expectedRevision:sourceRevision,expectedSha256:packet.sha256};
    const {proposalSha256} = reviewPlan(bundle, trust);
    const approval = approvePlan(bundle, {...trust,expectedProposalSha256:proposalSha256,mode:'fixture',approvalKey,now:clock()});
    const authorization = new ExecutionAuthorizationStore(db,key,clock);
    const budget = new RunBudgetStore(db,clock);
    const leases = new RunLeaseStore(db,clock);
    const events = new FixtureRunEvents(db,clock);
    const scope = {ownerId:'qualification-owner',projectId:null,runId,sourceRevision,packetSha256:packet.sha256,
        proposalSha256,mode:'fixture',operations:['fixture.test']};
    const expiresAt = clock()+10_000;
    const permit = authorization.issue(scope,{bundle,approval,approvalKey,expiresAt});
    const {lease} = leases.acquire(runId,'qualification-worker','start',12_000);
    leases.withOwnership(runId,lease.owner,lease.fence,() => {
        authorization.consume(permit,scope,lease.owner,lease.fence);
        budget.initialize(runId,lease.owner,lease.fence,{...caps,wallMs:8000});
        events.append(runId,lease.owner,lease.fence,'admitted','started');
    });
    function guard(callback) {
        return authorization.withOperation(scope,lease.owner,lease.fence,'fixture.test',callback);
    }
    function reserve() {
        return guard((grant, leaseUntil) => {
            const started = clock();
            if (maximum.wallMs >= Math.min(grant.expiresAt,leaseUntil)-started) return {status:'window'};
            const result = budget.reserve(runId,lease.owner,lease.fence,'protected-node',maximum);
            if (result.status !== 'reserved') return result;
            const deadline = Math.min(grant.expiresAt,leaseUntil,result.deadline);
            const until = process.hrtime.bigint()+BigInt(Math.max(0,deadline-clock()))*1_000_000n;
            return {status:'reserved',deadline,until};
        });
    }
    function accept(reservation, evidence) {
        return guard(() => {
            if (clock() >= reservation.deadline || process.hrtime.bigint() >= reservation.until) {
                throw new Error('Qualification reservation has expired.');
            }
            const hash = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
            events.append(runId,lease.owner,lease.fence,'protected-result','completed',hash);
        });
    }
    return {reserve,accept,expiresAt,lease,leases};
}

async function main() {
    const [codex, root] = process.argv.slice(2);
    if (process.platform !== 'win32' || !path.isAbsolute(codex ?? '') || !path.isAbsolute(root ?? '') ||
        process.argv.length !== 4 || !process.env.FRAMER_PROBE_JOB_WRAPPER) {
        throw new Error('Supply the fixed qualification executable paths and a disposable absolute directory.');
    }
    const disposable = fs.mkdtempSync(path.join(fs.realpathSync(root), 'bounded-admission-'));
    const filename = path.join(disposable,'admission.sqlite');
    const db = new Database(filename);
    try {
        const digests = [codex,process.env.FRAMER_PROBE_JOB_WRAPPER,process.execPath,
            path.join(__dirname,'restricted-node-probe.cjs')].map(file =>
            createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        assert.equal(digests[0],process.env.FRAMER_PROBE_CODEX_SHA256?.toLowerCase());
        assert.equal(digests[2],process.env.FRAMER_PROBE_NODE_SHA256?.toLowerCase());
        const launchProfileSha256 = createHash('sha256').update(JSON.stringify(['bounded-check',...digests])).digest('hex');
        let now = 10_000;
        const clock = () => now;
        const expired = provision(db,'expired',clock,launchProfileSha256);
        now = expired.expiresAt;
        assert.throws(() => expired.reserve(), /authorization has expired/);
        const stale = provision(db,'stale',clock,launchProfileSha256);
        const staleReservation = stale.reserve();
        assert.equal(staleReservation.status,'reserved');
        stale.leases.revoke('stale',stale.lease.fence,'revoked');
        assert.throws(() => stale.reserve(), /lease is stale/);
        assert.throws(() => stale.accept(staleReservation,{}), /lease is stale/);
        const exhausted = provision(db,'exhausted',clock,launchProfileSha256,{...maximum,toolCalls:0});
        assert.deepEqual(exhausted.reserve(),{status:'denied',reason:'toolCalls'});
        const late = provision(db,'late',clock,launchProfileSha256);
        const lateReservation = late.reserve();
        now = lateReservation.deadline;
        assert.throws(() => late.accept(lateReservation,{}), /reservation has expired/);

        const live = provision(db,'bounded',Date.now,launchProfileSha256);
        const reservation = live.reserve();
        assert.equal(reservation.status,'reserved');
        assert.deepEqual(live.reserve(),{status:'replay'});
        const pass = ['SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','PATH','ProgramData',
            'FRAMER_PROBE_JOB_WRAPPER','FRAMER_PROBE_CODEX_SHA256','FRAMER_PROBE_NODE_SHA256'];
        const env = Object.fromEntries(pass.map(key => [key,process.env[key]]).filter(([,value]) => value !== undefined));
        env.FRAMER_PROBE_PROTECTED_NODE = '1';
        env.FRAMER_PROBE_BOUNDED_HRTIME = String(reservation.until);
        env.FRAMER_PROBE_HELPER_SHA256 = digests[1];
        const {stdout} = await execute(process.execPath,[fixture,codex,disposable,'--guarded','bounded-check'],
            {env, timeout:maximum.wallMs, maxBuffer:4096, windowsHide:true});
        const evidence = JSON.parse(stdout);
        assert.equal(evidence.childCreationDenied,true);
        assert.equal(evidence.memoryDenied,true);
        assert.deepEqual(evidence.protectedTests,{passed:2,failed:0});
        live.accept(reservation,evidence);
        console.log(JSON.stringify({evidence,disposable,launchProfileSha256,
            rejected:['expired-permit','stale-fence','exhausted-budget','late-result','replay']}));
    } finally {
        db.close();
    }
    const restored = new Database(filename,{readonly:true});
    try {
        assert.equal(restored.prepare('SELECT count(*) AS total FROM runtime_budget_receipt_v1 WHERE run_id = ?').get('bounded').total,1);
        assert.equal(new FixtureRunEvents(restored).latest('bounded').kind,'completed');
    } finally { restored.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode=1; });
