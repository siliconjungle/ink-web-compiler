// Parse candidate descriptors and sizes at build time. Only embedded assets,
// numbers and native media predicates take part in runtime selection.
import {parse, toPlainObject} from 'css-tree';
import {imageSize} from 'image-size';
import {Values} from './styles/values.mjs';
import {media, mediaOperand} from './styles/media.mjs';
import {float, quote} from './styles/common.mjs';

const whitespace=/[\t\n\f\r ]/;
const density=/^(?:\d+|\d*\.\d+)(?:[Ee][+-]?\d+)?x$/;
const supported=new Set(['image/gif','image/png','image/jpeg','image/webp','image/svg+xml']);

export function imageType(type) {
  return !type || supported.has(type.split(';')[0].trim().toLowerCase());
}

// A comma inside the URL is data. Commas delimit descriptors only outside
// parentheses. A malformed candidate never consumes the next valid one.
export function candidates(text) {
  const list=[];
  let i=0;
  while(i<text.length) {
    while(i<text.length && (text[i]===',' || whitespace.test(text[i]))) i++;
    const start=i;
    while(i<text.length && !whitespace.test(text[i])) i++;
    const url=text.slice(start,i);
    if (!url) break;
    if (url.endsWith(',')) {
      const ref=url.replace(/,+$/,'');
      if (ref) list.push({ref,width:0,scale:1});
      continue;
    }
    let depth=0;
    const begin=i;
    while(i<text.length) {
      if (text[i]===',' && !depth) break;
      if (text[i]==='(') depth++;
      else if (text[i]===')' && depth) depth--;
      i++;
    }
    const tokens=text.slice(begin,i).split(/[\t\n\f\r ]+/).filter(Boolean);
    let w,h,x,valid=true;
    for (const part of tokens) {
      const n=Number(part.slice(0,-1));
      if (!Number.isFinite(Math.fround(n))) {valid=false; break;}
      if (/^\d+w$/.test(part) && n>0 && w===undefined && x===undefined) w=n;
      else if (/^\d+h$/.test(part) && n>0 && h===undefined && x===undefined) h=n;
      else if (density.test(part) && x===undefined && h===undefined && w===undefined) x=n;
      else {valid=false;break;}
    }
    if (valid && (h===undefined || w!==undefined)) list.push({ref:url,width:w??0,scale:x??1});
  }
  return list;
}

function parsed(ctx,source,context) {
  try {return toPlainObject(parse(source,{context,positions:true}));}
  catch (err) {ctx.error(null,err.message);}
}
function predicate(ctx,source) {
  return source.trim()?media(ctx,parsed(ctx,source,'mediaQueryList')):'true';
}

function sizeList(ctx,source) {
  // Whitespace and commas inside nested math and media functions are not
  // component separators. The final component of each item is its length.
  const rules=[];
  const clean=source.replace(/\/\*[\s\S]*?\*\//g,' ');
  let depth=0,start=0,split=0;
  for(let i=0;i<=clean.length;i++) {
    const c=clean[i];
    if (!depth && (i===clean.length || c===',')) {
      const item=clean.slice(start,i).trimEnd();
      if(item.trim()) {
        const mark=split-start;
        const condition=item.slice(0,mark).trim(),value=item.slice(mark).trim();
        if (value.toLowerCase()!=='auto') {
          const nodes=parsed(ctx,value,'value').children;
          ctx.check(nodes.length===1,nodes[0],'Expected an image source size');
          const length=mediaOperand(ctx,nodes[0],'width');
          rules.push([predicate(ctx,condition),length]);
        }
      }
      start=split=i+1;
    } else if(c==='(') depth++;
    else if (c===')') depth--;
    else if(!depth && whitespace.test(c)) {
      let next=i+1;
      while(next<clean.length && whitespace.test(clean[next])) next++;
      if (next<clean.length && clean[next]!==',') split=next;
      i=next-1;
    }
  }
  ctx.check(depth===0,null,'Unbalanced image source size');
  let expression='m.width';
  for (const [query,value] of rules.reverse()) {
    expression=query==='true'?value:'if '+query+' { '+value+' } else { '+expression+' }';
  }
  return expression;
}
function closure(expression) {
  return '|'+(expression.includes('m.')?'m':'_')+'| '+expression;
}

// Density corrections need intrinsic pixels before the native layout pass.
// Decode only the header in the compiler. A missing or malformed header is
// left to the renderer, which also handles scalable images without a size.
function dimensions(url) {
  const comma=url.indexOf(',');
  if (comma>0 && url.startsWith('data:image/')) {
    try {
      const data=url.slice(comma+1);
      const bytes=url.slice(0,comma).endsWith(';base64')?Buffer.from(data,'base64'):Buffer.from(decodeURIComponent(data));
      const {width,height,orientation}=imageSize(bytes);
      if (Number.isFinite(width) && width>0 && Number.isFinite(height) && height>0)
        return orientation>=5 && orientation<=8?[height,width]:[width,height];
    } catch { /* no reliable intrinsic size */ }
  }
  return [0,0];
}

export function imageProperty(graph,file,tag,attr,text,skip=false) {
  if (tag!=='img' && tag!=='source') return;
  const ctx=new Values({filename:file,diagnostics:[]});
  const value=quote(text);
  switch (attr.toLowerCase()) {
    case 'srcset': {
      const entries=skip?[]:candidates(text).map(({ref,width,scale})=>{
        const url=graph.resource(ref,file);
        return '('+quote(url)+','+[width,scale,...dimensions(url)].map(float).join(',')+')';
      });
      return 'cx.image_candidates('+value+',&['+entries.join(',')+'])';
    }
    case 'sizes': return 'cx.image_sizes('+value+','+closure(sizeList(ctx,text))+')';
    case 'media':
      if (tag==='source') return 'cx.image_media('+value+','+closure(predicate(ctx,text))+')';
  }
}
