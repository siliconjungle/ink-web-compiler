// Canonical shape spelling is shared by the compiler and the JS bridge.
// Keep insertion order because spreading a record exposes that order.
const reserved=new Set(['__proto__','F64Bits','F32Bits','fn','pub','record','import','let','if','else','for','in',
  'while','var','return','true','false','as','module','enum','match','type']);
export const recordKey=name=>/^[A-Za-z][A-Za-z0-9_]*$/.test(name)&&!reserved.has(name);

export function recordShape(type){
  if(typeof type!=='string'||type.length>8192||type[0]!=='{'||!type.endsWith('}'))return;
  let i=0,fields=0;
  const token=/[A-Za-z][A-Za-z0-9_]*/y,width=/\[(0|[1-9][0-9]*|)\]/y;
  const word=()=>{token.lastIndex=i;const name=token.exec(type)?.[0];if(name)i=token.lastIndex;return name;};
  function read(level){
    if(level>24||type[i++]!=='{')return;
    const entries=new Map();
    do{
      const key=word();
      if(!key||!recordKey(key)||++fields>256||entries.has(key)||type[i++]!==':')return;
      const start=i;
      if(type[i]==='{'){if(!read(level+1))return;}
      else if(!['number','string','boolean'].includes(word()))return;
      while(type[i]==='['){
        width.lastIndex=i;
        const match=width.exec(type);
        if(!match||Number(match[1])>4096)return;
        i=width.lastIndex;
      }
      entries.set(key,type.slice(start,i));
      if(type[i]==='}'){i++;return entries;}
    }while(type[i++]===',');
  }
  const entries=read(0);
  if(i===type.length)return entries;
}
