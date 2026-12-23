import {ts,scriptAst} from '@ink/web-syntax';
import {WebDiagnostic} from '@ink/web-ir';
import {inferVectorTypes} from './vectors.mjs';
import {inferStringTypes} from './strings.mjs';
import {inferRecordTypes} from './infer-records.mjs';
import {recordKey} from './record-shapes.mjs';
import {emitTypedInk} from '../typed.mjs';

function unwrap(node){
  while(node&&ts.isParenthesizedExpression(node))node=node.expression;
  return node;
}
function callable(node){
  return node&&(ts.isArrowFunction(node)||ts.isFunctionExpression(node)||ts.isFunctionDeclaration(node));
}
function primitive(node){
  node=unwrap(node);
  if(!node)return;
  if(ts.isNumericLiteral(node))return 'number';
  if(ts.isStringLiteralLike(node))return 'string';
  if(node.kind===ts.SyntaxKind.TrueKeyword||node.kind===ts.SyntaxKind.FalseKeyword)return 'boolean';
}
function constant(node,available){
  const n=unwrap(node);
  if(!n)return false;
  if(primitive(n))return true;
  if(ts.isIdentifier(n))return available.has(n.text);
  if(ts.isPropertyAccessExpression(n)&&ts.isIdentifier(n.expression)&&!n.questionDotToken){
    const object=n.expression.text==='Math'?Math:n.expression.text==='Number'?Number:null;
    return !!object&&Object.hasOwn(object,n.name.text)&&typeof object[n.name.text]==='number';
  }
  if(ts.isPrefixUnaryExpression(n))return constant(n.operand,available);
  if(ts.isBinaryExpression(n)&&n.operatorToken.kind<ts.SyntaxKind.FirstAssignment&&
     n.operatorToken.kind!==ts.SyntaxKind.InKeyword&&n.operatorToken.kind!==ts.SyntaxKind.InstanceOfKeyword)
    return constant(n.left,available)&&constant(n.right,available);
  return false;
}
export function inferredInputs(fn){
  const types=inferRecordTypes(fn,inferStringTypes(fn,inferVectorTypes(fn,{probeWidth:null})));
  return types.map((type,i)=>type==='number'?primitive(fn.parameters[i].initializer)??type:type);
}
function fail(file,node,message){
  const start=node?.getStart(file)??0;
  const {line,character}=file.getLineAndCharacterOfPosition(start);
  throw new WebDiagnostic('ink-typed-module',message,{filename:file.fileName,start,line:line+1,column:character+1});
}

// Only function definitions and closed constant initializers can be discarded
// from the module envelope. Dynamic initialization needs machine semantics.
export function emitAutomaticInk(unit,reserved=new Set()){
  const file=scriptAst(unit);
  const names=new Map(),exports=new Map(),values=new Set();
  function expose(key,value,at){
    if(exports.has(key))fail(file,at,'Duplicate export '+key);
    exports.set(key,{value,at});
  }
  function declare(key,init,node,exported,isDefault){
    if(names.has(key)||values.has(key))fail(file,node,'Duplicate declaration '+key);
    if(callable(init))names.set(key,init);
    else if(!exported&&constant(init,values))values.add(key);
    else fail(file,node,'Module initialization requires the JavaScript machine');
    if(exported)expose(isDefault?'default':key,init,node);
  }
  for(const node of file.statements){
    const has=kind=>node.modifiers?.some(m=>m.kind===kind);
    const exported=has(ts.SyntaxKind.ExportKeyword);
    if(ts.isEmptyStatement(node)||ts.isExpressionStatement(node)&&ts.isStringLiteral(node.expression))continue;
    if(ts.isFunctionDeclaration(node)&&node.body){
      declare(node.name?.text??'default',node,node,exported,has(ts.SyntaxKind.DefaultKeyword));
      continue;
    }
    if(ts.isVariableStatement(node)&&node.declarationList.flags&ts.NodeFlags.Const){
      for(const d of node.declarationList.declarations){
        if(!ts.isIdentifier(d.name))fail(file,d,'Expected a simple module binding');
        declare(d.name.text,unwrap(d.initializer),d,exported,false);
      }
      continue;
    }
    if(ts.isExportAssignment(node)&&!node.isExportEquals){
      const value=unwrap(node.expression);
      expose('default',ts.isIdentifier(value)?value.text:value,node);
      continue;
    }
    if(ts.isExportDeclaration(node)&&!node.moduleSpecifier&&node.exportClause&&ts.isNamedExports(node.exportClause)){
      for(const x of node.exportClause.elements)expose(x.name.text,(x.propertyName??x.name).text,x);
      continue;
    }
    fail(file,node,'Declaration or effect requires the JavaScript machine');
  }
  if(!exports.size)for(const [name,fn] of names)expose(name,fn,fn);
  if(!exports.size)fail(file,null,'No callable JavaScript entry');
  const entries=[],seen=new Set();
  for(const [key,{value,at}] of exports){
    const fn=typeof value==='string'?names.get(value):value;
    if(!callable(fn))fail(file,at,'Expected a function export for '+key);
    let ink=!reserved.has(key)&&recordKey(key)&&!key.includes('_aux_')&&!key.startsWith('Shape_')&&
      !['number','numeric','vectors','default','main'].includes(key)?key:'web_entry_'+entries.length;
    while(seen.has(ink))ink+='_';
    seen.add(ink);
    entries.push({start:fn.getStart(file),ink,types:inferredInputs(fn)});
  }
  const output=emitTypedInk(unit,{entries});
  const keys=[...exports.keys()];
  output.exports.forEach((entry,i)=>{entry.source=keys[i];});
  return {...output,inferred:true};
}
