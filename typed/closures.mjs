// Convert a closure's reads into typed inputs sampled by the caller. Never
// retain a live host object or infer a method call from a property name.
import {ts} from '@ink/web-syntax';
import {intrinsic,outerData} from './bindings.mjs';
import {emitScalarInk} from './scalar.mjs';
import {inferVectorTypes} from './vectors.mjs';
import {inferStringTypes} from './strings.mjs';
import {inferRecordTypes} from './infer-records.mjs';

export function closureInputs(fn){
  const inputs=new Map();
  function visit(node){
    if(ts.isFunctionLike(node))return;
    if(ts.isIdentifier(node)){
      const p=node.parent;
      if(ts.isPropertyAccessExpression(p)&&p.name===node||ts.isPropertyAssignment(p)&&p.name===node||
         ts.isBindingElement(p)&&p.propertyName===node||ts.isCallExpression(p)&&p.expression===node)return;
      if(intrinsic(node)||!outerData(node,fn))return;
      inputs.set(node.text,node);
    }
    ts.forEachChild(node,visit);
  }
  if(fn.body)visit(fn.body);
  return inputs;
}

export function inferredSignature(fn){
  return inferRecordTypes(fn,inferStringTypes(fn,inferVectorTypes(fn)));
}
export function inferClosure(fn){
  const names=closureInputs(fn);
  const probe={parameters:[...fn.parameters,...Array.from(names.values(),name=>({name}))],body:fn.body};
  const signature=inferredSignature(probe);
  const types=signature.slice(0,fn.parameters.length);
  const environment=Object.fromEntries(Array.from(names.keys(),(name,i)=>[name,signature[types.length+i]]));
  return {types,environment};
}

// Only a reviewed explicit signature may be installed. inferClosure is for
// the comparison corpus and for suggesting inputs to an adapter author.
export function emitClosureInk(fn,name,{types,environment,math=true}){
  const available=closureInputs(fn);
  const inputs=Object.keys(environment);
  if(!inputs.length||inputs.some(key=>!available.has(key)))throw new SyntaxError('Expected enclosing lexical inputs');
  const result=emitScalarInk(fn,name,{types,math,link:true,environment});
  return {...result,inputs};
}
