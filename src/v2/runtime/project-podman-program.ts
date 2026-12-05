import {projectObserverProgram} from './project-observer';

export const projectPodmanReady='framer-project-check-v1\n';

// This program runs in the pinned rootless guest. Only the supervisor writes the staged source.
export const projectPodmanProgram=String.raw`
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const ts=require('/opt/framer/node_modules/typescript');
const root='/workspace', dependencies='/opt/framer/node_modules', output=root+'/.framer-build';
const safePath=/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const emit=value=>process.stdout.write(JSON.stringify(value));
process.stdout.write(${JSON.stringify(projectPodmanReady)});
try {
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    const seen=new Set();
    for(const file of input.files){
        if(!safePath.test(file.path) || seen.has(file.path) || file.path.split('/').some(part=>part.toLowerCase()==='node_modules')) {
            throw Error('Invalid project input');
        }
        seen.add(file.path);
        const destination=path.join(root,file.path);
        fs.mkdirSync(path.dirname(destination),{recursive:true});
        fs.writeFileSync(destination,Buffer.from(file.contentBase64,'base64'),{flag:'wx',mode:0o400});
    }
    fs.symlinkSync(dependencies,root+'/node_modules','dir');
    const env=Object.fromEntries(input.env.map(pair=>pair.split('=')));
    const permissions=['--permission','--allow-fs-read='+root,'--allow-fs-read='+dependencies];
    function child(args,stdin){
        const result=cp.spawnSync(process.execPath,[...permissions,...args],{
            cwd:root,env,input:stdin,encoding:'utf8',maxBuffer:8192,timeout:input.timeoutMs,
        });
        return {success:result.status===0 && !result.error && !result.signal,stdout:result.stdout??''};
    }
    if(input.phase==='candidate-test'){
        const result=child(['--test','--experimental-test-isolation=none','--test-concurrency=1',...input.tests]);
        emit({ok:result.success,diagnostics:result.success?'':'The selected candidate tests failed.'});
    } else {
        const config=ts.readConfigFile(root+'/'+input.tsconfig,ts.sys.readFile);
        if(config.error) throw Error('Invalid compiler config');
        const parsed=ts.parseJsonConfigFileContent(config.config,ts.sys,path.dirname(root+'/'+input.tsconfig));
        const options={...parsed.options,noEmit:input.phase==='compile',incremental:false,composite:false};
        if(input.phase==='observe') Object.assign(options,{rootDir:root,outDir:output,module:ts.ModuleKind.CommonJS,
            moduleResolution:ts.ModuleResolutionKind.Node10,noEmitOnError:true,declaration:false});
        const program=ts.createProgram(parsed.fileNames,options);
        const diagnostics=[...parsed.errors,...ts.getPreEmitDiagnostics(program)];
        if(diagnostics.length){
            const messages=diagnostics.slice(0,12).map(entry=>{
                const relative=entry.file?path.relative(root,entry.file.fileName):'';
                return (seen.has(relative)?relative+' ':'')+'TS'+entry.code;
            }).join('\n');
            emit({ok:false,diagnostics:messages});
        } else if(input.phase==='compile'){
            emit({ok:true,compiledPaths:program.getSourceFiles().map(file=>path.relative(root,file.fileName)).filter(file=>seen.has(file))});
        } else {
            const entry=input.entry.replace(/\.ts$/,'.js');
            if(program.emit().emitSkipped || !fs.existsSync(output+'/'+entry)) throw Error('Observation entry unavailable');
            const paths=input.files.filter(file=>file.path.endsWith('.ts') && !file.path.endsWith('.d.ts'))
                .map(file=>file.path.replace(/\.ts$/,'.js'));
            const modules=paths.filter(file=>fs.existsSync(output+'/'+file)).map(file=>[file,fs.readFileSync(output+'/'+file,'utf8')]);
            const result=child(['-e',${JSON.stringify(projectObserverProgram)}],JSON.stringify({
                modules,entry,name:input.name,args:input.args,timeoutMs:input.timeoutMs,
            }));
            if(!result.success) emit({ok:false});
            else {
                let observation;
                try{observation=JSON.parse(result.stdout);}catch{}
                if(observation===undefined) emit({ok:false}); else emit({ok:true,observation});
            }
        }
    }
} catch {
    emit({ok:false,diagnostics:'Project check could not be completed.'});
}
`;
