import {ts} from '@ink/web-syntax';
import {recordKey,recordShape} from './record-shapes.mjs';

// One nominal Ink type per structural shape, scoped to a public entry and
// its specialized callees. Emit inner declarations first.
export function recordTypes(prefix){
  const names=new Map(),declarations=[];
  function declare(type,inkType){
    if(names.has(type))return names.get(type);
    const entries=recordShape(type);
    if(!entries)return;
    const fields=[...entries].map(([key,t])=>key+':'+inkType(t));
    const id='Shape_'+prefix+'_'+names.size;
    names.set(type,id);
    declarations.push('record '+id+' {'+fields.join(',')+',}');
    return id;
  }
  return {declare,declarations};
}

function keyName(name,fail){
  if(!(ts.isIdentifier(name)||ts.isStringLiteral(name))||!recordKey(name.text))
    fail(name,'Expected a literal Ink record key');
  return name.text;
}
function field(value,key,at,fail){
  const type=recordShape(value.type)?.get(key);
  if(!type)fail(at,'Unknown record field '+key);
  return {type,code:'('+value.code+').'+key};
}
export function bindFields(pattern,value,env,fail,bind){
  if(!recordShape(value.type))fail(pattern,'Expected a record binding');
  for(const item of pattern.elements){
    if(item.dotDotDotToken||item.initializer)fail(item,'Object rest/default needs general bindings');
    const key=keyName(item.propertyName??item.name,fail);
    bind(item.name,field(value,key,item,fail),env,fail);
  }
}

export function recordExpression(node,env,{expression,fail,inkType}){
  if(ts.isObjectLiteralExpression(node)){
    const entries=new Map();
    for(const property of node.properties){
      if(ts.isSpreadAssignment(property)){
        const src=expression(property.expression,env),shape=recordShape(src.type);
        if(!shape)fail(property,'Only exact data records can be spread');
        for(const key of shape.keys())entries.set(key,field(src,key,property,fail));
        continue;
      }
      if(!ts.isPropertyAssignment(property)&&!ts.isShorthandPropertyAssignment(property))
        fail(property,'Only simple data properties can enter a record');
      if(property.objectAssignmentInitializer)fail(property,'Unexpected default in record literal');
      const key=keyName(property.name,fail);
      const x=expression(property.initializer??property.name,env);
      entries.set(key,x);
    }
    const join=prop=>[...entries].map(([k,v])=>k+':'+v[prop]).join(',');
    const type='{'+join('type')+'}',id=inkType(type);
    if(!id)fail(node,'Unsupported or empty record shape');
    return {type,code:id+'{'+join('code')+'}'};
  }
  if(ts.isPropertyAccessExpression(node)||
      ts.isElementAccessExpression(node)&&ts.isStringLiteral(node.argumentExpression)){
    const src=expression(node.expression,env);
    if(!recordShape(src.type))return;
    if(node.questionDotToken)fail(node,'Optional access needs explicit nullable types');
    return field(src,keyName(node.name??node.argumentExpression,fail),node,fail);
  }
}

// Lists of records use at_or only after the caller proved the index valid.
// The default is unreachable but must itself have the exact Ink type.
export function recordDefault(type,inkType){
  if(type==='number')return '0f64';
  if(type==='string')return '""';
  if(type==='boolean')return 'false';
  if(type.endsWith(']'))return '[]';
  const fields=recordShape(type);
  if(!fields||!inkType)return;
  return inkType(type)+'{'+[...fields].map(([k,v])=>k+':'+recordDefault(v,inkType)).join(',')+'}';
}
