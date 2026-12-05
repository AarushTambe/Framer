import path from 'node:path';
import ts from 'typescript';

export const typescriptSourcePath = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.ts$/;
const identifier = /^[A-Za-z_$][\w$]{0,63}$/;

type Edge = {from:string;exported:string;to:string;imported:string};
type Source = {path:string;contentBase64:string};

export function isTypescriptSource(name:string) {
    return typescriptSourcePath.test(name) && !name.toLowerCase().endsWith('.d.ts') &&
        !name.split('/').some(part=>part.toLowerCase()==='node_modules');
}

/** Resolve only explicit captured modules; compiler and evaluator enforce an equivalent map. */
function resolveRelative(from:string, request:string) {
    if (!/^\.\.?\//.test(request) || !/^[a-zA-Z0-9_./-]{1,300}$/.test(request)) return undefined;
    const joined=path.posix.normalize(path.posix.join(path.posix.dirname(from),request));
    const target=joined.endsWith('.js') ? joined.slice(0,-3)+'.ts' : joined.endsWith('.ts') ? joined : joined+'.ts';
    return isTypescriptSource(target)?target:undefined;
}

export function parseTypescriptArchitecture(value:unknown, paths:ReadonlySet<string>, required:boolean):Edge[] {
    if(value===undefined && !required) return [];
    if(!Array.isArray(value) || value.length<1 || value.length>8) throw new Error('Expected one to eight protected TypeScript architecture rules.');
    const rules:Edge[]=value.map(rule=>{
        if(!rule || typeof rule!=='object' || Array.isArray(rule) || Object.keys(rule).length!==4 ||
            typeof rule.from!=='string' || typeof rule.to!=='string' || rule.from===rule.to ||
            !paths.has(rule.from) || !paths.has(rule.to) || typeof rule.exported!=='string' ||
            typeof rule.imported!=='string' || !identifier.test(rule.exported) || !identifier.test(rule.imported)) {
            throw new Error('Invalid protected TypeScript architecture rule.');
        }
        return {from:rule.from,to:rule.to,exported:rule.exported,imported:rule.imported};
    });
    if(new Set(rules.map(rule=>JSON.stringify([rule.from,rule.exported]))).size!==rules.length) {
        throw new Error('Duplicate protected TypeScript architecture rule.');
    }
    return rules;
}

type Parsed = Map<string,ts.SourceFile>;
export function parseTypescriptSources(files:readonly Source[]) {
    return new Map(files.map(file=>[file.path,ts.createSourceFile(file.path,
        new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(file.contentBase64,'base64')),
        ts.ScriptTarget.ES2022,true,ts.ScriptKind.TS)]));
}

export function checkTypescriptGraph(sources:Parsed) {
    for(const [name,source] of sources) {
        if(source.referencedFiles.length || source.typeReferenceDirectives.length || source.libReferenceDirectives.length) return false;
        function inspect(node:ts.Node):boolean {
            if(ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) || ts.isModuleDeclaration(node) ||
                ts.isExportAssignment(node) && node.isExportEquals) return false;
            if(ts.isCallExpression(node) && (node.expression.kind===ts.SyntaxKind.ImportKeyword ||
                ts.isIdentifier(node.expression) && node.expression.text==='require')) return false;
            if((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
                if(!ts.isStringLiteral(node.moduleSpecifier)) return false;
                const request=node.moduleSpecifier.text;
                if(request!=='ignore') {
                    const resolved=resolveRelative(name,request);
                    if(!resolved || !sources.has(resolved)) return false;
                }
            }
            return ts.forEachChild(node,child=>inspect(child)?undefined:true)!==true;
        }
        if(!inspect(source)) return false;
    }
    return true;
}

type Forwarder=ts.FunctionDeclaration|ts.FunctionExpression|ts.ArrowFunction;
function exportedForwarder(source:ts.SourceFile, name:string):Forwarder|undefined {
    const matches:Forwarder[]=[];
    for(const statement of source.statements) {
        if(name==='default' && ts.isExportAssignment(statement) && !statement.isExportEquals &&
            (ts.isArrowFunction(statement.expression) || ts.isFunctionExpression(statement.expression))) {
            matches.push(statement.expression);
        }
        if(ts.isFunctionDeclaration(statement) && statement.modifiers?.some(node=>node.kind===ts.SyntaxKind.ExportKeyword)) {
            const actual=statement.modifiers.some(node=>node.kind===ts.SyntaxKind.DefaultKeyword)
                ? 'default' : statement.name?.text;
            if(actual===name) matches.push(statement);
        }
        if(ts.isVariableStatement(statement) && statement.modifiers?.some(node=>node.kind===ts.SyntaxKind.ExportKeyword) &&
            (statement.declarationList.flags & ts.NodeFlags.Const)!==0) {
            for(const declaration of statement.declarationList.declarations) {
                if(ts.isIdentifier(declaration.name) && declaration.name.text===name && declaration.initializer &&
                    (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
                    matches.push(declaration.initializer);
                }
            }
        }
    }
    return matches.length===1?matches[0]:undefined;
}

function forwards(source:ts.SourceFile, rule:Edge) {
    const fn=exportedForwarder(source,rule.exported);
    if(!fn?.body || fn.parameters.some(param=>!ts.isIdentifier(param.name) || param.dotDotDotToken ||
        param.initializer || param.name.text==='this')) return false;
    let returned:ts.Expression|undefined;
    if(ts.isBlock(fn.body)) {
        const [statement]=fn.body.statements;
        if(fn.body.statements.length===1 && ts.isReturnStatement(statement)) returned=statement.expression;
    } else returned=fn.body;
    while(returned && ts.isParenthesizedExpression(returned)) returned=returned.expression;
    if(!returned || !ts.isCallExpression(returned) || !ts.isIdentifier(returned.expression) ||
        returned.questionDotToken || fn.parameters.length!==returned.arguments.length) return false;
    const local=returned.expression.text;
    if(!fn.parameters.every((param,index)=>{
        const arg=returned.arguments[index];
        return ts.isIdentifier(param.name) && param.name.text!==local && ts.isIdentifier(arg) && arg.text===param.name.text;
    })) return false;
    return source.statements.some(statement=>{
        if(!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
            resolveRelative(rule.from,statement.moduleSpecifier.text)!==rule.to || !statement.importClause ||
            statement.importClause.isTypeOnly) return false;
        const {name,namedBindings}=statement.importClause;
        if(rule.imported==='default' && name?.text===local) return true;
        return namedBindings && ts.isNamedImports(namedBindings) && namedBindings.elements.some(binding=>
            !binding.isTypeOnly && binding.name.text===local && (binding.propertyName??binding.name).text===rule.imported);
    });
}

/** AST acceptance for directly forwarded exports, including exact import binding and argument flow. */
export function failedTypescriptArchitectureRule(sources:Parsed, rules:readonly Edge[]) {
    const index=rules.findIndex(rule=>{
        const source=sources.get(rule.from);
        return !source || !sources.has(rule.to) || !forwards(source,rule);
    });
    return index===-1?undefined:index+1;
}
