export const typescriptPodmanImage = 'c3ef25cb557cc59464fa6f35677f9cdf6084fd7d722bae1433eebba3c9264cc2';
export const typescriptReady = 'framer-typescript-ready-v1\n';
export const typescriptToolchain = '/opt/framer-toolchain/node_modules';
const evaluator = String.raw`
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const [root,entrypoint,ignore]=process.argv.slice(1);
const {files,args}=JSON.parse(fs.readFileSync(0,'utf8'));
const entry=path.join(root,entrypoint),allowed=new Set(files.map(name=>path.join(root,name)));
const load=Module._load,resolve=Module._resolveFilename;
const permitted=(name,parent)=>typeof name==='string'&&
    (name==='ignore'||name===ignore||name.startsWith('./')||name.startsWith('../')||(!parent&&name===entry));
Module._load=function(name,parent,...rest){
    if(!permitted(name,parent)) throw Error('Unsupported dependency');
    return load.call(this,name==='ignore'?ignore:name,parent,...rest);
};
Module._resolveFilename=function(name,parent,...rest){
    if(!permitted(name,parent)) throw Error('Unsupported dependency');
    const resolved=resolve.call(this,name==='ignore'?ignore:name,parent,...rest);
    if(resolved!==ignore&&!allowed.has(resolved)) throw Error('Uncaptured dependency');
    return resolved;
};
const send=process.stdout.write.bind(process.stdout),encode=JSON.stringify;
Promise.resolve().then(()=>{
    const fn=Module._load(entry,null,true).default;
    if(typeof fn!=='function') throw Error('Expected default exported function');
    return fn(...args);
}).then(value=>{
    const result=encode(value);
    if(result===undefined) throw Error('Expected JSON');
    send(result);
}).catch(()=>{process.exitCode=1;});
`;

/** Trusted fixed compiler and evaluator bootstrap; never loads candidate configuration or executes candidate scripts during compilation. */
export const typescriptRunner = String.raw`
const path=require('node:path'),fs=require('node:fs'),{spawnSync}=require('node:child_process');
const toolchain=${JSON.stringify(typescriptToolchain)};
const compiler=path.join(toolchain,'typescript','lib');
const ts=require(path.join(compiler,'typescript.js'));
const ignore=path.join(toolchain,'ignore');
const dependency=path.join(ignore,'index.js'), declarations=path.join(ignore,'index.d.ts');
const send=value=>fs.writeSync(1,JSON.stringify(value));
if(process.versions.node!=='22.23.5'||ts.version!=='5.9.3'||
    JSON.parse(fs.readFileSync(path.join(ignore,'package.json'),'utf8')).version!=='5.3.2') throw Error('Pinned toolchain mismatch');
fs.writeSync(1,${JSON.stringify(typescriptReady)});
const raw=fs.readFileSync(0);
if(!raw.length) process.exit(0);
if(raw.length>112640) throw Error('Input limit exceeded');
const {files,entrypoint,args}=JSON.parse(raw);
if(!Array.isArray(files)||files.length<1||files.length>16||!Array.isArray(args)) throw Error('Invalid input');
const root=fs.mkdtempSync('/tmp/framer-'), input=path.join(root,'source'), output=path.join(root,'out');
const pattern=/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.ts$/;
const contents=new Map(), names=new Set();
let size=0;
for(const {path:name,contentBase64} of files){
    if(typeof name!=='string'||!pattern.test(name)||name.endsWith('.d.ts')||
        name.split('/').some(part=>part.toLowerCase()==='node_modules')||names.has(name)||typeof contentBase64!=='string') throw Error('Invalid source');
    const bytes=Buffer.from(contentBase64,'base64');size+=bytes.length;
    if(bytes.length>16384||size>65536||bytes.includes(0)||bytes.toString('base64')!==contentBase64) throw Error('Source limit exceeded');
    names.add(name);
    contents.set(path.join(input,name),new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}
if(!names.has(entrypoint)) throw Error('Missing entry point');
const js=name=>name.slice(0,-3)+'.js';
const targets=new Set([...names].map(name=>path.join(output,js(name))));
const allowedLibrary=file=>path.dirname(path.resolve(file))===compiler&&/^lib\.[a-zA-Z0-9.-]+\.d\.ts$/.test(path.basename(file));
const read=file=>contents.get(path.resolve(file))??(path.resolve(file)===declarations||allowedLibrary(file)?fs.readFileSync(file,'utf8'):undefined);
const options={target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,moduleResolution:ts.ModuleResolutionKind.Node10,
    strict:true,esModuleInterop:true,noEmitOnError:true,types:[],lib:['lib.es2022.d.ts'],skipLibCheck:true,rootDir:input,outDir:output};
const host=ts.createCompilerHost(options);
host.getCurrentDirectory=()=>input;
host.directoryExists=()=>false;
host.getDirectories=()=>[];
host.realpath=file=>file;
host.readFile=read;
host.fileExists=file=>contents.has(path.resolve(file))||path.resolve(file)===declarations||allowedLibrary(file)&&fs.existsSync(file);
host.getSourceFile=(file,version)=>{
    const text=read(file);
    return text===undefined?undefined:ts.createSourceFile(file,text,version);
};
host.resolveModuleNames=(requests,from)=>requests.map(request=>{
    if(request==='ignore') return {resolvedFileName:declarations,extension:ts.Extension.Dts,isExternalLibraryImport:true};
    if(!/^\.\.?\//.test(request)||!/^[a-zA-Z0-9_./-]{1,300}$/.test(request)) return undefined;
    const target=path.resolve(path.dirname(from),request);
    const filename=target.endsWith('.js')?target.slice(0,-3)+'.ts':target.endsWith('.ts')?target:target+'.ts';
    return contents.has(filename)?{resolvedFileName:filename,extension:ts.Extension.Ts,isExternalLibraryImport:false}:undefined;
});
host.writeFile=(file,text)=>{
    if(!targets.has(path.resolve(file))||Buffer.byteLength(text)>65536) throw Error('Invalid compiler output');
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    fs.writeFileSync(file,text,{flag:'wx',mode:0o600});
};
const program=ts.createProgram([...contents.keys()],options,host);
function failCompilation(diagnostics){
    send({kind:'compilation',diagnostics:diagnostics.filter(item=>item.category===ts.DiagnosticCategory.Error).slice(0,4).map(item=>{
        const message=ts.flattenDiagnosticMessageText(item.messageText,' ').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,240);
        if(!item.file||!contents.has(path.resolve(item.file.fileName))||item.start===undefined) return {code:item.code,message};
        const position=item.file.getLineAndCharacterOfPosition(item.start);
        return {code:item.code,message,path:path.relative(input,item.file.fileName).split(path.sep).join('/'),line:position.line+1,column:position.character+1};
    })});
}
const diagnostics=ts.getPreEmitDiagnostics(program);
if(diagnostics.some(item=>item.category===ts.DiagnosticCategory.Error)){failCompilation(diagnostics);process.exit(0);}
const emitted=program.emit();
if(emitted.emitSkipped){failCompilation(emitted.diagnostics);process.exit(0);}
const child=spawnSync(process.execPath,['--permission','--allow-fs-read='+output,'--allow-fs-read='+dependency,
    '-e',${JSON.stringify(evaluator)},output,js(entrypoint),dependency],
    {cwd:output,env:{},input:JSON.stringify({files:[...names].map(js),args}),maxBuffer:8192,encoding:'utf8'});
if(child.error?.code==='ENOBUFS'||Buffer.byteLength(child.stdout||'')+Buffer.byteLength(child.stderr||'')>8192){
    send({kind:'overflow'});process.exit(0);
}
if(child.error||child.signal) throw Error('Evaluator transport failed');
if(child.status!==0){send({kind:'execution'});process.exit(0);}
let value;try{value=JSON.parse(child.stdout);}catch{send({kind:'invalid'});process.exit(0);}
send({kind:'functional',value});
`;
