const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const install = path.join(__dirname, '..');
const cli = path.join(install, 'dist', 'cli', 'index.js');
const { readChatLedgerAssociation, assertChatLedgerRepositoryScope } =
    require('../dist/core/state/chatledger-binding.js');
const { isPathInsideRepo } = require('../dist/core/repository/paths.js');
const { configuredChatLedgerOrigin, assertChatLedgerReady, readChatLedgerCapabilities, fetchChatLedgerTaskContext,
    publishChatLedgerHandoff } =
    require('../dist/core/state/chatledger-live.js');

function withoutBearer() {
    return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !/^(CHATLEDGER_LOCAL_TOKEN|NODE_OPTIONS|NODE_PATH)$/i.test(name)));
}

function useExistingCredential(repo, directory, origin) {
    const credential = path.join(directory, '.env');
    if (isPathInsideRepo(repo, directory) || isPathInsideRepo(repo, credential)) {
        throw Error('Use a trusted --chatledger checkout with its credential outside the MCP-readable workspace.');
    }
    const dotenv = createRequire(path.join(directory, 'package.json'))('dotenv');
    const token = dotenv.parse(fs.readFileSync(credential)).CHATLEDGER_LOCAL_TOKEN;
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(token ?? '')) throw Error('The existing ChatLedger .env has no valid local bearer.');
    process.env.CHATLEDGER_ORIGIN = origin;
    configuredChatLedgerOrigin();
    process.env.CHATLEDGER_LOCAL_TOKEN = token;
}

function run(command, args, repo, env) {
    const result = spawnSync(command, args, { cwd: repo, env, stdio: 'inherit' });
    if (result.error) {
        if (result.error.code === 'ENOENT') throw Error('Required command is missing from PATH: ' + command + '.');
        throw result.error;
    }
    if (result.status !== 0) throw Error('Command exited unsuccessfully: ' + path.basename(command) + '.');
}

async function publishReviewedHandoff(repo, saved, file, expectedSha256) {
    if (!saved || !/^[a-f0-9]{64}$/.test(expectedSha256 ?? '')) {
        throw Error('Provide a saved association and the exact reviewed SHA-256 with --confirm-handoff.');
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16000) throw Error('Use a bounded ordinary handoff review file.');
    const bytes = fs.readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
        throw Error('The handoff bytes differ from the owner-confirmed review.');
    }
    let excerpt, review;
    try {
        excerpt = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes);
        review = JSON.parse(excerpt);
    } catch {
        throw Error('The reviewed handoff must contain valid UTF-8 JSON.');
    }
    if (review?.schemaVersion !== 1 || review.kind !== 'framer-pending-handoff' ||
        review.scope?.origin !== saved.origin || review.scope.projectId !== saved.projectId ||
        review.scope.taskId !== saved.taskId || review.scope.repositoryId !== saved.repositoryId ||
        review.scope.repositoryObserved !== saved.repositoryObserved ||
        review.scope.workspaceSha256 !== createHash('sha256').update(repo).digest('hex') ||
        review.handoff?.verification?.status !== 'PENDING' ||
        typeof review.handoff?.task?.rawTask !== 'string' || !review.handoff.task.rawTask.trim() ||
        !/^[a-f0-9]{64}$/.test(review.sourceArtifactSha256 ?? '')) {
        throw Error('The review does not describe a pending handoff for this exact linked task.');
    }
    if (excerpt.includes(process.env.CHATLEDGER_LOCAL_TOKEN)) throw Error('The review contains the local bearer.');
    const response = await fetch(saved.origin + '/framer/preview-demo-info',
        {redirect:'error',signal:AbortSignal.timeout(3000)});
    if (!response.ok) throw Error('Handoff delivery is enabled only for the disposable ChatLedger preview project.');
    const demo = await response.json();
    if (demo.demo !== true || demo.projectId !== saved.projectId || demo.token !== process.env.CHATLEDGER_LOCAL_TOKEN) {
        throw Error('Handoff delivery is enabled only for the disposable ChatLedger preview project.');
    }
    const task = await fetchChatLedgerTaskContext(saved.projectId, saved.taskId);
    assertChatLedgerRepositoryScope(saved, task.repositoryLinks);
    const current = readChatLedgerAssociation(repo);
    if (!current || ['origin','projectId','taskId','repositoryId','repositoryObserved'].some(key=>current[key]!==saved[key])) {
        throw Error('The linked task or repository changed during review. Request a fresh handoff.');
    }
    const receipt = await publishChatLedgerHandoff(saved.projectId, saved.taskId, excerpt);
    console.log(JSON.stringify(receipt));
}

async function main() {
    const { values: opts } = parseArgs({
        options: {
            repo: {type:'string'}, chatledger: {type:'string'}, origin: {type:'string'},
            'refresh-index': {type:'boolean'}, 'prepare-only': {type:'boolean'},
            serve: {type:'boolean'}, project: {type:'string'},
            'publish-disposable-handoff': {type:'string'}, 'confirm-handoff': {type:'string'},
        },
    });
    const repo = fs.realpathSync(opts.repo ?? process.cwd());
    const ledger = path.resolve(opts.chatledger ?? path.join(os.homedir(), 'ChatLedger'));
    const saved = readChatLedgerAssociation(repo);
    const origin = opts.origin ?? saved?.origin;
    if (!origin) throw Error('First-time linking requires --origin with the approved ChatLedger loopback address.');
    if (saved && saved.origin !== origin) throw Error('The requested origin differs from the saved workspace association.');

    if (opts['publish-disposable-handoff'] !== undefined || opts['confirm-handoff'] !== undefined) {
        if (!opts['publish-disposable-handoff'] || !opts['confirm-handoff'] || opts.serve || opts['prepare-only'] || opts['refresh-index']) {
            throw Error('Fixture delivery requires --publish-disposable-handoff and --confirm-handoff as a separate action.');
        }
        useExistingCredential(repo, ledger, origin);
        await assertChatLedgerReady();
        return publishReviewedHandoff(repo, saved, opts['publish-disposable-handoff'], opts['confirm-handoff']);
    }

    if (opts.serve) {
        if (!saved || !opts.project || saved.projectId !== opts.project || !opts.origin) {
            throw Error('The linked project or origin changed. Run the assisted startup command again.');
        }
        useExistingCredential(repo, ledger, origin);
        process.chdir(repo);
        return require('../dist/mcp/server.js').runMcpServer(repo, undefined, true,
            {projectId:opts.project, origin});
    }

    const clientEnv = withoutBearer();
    useExistingCredential(repo, ledger, origin);
    await assertChatLedgerReady();
    const capabilities = await readChatLedgerCapabilities();
    if (!capabilities.features.boundedContext) throw Error('The selected ChatLedger service lacks bounded context support.');

    const state = path.join(repo, '.framer');
    if (!fs.existsSync(state)) run(process.execPath, [cli, 'init'], repo, clientEnv);
    const index = path.join(state, 'index.db');
    if (!fs.existsSync(index) || opts['refresh-index']) run(process.execPath, [cli, 'index'], repo, clientEnv);
    if (!saved) run(process.execPath, [cli, 'develop', 'link'], repo,
        {...clientEnv, CHATLEDGER_ORIGIN:origin, CHATLEDGER_LOCAL_TOKEN:process.env.CHATLEDGER_LOCAL_TOKEN});
    const linked = readChatLedgerAssociation(repo);
    if (!linked || linked.origin !== origin || (saved && linked.projectId !== saved.projectId)) {
        throw Error('The selected workspace association changed. Review the association before starting an agent.');
    }

    const task = await fetchChatLedgerTaskContext(linked.projectId, linked.taskId);
    assertChatLedgerRepositoryScope(linked, task.repositoryLinks);
    delete process.env.CHATLEDGER_LOCAL_TOKEN;
    const directory = path.join(os.homedir(), 'AppData', 'Local', 'Framer', 'assisted-mcp');
    fs.mkdirSync(directory, {recursive:true});
    const id = createHash('sha256').update(repo).digest('hex').slice(0,24);
    const config = path.join(directory, id + '.json');
    const server = {type:'stdio',command:process.execPath,args:[
        __filename,'--serve','--repo',repo,'--chatledger',ledger,'--origin',origin,'--project',linked.projectId,
    ]};
    const contents = JSON.stringify({mcpServers:{'framer-linked':server}}, null, 2)+'\n';
    if (!fs.existsSync(config) || fs.readFileSync(config,'utf8') !== contents) {
        const temporary = config+'.'+require('node:crypto').randomUUID()+'.tmp';
        try {
            fs.writeFileSync(temporary, contents, {flag:'wx',mode:0o600});
            fs.renameSync(temporary,config);
        } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    }
    console.log(JSON.stringify({
        workspace: repo, origin, project: task.project.name, task: task.task.title,
        index: opts['refresh-index'] ? 'refreshed' : 'available',
        decisions: task.decisions.length, decisionsTruncated: task.omissions.decisionsTruncated,
        recentEvidence: task.recentEvidence.length, recentActivity: task.recentActivity.length, mcpConfig: config,
    }));
    if (!opts['prepare-only']) {
        run(process.platform === 'win32' ? 'claude.exe' : 'claude',
            ['--strict-mcp-config','--mcp-config',config], repo, clientEnv);
    }
}

main().catch(error=>{
    const secret=process.env.CHATLEDGER_LOCAL_TOKEN;
    console.error(secret ? error.message.split(secret).join('[redacted]') : error.message);
    process.exitCode=1;
});
