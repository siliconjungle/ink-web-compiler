// Resolve @import in the view graph. The standalone CSS compiler never reads
// files. Preserve the position of each occurrence, including repeated imports
// under different layers or media queries. Only a cycle on this path is cut.
import * as css from 'css-tree';
import {WebDiagnostic} from '@ink/web-ir';
import {raiseStyles,acceptsConditions} from '../styles.mjs';
import {id,isFunc} from './common.mjs';

function error(file,node,message) {
  const {line=1,column=1,offset:start=0}=node?.loc?.start ?? {};
  throw new WebDiagnostic('view-css',message,{filename:file,line,column,start});
}

function parse(text,filename) {
  const unit=raiseStyles(text,{filename});
  if (unit.diagnostics.length) {
    const d=unit.diagnostics[0];
    throw new WebDiagnostic('view-css',d.message,{filename,line:d.line,column:d.column,start:d.offset});
  }
  return unit;
}

function importGate(unit,node) {
  const bad=msg=>error(unit.filename,node,msg);
  const [source,...parts]=node.prelude?.children ?? [];
  if (node.block || !['String','Url'].includes(source?.type) || !source.value) {
    bad('Expected a local stylesheet for @import');
  }
  let layer,condition,query;
  if (id(parts[0])==='layer') {
    parts.shift();
    layer='';
  } else if (isFunc(parts[0],'layer')) {
    const arg=parts.shift();
    if (arg.children.length!==1 || arg.children[0].type!=='Layer') bad('Expected a layer name');
    layer=arg.children[0].name;
  }
  if (isFunc(parts[0],'supports')) {
    const arg=parts.shift();
    if (arg.children.length!==1) bad('Expected one supports condition');
    condition=arg.children[0];
  }
  if (parts[0]?.type==='MediaQueryList') query=parts.shift();
  if (parts.length) bad('Invalid @import condition order');
  if (!acceptsConditions(unit,condition,query)) return;
  return {ref:source.value,layer,query};
}

function wrapper(name,condition,children,loc) {
  return {type:'Atrule',name,loc,
    prelude:condition ? {type:'AtrulePrelude',children:[condition],loc} : null,
    block:{type:'Block',children,loc}};
}

export function expandStyles(source,options) {
  const {filename,resolve,read,record,prefix,modular=false,media}=options;
  const classes=new Map(), cache=new Map(), active=new Set();
  let remaining=4096;
  function expand(text,unit,isModule,root=false) {
    const file=unit.filename;
    const namespace=isModule && prefix(file,text);
    const output=[];
    active.add(file);
    let importsAllowed=true;
    for (const child of unit.tree.children) {
      if (child.type==='Comment') continue;
      const name=child.type==='Atrule' && child.name.toLowerCase();
      if (name==='charset' && !output.length && importsAllowed && !child.block) {
        // Sources have already been decoded by the project graph.
        continue;
      }
      if (name==='import') {
        if (!importsAllowed) error(file,child,'@import must precede style rules and layer blocks');
        const gate=importGate(unit,child);
        if (!gate) continue;
        const next=resolve(gate.ref,file);
        let body=[];
        if (!active.has(next)) {
          // Bound both deep chains and the exponential fanout of a repeated
          // import graph before it can exhaust the stylesheet compiler.
          if (--remaining<0 || active.size>=64) error(file,child,'CSS import expansion budget exceeded');
          if (!cache.has(next)) {
            const imported=read(next);
            const parsed=parse(imported,next);
            record(next,imported,'css',parsed.identity);
            cache.set(next,{text:imported,unit:parsed});
          }
          const item=cache.get(next);
          body=expand(item.text,item.unit,/\.module\.css$/i.test(next));
        }
        if (gate.layer!==undefined) {
          const layer=gate.layer && {type:'LayerList',loc:child.loc,
            children:[{type:'Layer',name:gate.layer,loc:child.loc}]};
          body=[wrapper('layer',layer,body,child.loc)];
        }
        if (gate.query) body=[wrapper('media',gate.query,body,child.loc)];
        for (const rule of body) output.push(rule);
        continue;
      }
      if (name!=='layer' || child.block) importsAllowed=false;
      const node=css.fromPlainObject(structuredClone(child));
      css.walk(node,n=>{
        if (n.type==='Atrule' && n.name.toLowerCase()==='import') {
          error(file,n,'@import must be at the top level of a stylesheet');
        }
        if (isModule && (n.type==='ClassSelector'||n.type==='IdSelector')) {
          const key=n.name;
          n.name=namespace+key;
          if (root) classes.set(key,n.name);
        }
      });
      output.push(css.toPlainObject(node));
    }
    active.delete(file);
    return output;
  }
  let query;
  if (media?.trim()) {
    try {
      query=css.toPlainObject(css.parse(media,{context:'mediaQueryList',positions:true,filename}));
    } catch {
      error(filename,null,'Invalid stylesheet media attribute');
    }
  }
  const unit=parse(source,filename);
  const children=expand(source,unit,modular,true);
  return {children:query ? [wrapper('media',query,children,query.loc)] : children,classes};
}
