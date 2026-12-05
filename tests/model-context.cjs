const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const build = process.env.FRAMER_TEST_BUILD ?? path.resolve(__dirname,'../dist');
const {buildModelContext} = require(path.join(build,'v2/explain/model-context.js'));
const resolved = items=>({status:items.length?'POPULATED':'EMPTY_FOUND',items});
const digest = 'a'.repeat(64);
const budget = {maxInputTokens:6000,reserveOutputTokens:512,sourceRevision:digest};

function fixture() {
    const filePath = 'src/providers/service.ts';
    const source = [
        'export class Service {\r',
        '    prepare() {\r',
        '        return "ready";\r',
        '    }\r',
        '    measured() {\r',
        '        return "résultat";\r',
        '    }\r',
        '}\r',
    ].join('\n');
    const snippet={startLine:1,endLine:8,reason:'Source',content:source};
    const symbol={id:filePath+'#measured',filePath,name:'measured',kind:'method',startLine:5,endLine:7,exported:false};
    return {
        interpretation:{rawTask:'diagnostic-only statement'},
        implementationPacket:{
            authoritativeTask:{
                rawTask:'Review Service.measured',specificationCompleteness:'ARCHITECT_SPECIFIED',
                unspecifiedDimensions:['explicitNonGoals'],desiredBehavior:'Explain source',
                explicitRequirements:['Preserve exact lines ☁'],explicitConstraints:['Read only'],
                authoritativeAcceptanceCriteria:resolved(['Identify the method without changing it']),
            },
            persistentProjectState:{availableStateFiles:resolved([]),relevantDecisions:resolved([])},
            repositoryFacts:{
                existingCapabilities:resolved([{symbolId:symbol.id,name:symbol.name,filePath,kind:symbol.kind,
                    startLine:5,endLine:7,exported:false}]),
                dependencyContracts:resolved([]),callerAndEntryTopology:resolved([]),
                structuralVerification:{relatedTests:resolved([]),verificationCommands:resolved([])},
            },
            framerAnalysis:{
                primaryModificationSurface:resolved([{filePath,confidenceRank:1,evidence:[],candidateSymbols:[symbol],
                    orientationExcerpts:[snippet,snippet]}]),
                architectureDiscrepancies:resolved([]),
            },
            diagnosticTelemetry:{rawInterpretation:{rawTask:'diagnostic-only statement'}},
            projectState:'legacy-only raw state',targetSurface:{},budgetInfo:{},
        },
    };
}

test('model context preserves the complete authoritative task and exact symbol citations within the wire budget',()=>{
    const input = fixture();
    const before = JSON.stringify(input);
    const context = buildModelContext(input,budget);
    const wire = JSON.stringify(context);
    assert.equal(context.schemaVersion,1);
    assert.equal(context.provenance.sourceRevision,digest);
    assert.equal(context.provenance.externalDataApproval,false);
    assert.deepEqual(context.authoritativeTask,input.implementationPacket.authoritativeTask);
    assert.equal(context.budget.inputBytes,Buffer.byteLength(wire));
    assert.ok(context.budget.inputBytes+context.budget.wireReserveTokens+context.budget.reserveOutputTokens<=budget.maxInputTokens);
    assert.equal(context.diagnosticTelemetry.detail,'omitted');
    assert.doesNotMatch(wire,/diagnostic-only statement|legacy-only raw state/);
    assert.equal(context.persistentProjectState.chatLedger,null);
    assert.equal(context.omitted.duplicateSourceRanges,1);
    assert.equal(context.repositoryFacts.sourceRanges.length,1);
    const [range] = context.repositoryFacts.sourceRanges;
    assert.deepEqual([range.filePath,range.startLine,range.endLine],['src/providers/service.ts',5,7]);
    assert.equal(range.content,'    measured() {\r\n        return "résultat";\r\n    }\r');
    assert.equal(range.excerptSha256,createHash('sha256').update(range.content).digest('hex'));
    assert.equal(JSON.stringify(input),before);
    assert.deepEqual(buildModelContext(input,budget),context);
});

test('observed read context can contribute citations without becoming a modification target',()=>{
    const input=fixture();
    input.implementationPacket.targetSurface.relevantContext=[{filePath:'src/provider-options.ts',relevantSymbols:[],
        codeRanges:[{startLine:1,endLine:1,content:'export const contextLimit = 4096;'}]}];
    const model=buildModelContext(input,budget);
    assert.ok(model.repositoryFacts.sourceRanges.some(row=>row.filePath==='src/provider-options.ts'&&row.sourceKind==='observed-context'));
    assert.ok(model.framerAnalysis.primaryModificationSurface.items.every(item=>item.filePath!=='src/provider-options.ts'));
});

test('model context reports omitted support and rejects a budget that cannot carry the complete task',()=>{
    const input = fixture();
    const packet = input.implementationPacket;
    packet.persistentProjectState.relevantDecisions=resolved([{idOrHeading:'Large authored decision',sourceFile:'.framer/decisions.md',
        decisionText:'a'.repeat(9000)}]);
    packet.framerAnalysis.primaryModificationSurface.items.push({
        filePath:'src/large.ts',confidenceRank:2,candidateSymbols:[],evidence:[],
        orientationExcerpts:[{startLine:1,endLine:20,content:Array.from({length:20},()=>'/'.repeat(190)).join('\n')}],
    });
    const clipped=buildModelContext(input,{maxInputTokens:3500,reserveOutputTokens:512});
    assert.deepEqual(clipped.authoritativeTask,packet.authoritativeTask);
    assert.equal(clipped.persistentProjectState.relevantDecisions.omitted,1);
    assert.equal(clipped.omitted.sourceRanges,1);
    assert.ok(clipped.repositoryFacts.sourceRanges.some(range=>range.filePath==='src/providers/service.ts'));
    packet.authoritativeTask.authoritativeAcceptanceCriteria=resolved(['☁'.repeat(4000)]);
    assert.throws(()=>buildModelContext(input,budget),/complete authoritative task/);
    assert.throws(()=>buildModelContext(fixture(),{...budget,sourceRevision:'stale'}),/full lowercase digest/);
    assert.throws(()=>buildModelContext(fixture(),{...budget,reserveOutputTokens:budget.maxInputTokens}),/context limit/);
});

test('secret paths and recognized credential material are excluded from support or rejected in the task',()=>{
    const input=fixture();
    const packet=input.implementationPacket;
    for (const [filePath,content] of [
        ['.env.production','test-secret-path-marker'],
        ['config/private.key','private-key-marker'],
        ['configs/../unsafe.ts','path-traversal-marker'],
        ['src/ordinary.ts','client_secret: "disposable-secret-value-123456"'],
    ]) {
        packet.framerAnalysis.primaryModificationSurface.items.push({
            filePath,confidenceRank:2,candidateSymbols:[],evidence:[],
            orientationExcerpts:[{startLine:1,endLine:1,content}],
        });
    }
    const context=buildModelContext(input,budget);
    assert.equal(context.omitted.excludedSourceRanges,4);
    assert.doesNotMatch(JSON.stringify(context),/\.env\.production|config\/private\.key|configs\/\.\.|test-secret-path-marker|private-key-marker|path-traversal-marker|disposable-secret-value/);
    packet.authoritativeTask.explicitRequirements.push('password="disposable-secret-value-123456"');
    assert.throws(()=>buildModelContext(input,budget),/credential-like material/);
});

test('exact generated duplicates prefer source and ChatLedger records remain in project state',()=>{
    const input=fixture();
    const packet=input.implementationPacket;
    const [original]=packet.framerAnalysis.primaryModificationSurface.items;
    packet.framerAnalysis.primaryModificationSurface.items.unshift({
        ...original,
        filePath:'dist/providers/service.js',
        candidateSymbols:original.candidateSymbols.map(symbol=>({...symbol,filePath:'dist/providers/service.js'})),
        orientationExcerpts:original.orientationExcerpts.slice(0,1),
    });
    const projectId='b68e920c-43ee-4d3d-9197-ac3fdb1a6d87';
    const taskId='f2339720-5923-471a-831a-97304772b0a3';
    const time='2026-12-02T00:00:00.000Z';
    packet.persistentProjectState.chatLedger={
        schemaVersion:1,source:'chatledger',capturedAt:time,
        project:{id:projectId,name:'Fixture project',updatedAt:time},
        tasks:{status:'available',items:[{id:taskId,projectId,title:'Prior acceptance evidence',status:'Done',version:3,updatedAt:time}]},
    };
    const context=buildModelContext(input,budget);
    assert.equal(context.omitted.duplicateSourceRanges,2);
    assert.deepEqual(context.repositoryFacts.sourceRanges.map(range=>range.filePath),[original.filePath]);
    assert.equal(context.persistentProjectState.chatLedger.tasks.items[0].id,taskId);
    assert.equal(context.persistentProjectState.chatLedger.tasks.items[0].version,3);
    assert.doesNotMatch(JSON.stringify(context.authoritativeTask),/Prior acceptance evidence/);
});
