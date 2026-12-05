// The native profile pins these test bytes independently of the candidate.
const vm = require('node:vm');

function testInventory(source) {
    const timeout = 500;
    function probe(hints) {
        const context = vm.createContext(Object.create(null), {codeGeneration:{strings:false,wasm:false}});
        vm.runInContext('const exports = Object.create(null);',context,{timeout});
        new vm.Script(source,{filename:'provider-inventory.cjs'}).runInContext(context,{timeout});
        const artifact = { schemaVersion: 1, source: 'freellmapi-local-metadata', providerMetadata:'reported',
            configuredProviders:[{platform:'groq',enabledKeys:1}],
            models:[{id:'gpt-oss-120b',reportedOwner:'freellmapi',reportedStatus:'ready',
                platformHints:hints,exactRoute:null,cost:'unknown',quota:'unknown',dispatchEligible:false}] };
        // Only a primitive observation crosses back. The candidate never receives a host object.
        return vm.runInContext(`
            (() => {
                try {
                    const result = exports.reviewProviderInventory(${JSON.stringify(artifact)});
                    return result.modelCount === 1 && result.configuredProviderCount === 1 &&
                        result.entries.length === 1 && JSON.stringify(result.entries[0].platformHints) ===
                        ${JSON.stringify(JSON.stringify(hints))} ? 'accepted' : 'invalid-result';
                } catch (error) {
                    return error instanceof Error && error.message === 'Invalid FreeLLMAPI discovery artifact.' ?
                        'rejected' : 'unexpected-error';
                }
            })()
        `,context,{timeout});
    }
    const diagnostics = [];
    if (probe(['groq','openrouter']) !== 'accepted') diagnostics.push('distinct-hints-not-accepted');
    const duplicate = probe(['groq','openrouter','groq']);
    if (duplicate !== 'rejected') diagnostics.push(duplicate === 'accepted' ?
        'duplicate-hints-accepted' : 'duplicate-hints-unexpected-result');
    if (probe(['groq','INVALID']) !== 'rejected') diagnostics.push('invalid-hint-not-rejected');
    return {passed:3-diagnostics.length,failed:diagnostics.length,diagnostics};
}

module.exports = {testInventory};
