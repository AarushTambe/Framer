#!/usr/bin/env node
import { Command, Option } from 'commander';
import { open } from 'node:fs/promises';
import { runInit } from './commands/init';
import { runIndex } from './commands/indexCmd';
import { runStatus } from './commands/status';
import { runSearch } from './commands/search';
import { runContext } from './commands/context';
import { runSetup } from './commands/setup';
import { runMcp } from './commands/mcp';
import { createFixtureWorker, publishWorkerEvidence, serveFixtureControl, superviseFixture, useFixtureWorker } from './commands/fixtureWorker';
import { packetApprovePlan, packetReviewPlan, packetVerifyPlanApproval } from './commands/planApproval';
import { servePlan } from './commands/servePlan';
import { inferLocal } from './commands/inferLocal';
import { developAcceptMultifileQualification, developApprove, developInspect, developPreflight, developPrepare, developPublish, developRestart, developReview, developRun, developStage, resolveDevelopBinding } from './commands/develop';
import {developLink,developLinkStatus,developRecordDecision} from './commands/developLink';
import { OllamaProvider } from '../v2/inference/ollama';
import { discoverFreeLlmApi } from '../v2/inference/freellmapi-discovery';
import { reviewProviderInventory } from '../v2/inference/provider-inventory';
import { qualifyGroqExact, groqSyntheticRoute } from '../v2/inference/groq-exact';
import { qualifyFreeLlmApi } from '../v2/inference/freellmapi-qualification';
import { runExplain } from './commands/explain';
import { journalFixture, runFixture } from './commands/runFixture';
import { repositoryGraph } from '../v2/intelligence/graph';
import { fetchChatLedgerTaskLinks, publishRepositoryGraph } from '../core/state/chatledger-live';
import { compareTaskLinks } from '../v2/intelligence/task-link-ranking';
import { workspaceCapture, workspaceRestore, workspaceVerify } from './commands/workspaceSnapshot';
import { previewWorkspaceEdits, workspaceIntegrate, workspaceIntegrateAssisted } from './commands/workspaceIntegration';
import { importAssisted, packetFreeze, packetValidatePlan, packetVerify } from './commands/packetSnapshot';

const program = new Command();
program.version('1.0.0').description('Framer CLI - Local AI Context System');

const getRoot = () => process.cwd();
const collectOption = (value: string, previous: string[]) => [...previous, value];

program.command('discover-ollama')
    .description('List locally installed Ollama inference models without sending a prompt')
    .action(async () => {
        const provider = new OllamaProvider({
            port: Number(process.env.FRAMER_OLLAMA_PORT ?? 11434),
            cloudDisabledAttested: process.env.FRAMER_OLLAMA_NO_CLOUD === '1',
        });
        console.log(JSON.stringify(await provider.discover()));
    });

program.command('discover-freellmapi')
    .description('Inventory configured local gateway models without sending a prompt')
    .option('--providers', 'Include reported platform membership and enabled key counts from local MCP')
    .option('--port <port>', 'Local FreeLLMAPI port', '3001')
    .action(async (options: { providers?: boolean; port: string }) => {
        const report = await discoverFreeLlmApi({
            token: process.env.FRAMER_FREELLMAPI_TOKEN ?? '',
            port: Number(options.port),
            includeProviderMetadata: options.providers === true,
        });
        console.log(JSON.stringify(report));
    });

program.command('inspect-provider-discovery <file>')
    .description('Validate saved discovery metadata and print counts without promoting any route')
    .action(async (file: string) => {
        const source = await open(file, 'r');
        try {
            const limit = 1024 * 1024;
            const stat = await source.stat();
            if (!stat.isFile() || stat.size > limit) throw new Error('Invalid discovery artifact size or type.');
            const buffer = Buffer.alloc(limit + 1);
            const { bytesRead } = await source.read(buffer, 0, buffer.length, 0);
            if (bytesRead !== stat.size) throw new Error('Discovery artifact changed during read.');
            let value: unknown;
            try { value = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(buffer.subarray(0,bytesRead))); }
            catch { throw new Error('Invalid JSON in discovery artifact.'); }
            const {modelCount,providerMetadata,configuredProviderCount} = reviewProviderInventory(value);
            console.log(JSON.stringify({modelCount,providerMetadata,configuredProviderCount,dispatchEligible:0}));
        } finally { await source.close(); }
    });

program.command('qualify-freellmapi')
    .description('Check the exact opt-in Kilo route with one fixed synthetic request')
    .action(async()=>{
        const controller=new AbortController();
        const cancel=()=>controller.abort();
        process.once('SIGINT',cancel);
        try {
            const result=await qualifyFreeLlmApi({token:process.env.FRAMER_FREELLMAPI_TOKEN??'',signal:controller.signal});
            console.log(JSON.stringify(result));
            if(result.outcome!=='passed') process.exitCode=1;
        } finally {
            process.removeListener('SIGINT',cancel);
        }
    });

program.command('qualify-groq')
    .description('Send one fixed synthetic request to the exact Groq Free-tier route')
    .action(async () => {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        process.once('SIGINT', cancel);
        try {
            const result = await qualifyGroqExact({
                apiKey: process.env.GROQ_API_KEY ?? '',
                freeTierAttested: process.env.FRAMER_GROQ_FREE_TIER_ATTESTED === '1',
                signal: controller.signal,
            });
            console.log(JSON.stringify(result));
            if (result.model !== groqSyntheticRoute.model || result.outcome !== 'passed') process.exitCode = 1;
        } finally {
            process.removeListener('SIGINT', cancel);
        }
    });

program.command('init')
    .description('Initialize Framer in the repository')
    .action(() => runInit(getRoot()));

program.command('index')
    .description('Build or update the local codebase index')
    .action(() => runIndex(getRoot()));

program.command('status')
    .description('Check working tree status against the index')
    .action(() => runStatus(getRoot()));

program.command('search <query>')
    .description('Search the indexed codebase')
    .action((query) => runSearch(getRoot(), query));

program.command('context <task>')
    .description('Generate context package for a specific task')
    .option('--budget-tokens <tokens>', 'Set the total estimated context budget')
    .option('--reserve-output-tokens <tokens>', 'Reserve model output within the budget')
    .option('--model-profile <name>', 'Select an estimation profile')
    .option('--prompt-overhead-tokens <tokens>', 'Account for prompt overhead')
    .option('--tool-overhead-tokens <tokens>', 'Account for tool overhead')
    .option('--linked-chatledger-context', 'Read fresh context for the saved ChatLedger association')
    .option('--json', 'Output the same compact budgeted package as MCP')
    .action((task, options) => runContext(getRoot(), task, options));

program.command('explain <task>')
    .description('Analyze a feature request and determine the implementation surface and context')
    .option('--json', 'Output structured machine-consumable JSON')
    .addOption(new Option('--handoff', 'Output a pending implementation handoff as JSON').conflicts('json'))
    .addOption(new Option('--model-context', 'Output compact, budgeted model context').conflicts(['json','handoff','localModel']))
    .addOption(new Option('--local-model <name>', 'Answer using compact context and an explicitly selected local Ollama model')
        .conflicts(['json','handoff','modelContext']))
    .option('--context-budget <tokens>', 'Set the conservative total context budget including output reserve')
    .option('--output-reserve <tokens>', 'Reserve room for model output')
    .option('--export-context <file>', 'Save compact context to a new file and print its path')
    .option('--chatledger-snapshot <path>', 'Include an offline ChatLedger project snapshot')
    .addOption(new Option('--chatledger-project <uuid>', 'Read project context from local ChatLedger')
        .conflicts('chatledgerSnapshot'))
    .option('--desired-behavior <text>', 'Supply the architect’s desired behavior')
    .option('--requirement <text>', 'Supply an explicit requirement (repeatable)', collectOption, [])
    .option('--constraint <text>', 'Supply an explicit constraint (repeatable)', collectOption, [])
    .option('--non-goal <text>', 'Supply an explicit non-goal (repeatable)', collectOption, [])
    .option('--acceptance <text>', 'Supply an acceptance criterion (repeatable)', collectOption, [])
    .action((task, options) => runExplain(getRoot(), task, options));

const develop = program.command('develop').description('Prepare, review and run a fixed native development profile');
develop.command('link').description('Select an authorized ChatLedger project and task for this workspace')
    .option('--change-project','Select a different project')
    .option('--project-number <number>','Choose a displayed project number')
    .option('--task-number <number>','Choose a displayed task number')
    .option('--project-offset <number>','Start at this project-list offset')
    .option('--task-offset <number>','Start at this task-list offset')
    .action(options=>developLink(getRoot(),options));
develop.command('link-status').description('Check the saved association and retrieve current canonical task status')
    .option('--activity','Include a bounded page of persisted ChatLedger activity')
    .option('--cursor <cursor>','Read the next activity page using ChatLedger’s opaque cursor')
    .option('--reconciliation','Read the currently linked repository observation reconciliation')
    .option('--reconciliation-offset <offset>','Start a reconciliation page at this offset')
    .action(options=>developLinkStatus(getRoot(),options));
develop.command('record-decision <title>').description('Record an explicitly approved canonical decision on the linked task')
    .option('--rationale <text>','Record the reasoning for the decision')
    .option('--details <text>','Record additional decision details')
    .option('--confirm-decision','Authorize this exact decision on the linked task')
    .action((title,options)=>developRecordDecision(getRoot(),title,options));
develop.command('prepare [requirement]')
    .description('Seal explicit source scope, project context and acceptance criteria without executing a model or test')
    .requiredOption('--source <path>', 'Repository-relative source path (repeatable)', collectOption, [])
    .option('--allow-edit <path>', 'Requested editable source path (repeatable)', collectOption, [])
    .option('--allow-create <path>', 'Expected-absent file in an existing captured directory (repeatable)', collectOption, [])
    .option('--entrypoint <path>', 'Select the fixed entry point of the disposable multi-file profile')
    .option('--typescript', 'Select the pinned TypeScript and ignore profile')
    .requiredOption('--protected-test <path>', 'Read-only acceptance test input (repeatable)', collectOption, [])
    .option('--acceptance <text>', 'Explicit acceptance criterion (required for standalone preparation)', collectOption, [])
    .requiredOption('--model <name>', 'Requested installed local Ollama model')
    .option('--model-digest <hex>', 'Exact installed model digest for native Podman')
    .option('--candidate-spec <path>', 'Host-owned acceptance JSON, also selected with --protected-test')
    .option('--independent-spec <path>', 'Separate host-owned independent acceptance JSON, also selected with --protected-test')
    .requiredOption('--output <file>', 'New private review bundle outside the checkout')
    .option('--chatledger-project <uuid>', 'Retrieve one explicitly selected local project')
    .option('--chatledger-task <uuid>', 'Scope a TypeScript task to this reviewed ChatLedger task')
    .option('--linked', 'Require the saved ChatLedger association')
    .option('--standalone', 'Prepare without a saved ChatLedger association')
    .option('--capture-checkpoint', 'Authorize saving the current full-v2 checkpoint for this linked review')
    .action((requirement: string, options) => developPrepare(getRoot(), requirement, options));
const developBinding = (command: Command) => command
    .option('--source-revision <hex>', 'External source revision for reviews outside the saved association')
    .option('--packet-sha256 <hex>', 'External packet digest for reviews outside the saved association')
    .option('--proposal-sha256 <hex>', 'External proposal digest for reviews outside the saved association');
const boundOptions=(bundle:string,options:Parameters<typeof resolveDevelopBinding>[2])=>
    ({...options,...resolveDevelopBinding(getRoot(),bundle,options)});
developBinding(develop.command('review <bundle>').description('Verify current source and show the exact sealed native scope'))
    .option('--qualification <file>', 'Also validate the accepted live qualification receipt')
    .action((bundle:string,options) => developReview(getRoot(),bundle,boundOptions(bundle,options)));
developBinding(develop.command('preflight <bundle>').description('Check reviewed source, qualification, local runtime and linked project readiness'))
    .option('--qualification <file>', 'Accepted live qualification for the multi-file profile')
    .action((bundle:string,options) => developPreflight(getRoot(),bundle,boundOptions(bundle,options)));
developBinding(develop.command('approve <bundle>').description('Save a short-lived approval for the exact reviewed scope'))
    .option('--confirm-native', 'Explicitly authorize the reviewed local Podman profile')
    .option('--confirm-project', 'Explicitly authorize execution for the reviewed ChatLedger task')
    .option('--qualification <file>', 'Accepted live qualification for the multi-file profile')
    .requiredOption('--output <file>', 'New private approval file outside the checkout')
    .action((bundle:string,options) => developApprove(getRoot(),bundle,{...options,...boundOptions(bundle,options)}));
developBinding(develop.command('run <bundle>').description('Run once using an explicit approval and save private review evidence'))
    .option('--qualification <file>', 'Accepted live qualification for the multi-file profile')
    .requiredOption('--approval <file>', 'Unconsumed approval at its original path')
    .requiredOption('--output <directory>', 'New private run directory outside the checkout')
    .action((bundle:string,options) => developRun(getRoot(),bundle,{...options,...boundOptions(bundle,options)}));
develop.command('inspect <directory>').description('Read persisted native run state and evidence paths')
    .action((directory:string) => developInspect(getRoot(),directory));
develop.command('publish <directory>').description('Publish the exact verified native result to its reviewed ChatLedger task')
    .option('--confirm-project-evidence','Authorize the scoped evidence publication')
    .action((directory:string,options)=>developPublish(getRoot(),directory,options));
developBinding(develop.command('restart <prior-directory> <bundle>').description('Start a fresh run after an interrupted attempt and fresh approval'))
    .option('--qualification <file>', 'Accepted live qualification for the multi-file profile')
    .requiredOption('--approval <file>', 'Fresh unconsumed approval at its original path')
    .requiredOption('--output <directory>', 'New private run directory outside the checkout')
    .action((prior:string,bundle:string,options) => developRestart(getRoot(),prior,bundle,{...options,...boundOptions(bundle,options)}));
develop.command('accept-multifile-qualification <tap>')
    .description('Record explicit owner acceptance of passing live multi-file qualification')
    .requiredOption('--evidence-sha256 <hex>', 'SHA-256 of the exact live qualification log')
    .option('--confirm-qualification', 'Explicitly accept the reviewed qualification evidence')
    .option('--typescript', 'Accept results for the pinned TypeScript profile')
    .requiredOption('--output <file>', 'New private qualification receipt outside the checkout')
    .action((tap:string,options)=>developAcceptMultifileQualification(getRoot(),tap,options));
developBinding(develop.command('stage <bundle>').description('Validate local changes and create a disposable review workspace'))
    .requiredOption('--edits <file>', 'Private schema version 2 JSON with path, expectedBaseSha256 and content for each change')
    .requiredOption('--edits-sha256 <hex>', 'SHA-256 of the exact edit file bytes')
    .requiredOption('--output <directory>', 'New private artifact directory outside the checkout')
    .action((bundle:string,options) => developStage(getRoot(),bundle,{...options,...boundOptions(bundle,options)}));

program.command('setup')
    .description('Print the configuration for AI clients')
    .action(() => runSetup(getRoot()));

program.command('graph')
    .description('Inspect a bounded neighborhood of observed repository relationships as JSON')
    .option('--root <id>', 'Start from a repository, folder, file, or symbol ID')
    .option('--depth <number>', 'Maximum traversal depth (0–6)', '2')
    .option('--limit <number>', 'Maximum result nodes (1–200)', '80')
    .addOption(new Option('--direction <value>').choices(['incoming', 'outgoing', 'both']).default('outgoing'))
    .addOption(new Option('--relation <value>').choices(['contains', 'imports']))
    .option('--find <text>', 'Find up to 20 matching node IDs')
    .option('--publish-to-project <uuid>', 'Save this observation to the selected local ChatLedger project')
    .option('--repository-id <uuid>', 'Scope a published observation to this repository identity')
    .action(async (options) => {
        if (Boolean(options.publishToProject) !== Boolean(options.repositoryId)) {
            throw new Error('Supply --publish-to-project and --repository-id together.');
        }
        const depth = Number(options.depth);
        const limit = Number(options.limit);
        if (!/^\d+$/.test(options.depth) || !/^\d+$/.test(options.limit) ||
            depth > 6 || limit < 1 || limit > 200) {
            throw new Error('Graph depth must be 0–6 and limit must be 1–200.');
        }
        const graph = repositoryGraph(getRoot(), { ...options, depth, limit });
        const output = options.publishToProject
            ? await publishRepositoryGraph(options.publishToProject, options.repositoryId, graph)
            : graph;
        console.log(JSON.stringify(output, null, 2));
    });

program.command('graph-context <query>')
    .description('Compare bounded lexical retrieval with explicit ChatLedger task-link expansion')
    .requiredOption('--project-id <uuid>')
    .requiredOption('--repository-id <uuid>')
    .requiredOption('--task-id <uuid>')
    .requiredOption('--selection-id <sha256>')
    .option('--limit <number>', 'Maximum files for each strategy (1–10)', '5')
    .option('--expected <path>', 'Add a labeled relevant repository path (repeatable)', collectOption, [])
    .action(async (query: string, options) => {
        const {selectionId, expected} = options;
        const projectId = options.projectId.toLowerCase();
        const repositoryId = options.repositoryId.toLowerCase();
        const taskId = options.taskId.toLowerCase();
        const limit = /^\d+$/.test(options.limit) ? Number(options.limit) : NaN;
        const start = performance.now();
        const input = await fetchChatLedgerTaskLinks(projectId, repositoryId, taskId, selectionId);
        const requestMs = performance.now() - start;
        const report = compareTaskLinks(getRoot(), query, {projectId, repositoryId, taskId, selectionId},
            input, limit, expected);
        console.log(JSON.stringify({...report, timingsMs: {...report.timingsMs, request: requestMs}}, null, 2));
    });

program.command('run-fixture')
    .description('Simulate explicit handoff dependencies using a version 1 JSON plan from stdin')
    .addHelpText('after', '\nExample input:\n{"schemaVersion":1,"tasks":[{"id":"build","dependsOn":[],"handoff":{"task":{"rawTask":"Build the fixture"}},"outcome":"pass"}]}')
    .action(runFixture);

program.command('journal-fixture <workspace>')
    .description('Run fixture steps in a new framer-fixture-run-* directory directly under the system temp directory')
    .option('--after <cursor>', 'Resume an existing workspace at this exact count using the same plan on stdin')
    .addOption(new Option('--inspect', 'Read the current cursor and results using the same plan').conflicts('after'))
    .option('--stop-after <steps>', 'Commit up to this many additional steps (0–64)', '64')
    .action(journalFixture);

program.command('mcp')
    .description('Run the Framer MCP Server over stdio')
    .option('--chatledger-project <uuid>', 'Expose only read-only tools for the saved ChatLedger project')
    .option('--linked-chatledger-context', 'Opt in to reading linked ChatLedger decisions in the repository context tools')
    .action(options => runMcp(getRoot(), options.chatledgerProject, options.linkedChatledgerContext));

program.command('infer-local <model>')
    .description('Run an explicit prompt from stdin against an installed local Ollama model')
    .option('--json', 'Require a JSON object from the model')
    .option('--max-output <tokens>', 'Maximum generated tokens (1–1024)', '256')
    .option('--timeout <milliseconds>', 'Request timeout in milliseconds (1–120000)', '60000')
    .action(inferLocal);

const packet = program.command('packet').description('Freeze or verify a portable packet snapshot');
packet.command('freeze')
    .description('Read the JSON emitted by explain and write a versioned packet snapshot')
    .requiredOption('--source-revision <digest>', 'Full lowercase SHA-1 or SHA-256 source revision')
    .action(packetFreeze);
packet.command('verify')
    .description('Check a frozen packet digest and compare its source revision')
    .requiredOption('--expected-revision <digest>', 'Expected full lowercase SHA-1 or SHA-256 source revision')
    .option('--expected-sha256 <digest>', 'Compare against a separately recorded snapshot SHA-256')
    .action(packetVerify);
packet.command('verify-assisted')
    .description('Bind a user-reported coding-agent result to a previously recorded packet and revision')
    .requiredOption('--expected-revision <digest>', 'Expected full lowercase source revision')
    .requiredOption('--expected-sha256 <digest>', 'Previously recorded packet SHA-256')
    .action(importAssisted);
packet.command('validate-plan')
    .description('Validate a proposed dependency plan against a previously recorded packet')
    .requiredOption('--expected-revision <digest>', 'Expected full lowercase source revision')
    .requiredOption('--expected-sha256 <digest>', 'Previously recorded packet SHA-256')
    .action(packetValidatePlan);
packet.command('review-plan')
    .description('Review an unverified dependency proposal and record its digest')
    .requiredOption('--expected-revision <digest>')
    .requiredOption('--expected-sha256 <digest>')
    .action(packetReviewPlan);
for (const [name, command] of [
    ['approve-plan', packetApprovePlan], ['verify-plan-approval', packetVerifyPlanApproval],
] as const) {
    packet.command(name)
        .requiredOption('--expected-revision <digest>')
        .requiredOption('--expected-sha256 <digest>')
        .requiredOption('--expected-proposal-sha256 <digest>')
        .requiredOption('--mode <mode>', 'assisted or fixture')
        .action(command);
}

program.command('plan-control <paths...>')
    .option('--operator-verification', 'Allow explicitly reported operator test outcomes for the scoped assisted run')
    .option('--preview-state <directory>', 'Opt in to durable assisted state in a private disposable fixture root')
    .option('--workspace-state <directory>', 'Resume a private permanent assisted workspace')
    .option('--evidence-task <uuid>', 'Task for explicitly confirmed assisted evidence publication')
    .option('--observation-repository <uuid>', 'Repository for the integrated source observation')
    .option('--acceptance-json <path>', 'Protected fixed JSON catalog acceptance specification from the selected scope')
    .option('--allow-edit <path>', 'Explicit editable source path for assisted import (repeatable)', collectOption, [])
    .description('Serve scoped requirement intake, packet review and explicit approvals on IPv4 loopback')
    .option('--chatledger-project <uuid>', 'Read and recheck one explicitly selected local project')
    .option('--chatledger-navigation-origin <origin>', 'Link to the authorized loopback ChatLedger control and graph pages')
    .option('--fixture-navigation-origin <origin>', 'Link to the authorized loopback fixture control page')
    .action((paths: string[], options) => servePlan(getRoot(), paths, options));

const workspace = program.command('workspace').description('Capture explicit public files and restore a disposable workspace');
workspace.command('capture <paths...>')
    .description('Capture only the explicitly listed public or synthetic repository-relative files')
    .action((paths: string[]) => workspaceCapture(getRoot(), paths));
workspace.command('verify')
    .description('Verify a workspace manifest read from stdin')
    .option('--expected-sha256 <digest>', 'Compare with a separately recorded manifest checksum')
    .action(workspaceVerify);
workspace.command('restore')
    .description('Restore a workspace manifest from stdin into a fresh system temporary directory')
    .requiredOption('--expected-sha256 <digest>', 'Require a separately recorded manifest checksum')
    .action(workspaceRestore);
workspace.command('integrate')
    .description('Integrate an explicit set of replacement files into a new disposable workspace')
    .requiredOption('--base-sha256 <digest>', 'Separately recorded base manifest SHA-256')
    .requiredOption('--replacement-sha256 <digest>', 'Separately authorized replacement manifest SHA-256')
    .action(workspaceIntegrate);
workspace.command('integrate-assisted')
    .description('Integrate an authorized replacement manifest bound to a frozen packet in a fresh temp workspace')
    .requiredOption('--base-sha256 <digest>')
    .requiredOption('--replacement-sha256 <digest>')
    .requiredOption('--packet-sha256 <digest>')
    .action(workspaceIntegrateAssisted);
workspace.command('preview-local-edits')
    .description('Validate a bounded local edit proposal without writing or executing anything')
    .requiredOption('--base-sha256 <digest>')
    .requiredOption('--packet-sha256 <digest>')
    .requiredOption('--allow <paths...>')
    .action(previewWorkspaceEdits);

const fixtureWorker = program.command('worker-fixture').description('Manage an isolated deterministic fixture worker');
fixtureWorker.command('create').action(createFixtureWorker);
fixtureWorker.command('run <workspace>').action((directory: string) => useFixtureWorker(directory, 'run'));
fixtureWorker.command('inspect <workspace>').action((directory: string) => useFixtureWorker(directory, 'inspect'));
fixtureWorker.command('serve-control <workspace>')
    .description('Serve authenticated local status and cancellation controls for one fixture')
    .action(serveFixtureControl);
fixtureWorker.command('cancel <workspace> <request-id>')
    .action((directory: string, requestId: string) => useFixtureWorker(directory, 'cancel', requestId));
fixtureWorker.command('supervise')
    .description('Run a fixture plan in a bounded fixed-entry child process')
    .option('--timeout <milliseconds>', 'Child deadline from 1 to 60,000 milliseconds', '10000')
    .action(superviseFixture);
fixtureWorker.command('publish-evidence <workspace>')
    .description('Explicitly publish a terminal fixture result to the scoped local ChatLedger task')
    .requiredOption('--project-id <uuid>')
    .requiredOption('--task-id <uuid>')
    .requiredOption('--run-id <uuid>')
    .requiredOption('--checkpoint-revision <digest>')
    .action(publishWorkerEvidence);

program.parseAsync(process.argv).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Framer command failed.');
    process.exitCode = 1;
});
