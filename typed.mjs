// Parameterised, synchronous JS functions over declared value domains.
// Discovering a possible signature grants no authority to change a caller.
import {scriptAst,ts} from '@ink/web-syntax';
import {parseJavaScriptModule} from '@ink/raising-javascript';
import {WebDiagnostic} from '@ink/web-ir';
import {runtimeFile} from '@ink/web-runtime';
import {emitScalarInk} from './typed/scalar.mjs';
import {inferClosure,emitClosureInk,inferredSignature} from './typed/closures.mjs';
import {specializeParameters} from './typed/parameters.mjs';
import {recordKey,recordShape} from './typed/record-shapes.mjs';
import {vectorShape} from './typed/vectors.mjs';

export {emitScalarInk as emitFunctionInk, inferClosure, emitClosureInk, inferredSignature, specializeParameters};
export {measureSource} from './typed/coverage.mjs';

function sourceFunctions(unit){
  parseJavaScriptModule(unit);
  const file=scriptAst(unit);
  const functions=[];
  function visit(fn){
    if(fn.body&&(ts.isFunctionDeclaration(fn)||ts.isFunctionExpression(fn)||ts.isArrowFunction(fn)||ts.isMethodDeclaration(fn))){
      const decl=fn.parent;
      const name=(ts.isVariableDeclaration(decl)||ts.isPropertyAssignment(decl)?decl.name:fn.name);
      const source=name&&(ts.isIdentifier(name)||ts.isStringLiteral(name))?name.text:
        ts.isExportAssignment(decl)||fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)?'default':null;
      functions.push({source,start:fn.getStart(file),end:fn.end,fn});
    }
    ts.forEachChild(fn,visit);
  }
  visit(file);
  return {file,functions};
}
function domain(type,depth=0){
  if(typeof type!=='string'||type.length>8192||depth>24)return false;
  if(['number','string','boolean'].includes(type))return true;
  const vector=vectorShape(type);
  if(vector)return domain(vector.element,depth+1);
  const fields=recordShape(type);
  return !!fields&&[...fields.values()].every(t=>domain(t,depth+1));
}
function reject(file,message,start=0){
  const {line,character}=file.getLineAndCharacterOfPosition(start);
  throw new WebDiagnostic('ink-typed-unsupported',message,{filename:file.fileName,start,line:line+1,column:character+1});
}
function signature(fn,entry,ink){
  let {types,environment={}}=entry;
  const inputTypes=types;
  if(!Array.isArray(types)||types.length!==fn.parameters.length||!environment||Array.isArray(environment)||typeof environment!=='object')
    throw new SyntaxError('Expected one input type per parameter and an optional lexical environment');
  let layout=types.map((type,index)=>({kind:'argument',index,type}));
  if(fn.parameters.some(p=>p.initializer)||types.some(t=>t&&typeof t==='object')){
    const bound=specializeParameters(fn,{types});
    ({node:fn,layout,types}=bound);
  }
  if(!types.every(t=>domain(t))||!Object.values(environment).every(t=>domain(t)))
    throw new SyntaxError('Expected a primitive, record or list domain');
  const captures=Object.keys(environment);
  const out=captures.length?emitClosureInk(fn,ink,{types,environment}):emitScalarInk(fn,ink,{types,link:true});
  layout=[...layout,...captures.map(name=>({kind:'capture',name,type:environment[name]}))];
  return {body:out.source,abi:{ink,parameters:out.types,result:out.result,inputTypes,layout}};
}

// Candidate discovery never evaluates source, reads host globals from the
// application or installs inferred defaults into the executable entry list.
export function discoverTypedInk(unit){
  const {functions}=sourceFunctions(unit);
  return functions.map(({fn,...pos})=>{
    let failure;
    for(const hypothesis of [{types:inferredSignature(fn)},inferClosure(fn)]){
      const entry={...pos,...hypothesis};
      try{
        const {abi}=signature(fn,entry,'probe');
        return {...entry,result:abi.result};
      }catch(err){
        if(!(err instanceof SyntaxError))throw err;
        failure??=err.message;
      }
    }
    return {...pos,unsupported:failure};
  });
}

export function emitTypedInk(unit,{entries}={}){
  const {file,functions}=sourceFunctions(unit);
  if(!Array.isArray(entries)||!entries.length)reject(file,'Provide a nonempty list of typed function signatures');
  const bodies=[],symbols=new Set(),exports=[];
  for(const entry of entries){
    if(!entry||typeof entry!=='object'||(typeof entry.source!=='string'&&!Number.isSafeInteger(entry.start)))
      reject(file,'Identify each entry by source name or offset');
    const matches=functions.filter(x=>(entry.source==null||entry.source===x.source)&&(entry.start===undefined||entry.start===x.start));
    if(matches.length!==1)reject(file,'Expected one matching function for '+(entry.source??entry.start)+', found '+matches.length);
    const {fn,source,start,end}=matches[0];
    const ink=entry.ink??'web_entry_'+exports.length;
    if(typeof ink!=='string'||!recordKey(ink)||ink.includes('_aux_')||ink.startsWith('Shape_')||symbols.has(ink))
      reject(file,'Invalid or duplicate Ink entry name '+ink,start);
    symbols.add(ink);
    try{
      const {body,abi}=signature(fn,entry,ink);
      bodies.push(body);
      exports.push({source,start,end,...abi});
    }catch(err){
      if(!(err instanceof SyntaxError))throw err;
      const match=/ at (\d+)$/.exec(err.message);
      const at=match?Number(match[1]):start;
      reject(file,err.message,at<=file.end?at:start);
    }
  }
  const code=bodies.join('\n');
  const imports=[];
  for(const [alias,file] of [['number','number.ink'],['numeric','js-math.ink'],['vectors','js-vectors.ink']])
    if(code.includes(alias+'.'))imports.push('import '+JSON.stringify(runtimeFile(file))+' as '+alias+';');
  return {source:['module Ink.Web.Typed_'+unit.identity+';',...imports,code,''].join('\n'),exports,
    scope:'Synchronous functions over explicit argument, record, list and captured input domains. Callers must enforce the declared domains. No equivalence proof or module initialization is implied.'};
}

export {bindTypedInk} from "./typed/bridge.mjs";
