import {recordShape} from './record-shapes.mjs';
import {numberValue} from './numeric-values.mjs';

// A numeric input can legitimately be non-finite. Exclude holes, accessors,
// inherited elements and ambiguous shapes before entering a fixed kernel.
const predicates=new Map([
  ['number',value=>typeof value==='number'],
  ['string',value=>typeof value==='string'&&!/[\ud800-\udfff]/u.test(value)],
  ['boolean',value=>typeof value==='boolean']
]);
const invalid=()=>false;
function predicate(type){
  const cached=predicates.get(type);
  if(cached)return cached;
  if(typeof type!=='string')return invalid;
  const fields=recordShape(type);
  if(fields){
    const children=[...fields].map(([name,t])=>[name,predicate(t)]);
    const test=value=>{
      if(!value||typeof value!=='object'||Array.isArray(value))return false;
      const proto=Object.getPrototypeOf(value);
      if(proto!==null&&proto!==Object.prototype)return false;
      const keys=Reflect.ownKeys(value);
      return keys.length===children.length&&children.every(([name,check],i)=>{
        if(keys[i]!==name)return false;
        const d=Object.getOwnPropertyDescriptor(value,name);
        return d?.enumerable&&Object.hasOwn(d,'value')&&check(d.value);
      });
    };
    predicates.set(type,test);
    return test;
  }
  const match=/^(.+)\[(0|[1-9]\d*|)\]$/.exec(type);
  if(!match||+match[2]>4096)return invalid;
  const item=predicate(match[1]),width=match[2]===""?null:+match[2];
  if(item===invalid)return invalid;
  const test=value=>{
    if(!Array.isArray(value)||width!==null&&value.length!==width)return false;
    for(let i=0;i<value.length;i++){
      const entry=Object.getOwnPropertyDescriptor(value,i);
      if(!entry||!Object.hasOwn(entry,'value')||!item(entry.value))return false;
    }
    return true;
  };
  predicates.set(type,test);
  return test;
}
export const matchesShape=(value,type)=>predicate(type)(value);
export function decodeVector(value){
  if(Array.isArray(value))return value.map(decodeVector);
  if(!value||typeof value!=='object'||Object.hasOwn(value,'F64Bits'))return numberValue(value);
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,decodeVector(v)]));
}

const empty={number:0,boolean:false,string:''};
function own(obj,key){
  if(obj==null)throw new TypeError('Missing object for '+key);
  const descriptor=Object.getOwnPropertyDescriptor(obj,key);
  if(!descriptor){
    if(key in Object(obj))throw new TypeError('Inherited property '+key);
    return undefined;
  }
  if(!Object.hasOwn(descriptor,'value'))throw new TypeError('Getter or setter at '+key);
  return descriptor.value;
}
function slot(input,args,captures){
  const {kind,index,type,name,path,optional,presence}=input;
  if(kind==='constant')return name==='Infinity'?Infinity:NaN;
  if(kind==='defined')return args[index]!==undefined;
  if(!['argument','field','capture'].includes(kind))throw new TypeError('Unknown input '+kind);
  let value=kind==='capture'?own(captures,name):args[index];
  if(kind==='field'){
    if(input.empty==='undefined'&&value===undefined||input.empty==='falsy'&&!value)value={};
    for(const key of path)value=own(value,key);
    if(presence)return value!==undefined;
  }
  if(optional&&value===undefined)return empty[type];
  if(!matchesShape(value,type))throw new TypeError('Expected '+type+' for '+(name??('argument '+index)));
  return value;
}

// No eval, implicit conversions or retrying a user callback on errors.
// The caller passes plain data and may refresh lexical inputs between calls.
export function bindTypedInk(functions,entries,captures={}){
  const api=Object.create(null);
  for(const entry of entries){
    const name=entry.source??entry.ink;
    if(Object.hasOwn(api,name))throw new TypeError('Duplicate JavaScript export '+name);
    const fn=functions[entry.ink];
    if(!Object.hasOwn(functions,entry.ink)||typeof fn!=='function')throw new TypeError('Missing Ink export '+entry.ink);
    api[name]=(...args)=>{
      const output=decodeVector(fn(...entry.layout.map(input=>slot(input,args,captures))));
      if(!matchesShape(output,entry.result))throw new TypeError('Unexpected return type for '+name);
      return output;
    };
  }
  return Object.freeze(api);
}
