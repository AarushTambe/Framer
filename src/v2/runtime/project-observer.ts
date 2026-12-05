/** Observation process. Candidate modules receive realm-local data and functions only.
 * The outer Podman and child-process limits remain the containment boundary.
 */
export const projectObserverProgram=String.raw`
const fs=require('node:fs'), vm=require('node:vm'), {types}=require('node:util');
try {
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    const context=vm.createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}});
    const prototypes=vm.runInContext('[Object.prototype, Array.prototype]',context);
    const modules=vm.runInContext('Object.create(null)',context);
    for(const [file,source] of input.modules){
        modules[file]=vm.compileFunction(source,['module','exports','require'],{parsingContext:context});
    }
    context.__modules=modules;
    const call=JSON.stringify(JSON.stringify([input.entry,input.name,input.args]));
    const script='(function(){'+
        'const modules=globalThis.__modules;delete globalThis.__modules;globalThis.console=undefined;'+
        'const cache=Object.create(null);const owns=Object.hasOwn;const invoke=Reflect.apply;'+
        'const descriptor=Object.getOwnPropertyDescriptor;'+
        'function ownValue(object,name){const field=descriptor(object,name);'+
        'if(!field||!owns(field,"value"))throw Error("Expected own data property");return field.value;}'+
        'function resolve(parent,name){'+
        'if(typeof name!=="string"||!/^\\.\\.?\\//.test(name))throw Error("Nonrelative dependency");'+
        'const parts=parent.split("/").slice(0,-1);'+
        'for(const part of name.split("/")){if(part===".")continue;if(part===".."){if(!parts.length)throw Error("Dependency escaped");parts.pop();}else parts.push(part);}'+
        'const target=parts.join("/");if(owns(modules,target))return target;return target+".js";}'+
        'function load(file){if(owns(cache,file))return ownValue(cache[file],"exports");if(!owns(modules,file))throw Error("Uncaptured dependency");'+
        'const module={exports:{}};cache[file]=module;invoke(modules[file],undefined,[module,module.exports,name=>load(resolve(file,name))]);return ownValue(module,"exports");}'+
        'const [entry,name,args]=JSON.parse('+call+');const api=load(entry);const fn=ownValue(api,name);'+
        'if(typeof fn!=="function")throw Error("Missing export");return invoke(fn,api,args);})()';
    const value=vm.runInContext(script,context,{timeout:Math.min(input.timeoutMs,2000)});
    const active=new Set();
    let entries=0, textBytes=0;
    function text(value){
        textBytes+=Buffer.byteLength(value);
        if(textBytes>8192)throw Error('Observation text exceeds its bound');
        return value;
    }
    function copy(value,depth){
        if(++entries>512||depth>16)throw Error('Observation shape exceeds its bound');
        if(value===null||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return value;
        if(typeof value==='string')return text(value);
        if(typeof value!=='object'||types.isProxy(value)||active.has(value))throw Error('Expected plain observation data');
        active.add(value);
        try{
            const proto=Object.getPrototypeOf(value), keys=Reflect.ownKeys(value);
            if(keys.length>512)throw Error('Observation shape exceeds its bound');
            const field=key=>{
                const descriptor=Object.getOwnPropertyDescriptor(value,key);
                if(!descriptor?.enumerable||!Object.hasOwn(descriptor,'value'))throw Error('Expected enumerable observation data');
                return copy(descriptor.value,depth+1);
            };
            if(Array.isArray(value)){
                const length=Object.getOwnPropertyDescriptor(value,'length').value;
                if(proto!==prototypes[1]||length>512||keys.length!==length+1)throw Error('Expected a plain dense array');
                return Array.from({length},(_,index)=>field(String(index)));
            }
            if(proto!==prototypes[0]&&proto!==null)throw Error('Expected a plain observation record');
            const result=Object.create(null);
            for(const key of keys){
                if(typeof key!=='string'||key==='toJSON')throw Error('Invalid observation key');
                result[text(key)]=field(key);
            }
            return result;
        } finally {active.delete(value);}
    }
    const serialized=JSON.stringify(copy(value,0));
    if(Buffer.byteLength(serialized)>8192)throw Error('Observation exceeds its output limit');
    process.stdout.write(serialized);
} catch {process.exitCode=1;}
`;
