import {readFileSync, existsSync} from 'node:fs';
import {basename, dirname, extname, isAbsolute, relative, resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {ts, parseScript, scriptAst} from '@ink/web-syntax';
import {raise as raiseHTML} from '@ink/raising-html';
import {validateUnit, WebDiagnostic} from '@ink/web-ir';
import * as css from 'css-tree';
import {viewProgram} from './typecheck.mjs';
import {compileDynamic} from './styles/dynamic.mjs';
import {Generator, quote} from './generate.mjs';
import {compileStyles,compileInline,raiseStyles as raiseCSS} from './styles.mjs';

const hash = input => createHash('sha256').update(input).digest('hex');
const dialects = {'.js':'javascript','.mjs':'javascript','.jsx':'jsx','.tsx':'tsx','.ts':'typescript','.mts':'typescript','.html':'html','.htm':'html','.css':'css'};
const supported = new Set(Object.values(dialects));
const frameworks = new Set(['react','preact','preact/compat','preact/hooks']);
const names = new Set(['Component','PureComponent','Fragment','StrictMode','use','useState','useReducer','useRef','createRef','useImperativeHandle','Children','useMemo','useCallback','useEffect','useLayoutEffect','useInsertionEffect','useId','memo','forwardRef','startTransition','createContext','useContext','isValidElement','createElement','cloneElement']);
const resources = {'.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.avif':'image/avif','.ico':'image/x-icon','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.otf':'font/otf'};
const unitless = new Set('animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth boxFlex boxFlexGroup boxOrdinalGroup columnCount columns fillOpacity flex flexGrow flexPositive flexShrink flexNegative flexOrder floodOpacity fontWeight gridArea gridRow gridRowEnd gridRowStart gridColumn gridColumnEnd gridColumnStart lineClamp WebkitLineClamp lineHeight opacity order orphans scale stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth tabSize widows zIndex zoom'.split(' '));
const literal = text => `V::Lit(${quote(text)})`;
function error(message,filename) {throw new WebDiagnostic('view-source',message,{filename});}
function localFile(ref,base) {
  const url=new URL(ref,pathToFileURL(base));
  if (url.protocol!=='file:' || url.hostname || url.search || url.hash)
    error(`Use a local compiled resource instead of ${ref}`,base);
  return fileURLToPath(url);
}

class Graph {
  constructor(filename,options) {
    this.entry=filename;
    this.options=options;
    this.generator=new Generator(this);
    this.files=new Map();
    this.modules=new Map();
    this.namespaces=new Map();
    this.frameworks=new Map();
    this.building=new Set();
    this.styles=[];
    this.inline=[];
    this.init=[];
    this.title=options.title;
    this.seenCss=new Map();
  }
  relative(filename) {return relative(dirname(this.entry),filename).split(sep).join('/');}
  record(file,source,dialect,identity) {
    const name=this.relative(file);
    this.files.set(file,{file:name,dialect,bytes:Buffer.byteLength(source),sha256:hash(source),identity});
  }
  read(file) {
    try {return readFileSync(file);}
    catch (err) {error(`Cannot read ${file} (${err.code})`,file);}
  }
  resource(ref,base) {
    if (!ref || ref.startsWith('#') || ref.startsWith('data:')) return ref;
    const file=localFile(ref,base);
    const type=resources[extname(file).toLowerCase()];
    if (!type) error(`Unsupported resource ${ref}`,file);
    const bytes=this.read(file);
    this.record(file,bytes,type);
    return `data:${type};base64,${bytes.toString('base64')}`;
  }
  inlineCSS(text,file) {
    if (/url\s*\(/i.test(text)) {
      const declarations=css.parse(text,{context:'declarationList'});
      css.walk(declarations,n=>{if (n.type==='Url') n.value=this.resource(n.value,file);});
      text=css.generate(declarations);
    }
    const result=compileInline(text,{filename:file});
    const index=this.inline.length;
    this.inline.push(result);
    return index;
  }
  dynamicObject(obj,expr) {
    const filename=obj.getSourceFile().fileName;
    return compileDynamic(obj,{filename,unitless,mixed:true,checker:this.program.getTypeChecker(),checkedSource:this.program.getSourceFile(filename),
      expr,resource:ref=>this.resource(ref,filename)});
  }
  inlineObject(obj) {
    if(!ts.isObjectLiteralExpression(obj)) return;
    let text='';
    for (const p of obj.properties) {
      if (!ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name)) return;
      const k=p.name.text;
      const v=p.initializer;
      if (v.kind===ts.SyntaxKind.NullKeyword || v.kind===ts.SyntaxKind.FalseKeyword) continue;
      let value;
      if (ts.isNumericLiteral(v) || ts.isPrefixUnaryExpression(v) && v.operator===ts.SyntaxKind.MinusToken && ts.isNumericLiteral(v.operand)) {
        value=v.getText();
        if (Number(value)!==0 && !unitless.has(k) && !k.startsWith('--')) value+='px';
      } else if (ts.isStringLiteralLike(v)) value=v.text;
      else return;
      if (!value) continue;
      const prop=k.startsWith('--')?k:k.replace(/[A-Z]/g,c=>'-'+c.toLowerCase()).replace(/^ms-/,'-ms-');
      text+=`${prop}:${value};`;
    }
    return this.inlineCSS(text,obj.getSourceFile().fileName);
  }
  css(text,file,modular=false) {
    const unit=raiseCSS(text,{filename:file});
    if (unit.diagnostics.length) {
      const d=unit.diagnostics[0];
      throw new WebDiagnostic('view-css',d.message,{filename:file,line:d.line,column:d.column,start:d.offset});
    }
    const tree=css.fromPlainObject(structuredClone(unit.tree));
    const imports=[];
    const classes=new Map();
    const prefix='ink_'+hash(this.relative(file)+'\n'+text).slice(0,9)+'_';
    const graph=this;
    css.walk(tree,function(n,item,list) {
      if(n.type==='Atrule' && n.name.toLowerCase()==='import') {
        const arg=n.prelude?.children.first;
        if (!arg || !['String','Url'].includes(arg.type) || n.prelude.children.size!==1)
          error('Expected a local @import without conditions',file);
        imports.push(localFile(arg.value,file));
        list.remove(item);
      } else if(n.type==='Url') n.value=graph.resource(n.value,file);
      else if (modular && (n.type==='ClassSelector'||n.type==='IdSelector')) {
        const key=n.name;
        n.name=prefix+key;
        classes.set(key,n.name);
      }
    });
    for (const imported of imports) this.styleFile(imported);
    this.styles.push(css.generate(tree));
    return classes;
  }
  styleFile(file,source) {
    if (this.seenCss.has(file)) return this.seenCss.get(file);
    const text=source??this.read(file).toString();
    this.record(file,text,'css',raiseCSS(text,{filename:file}).identity);
    this.seenCss.set(file,new Map());
    const classes=this.css(text,file,/\.module\.css$/i.test(file));
    this.seenCss.set(file,classes);
    return classes;
  }
  asset(file) {
    const map=new Map();
    if (extname(file).toLowerCase()==='.css') {
      const classes=this.styleFile(file);
      for (const [key,value] of classes) map.set(key,literal(value));
      map.set('default',`cx.object(&[${[...classes].map(([k,v])=>`(${quote(k)},${literal(v)})`)}])`);
    } else map.set('default',literal(this.resource(pathToFileURL(file).href,file)));
    return map;
  }
  html(unit) {
    const file=this.entry;
    this.record(file,unit.source,'html',unit.identity);
    const visit=node=>{
      if (node.nodeName==='#text') return literal(node.value);
      if (!node.tagName) return;
      const tag=node.tagName;
      const attr=key=>node.attrs.find(a=>a.name===key)?.value;
      const contents=()=>node.childNodes.map(c=>c.value??'').join('');
      if (tag==='style') {
        const q=attr('media');
        this.css(q?`@media ${q}{${contents()}}`:contents(),file);
        return;
      }
      if (tag==='link' && attr('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')) {
        const path=localFile(attr('href'),file);
        if (!attr('media')) this.styleFile(path);
        else {
          const source=this.read(path).toString();
          this.record(path,source,'css');
          this.css(`@media ${attr('media')}{${source}}`,path);
        }
        return;
      }
      if (tag==='title') this.title??=contents();
      if (['script','iframe','object','embed','base'].includes(tag) || tag==='template')
        error(`Unsupported <${tag}> in compiled HTML`,file);
      const entries=[];
      for (const a of node.attrs) {
        const key=a.prefix?`${a.prefix}:${a.name}`:a.name;
        if (/^on/i.test(key)||key.startsWith('__ink')) error(`Event source in '${key}' requires a compiled component`,file);
        if (key==='style') {
          entries.push(`("style",cx.inline_style(${this.inlineCSS(a.value,file)}))`);
          continue;
        }
        let value=a.value;
        if ((key==='src' && ['input','img','source'].includes(tag)) || tag==='image' && key.endsWith('href'))
          value=this.resource(value,file);
        entries.push(`(${quote(key)},${literal(value)})`);
      }
      const children=(node.childNodes??[]).map(visit).filter(Boolean);
      if (children.length) entries.push(`("children",cx.array(vec![${children}]))`);
      return `cx.component(${literal(tag)},cx.object(&[${entries}]))`;
    };
    const root=unit.tree.childNodes.find(n=>n.tagName==='html');
    if (!root) error('Expected a full HTML document',file);
    return visit(root);
  }
  resolve(spec,source) {
    const file=source.fileName;
    const local=spec.text;
    const parsed=this.program.getSourceFile(file);
    // Resolution runs against the original TypeScript project. The emitter
    // reads only validated source IR, so join the imports by source offset.
    const site=parsed.statements.find(n=>n.moduleSpecifier?.pos===spec.pos)?.moduleSpecifier;
    const resolved=site && this.program.getResolvedModuleFromModuleSpecifier(site)?.resolvedModule;
    let path=resolved?.resolvedFileName;
    if (path && this.assets.has(path)) path=this.assets.get(path);
    if (path?.endsWith('.d.ts') && existsSync(path.slice(0,-5))) path=path.slice(0,-5);
    if (path && !path.endsWith('.d.ts')) return path;
    if (/^\.{1,2}\//.test(local)) {
      const abs=resolve(dirname(file),local);
      for (const ext of ['',...Object.keys(dialects)]) if (existsSync(abs+ext)) return abs+ext;
    }
    this.generator.fail(spec,`The native linker needs source for '${local}'`);
  }
  jsxSettings(source) {
    const file=source.fileName;
    if (!/\.[jt]sx$/i.test(file) && !source.statements.some(n=>n.transformFlags & ts.TransformFlags.ContainsJsx)) return;
    const pragmas=this.program.getSourceFile(file)?.pragmas;
    const pragma=name=>{
      const p=pragmas?.get(name);
      return (Array.isArray(p)?p.at(-1):p)?.arguments?.factory;
    };
    const report=this.settings;
    const mode=pragma('jsxruntime')??report.jsxRuntime;
    const custom=pragma('jsximportsource');
    const classic=mode==='classic' && !custom;
    if (classic) return {
      factory:pragma('jsx')??report.jsxFactory??'React.createElement',
      fragment:pragma('jsxfrag')??report.jsxFragmentFactory??'React.Fragment'
    };
    const lib=custom??report.jsxImportSource??'react';
    if (['react','preact','preact/compat'].includes(lib)) return;
    const dev=mode==='automatic-dev';
    const spec=lib+(dev?'/jsx-dev-runtime':'/jsx-runtime');
    const target=ts.resolveModuleName(spec,file,this.program.getCompilerOptions(),ts.sys).resolvedModule?.resolvedFileName;
    if (!target || /\.d\.[cm]?ts$/.test(target)) error(`The native JSX runtime needs source for '${spec}'`,file);
    const exports=this.module(target);
    return {runtime:this.namespace(exports),dev,exports,spec};
  }
  namespace(dep) {
    if (!this.namespaces.has(dep)) {
      // Each importer observes a single read-only module namespace. Values
      // are read from live cells even when re-exported through a barrel.
      const ns=this.generator.uid('namespace');
      const entries=[...dep].sort(([a],[b])=>a<b?-1:a>b?1:0)
        .map(([k,v])=>`(${quote(k)},${v.slot??`cx.exported(${v})`})`);
      this.init.push(`let ${ns}=cx.namespace(&[${entries}]);\n`);
      this.namespaces.set(dep,ns);
    }
    return this.namespaces.get(dep);
  }
  dependency(node,source) {
    const spec=node.moduleSpecifier;
    if (this.frameworks.has(spec.text)) return this.frameworks.get(spec.text);
    if (/^(react|preact)\/jsx(-dev)?-runtime$/.test(spec.text)) {
      const runtime=new Map([['Fragment','V::Null']]);
      for (const name of (spec.text.endsWith('/jsx-dev-runtime')?['jsxDEV']:['jsx','jsxs']))
        runtime.set(name,`cx.react(${quote(name)})`);
      this.frameworks.set(spec.text,runtime);
      return runtime;
    }
    if (spec.text==='react-dom/client' || spec.text==='react-dom') {
      this.renderer=true;
      const [key,expr]=spec.text==='react-dom/client'?['createRoot','cx.create_root()']:['render','cx.render_into()'];
      const map=new Map([[key,expr],['default',`cx.object(&[("${key}",${expr})])`]]);
      this.frameworks.set(spec.text,map);
      return map;
    }
    if (frameworks.has(spec.text)) {
      const result=new Map([...names].map(k=>[k,`cx.react(${quote(k)})`]));
      result.set('default','cx.framework()');
      if (spec.text==='preact') {
        result.set('h','cx.react("createElement")');
        result.set('render','cx.render_into()');
        this.renderer=true;
      }
      this.frameworks.set(spec.text,result);
      return result;
    }
    const file=this.resolve(spec,source);
    if (resources[extname(file).toLowerCase()] || extname(file).toLowerCase()==='.css') return this.asset(file);
    return this.module(file);
  }
  module(file) {
    if (this.modules.has(file)) return this.modules.get(file);
    if (this.building.has(file)) error('Cyclic native imports require an explicit entry module',file);
    this.building.add(file);
    const dialect=dialects[extname(file).toLowerCase()];
    if (!dialect || ['html','css'].includes(dialect)) error(`Unsupported native import ${file}`,file);
    const text=this.program.getSourceFile(file)?.text??this.read(file).toString();
    const unit=parseScript(text,{filename:file,dialect});
    this.record(file,text,dialect,unit.identity);
    const source=scriptAst(unit);
    const exports=new Map(),g=this.generator;
    const code=g.module(source.statements,{
      jsx:this.jsxSettings(source),
      imports:(node,scope)=>{
        const decl=node.importClause;
        if (decl?.isTypeOnly) return '';
        if (decl?.namedBindings && ts.isNamedImports(decl.namedBindings) && decl.namedBindings.elements.length &&
            decl.namedBindings.elements.every(n=>n.isTypeOnly) && !decl.name) return '';
        const dep=this.dependency(node,source);
        if (!decl) return '';
        const write=(name,key)=>{
          const init=g.declare(scope,name.text,false);
          const value=key===null ? this.namespace(dep) : dep.get(key);
          if (!value) g.fail(name,`Missing compiled export '${key}' from ${node.moduleSpecifier.text}`);
          if (value.slot) return `let ${scope.resolve(name.text)}=${value.slot};\n`;
          return init+`cx.write(${scope.resolve(name.text)},${value});\n`;
        };
        let prelude=decl.name?write(decl.name,'default'):'';
        const imports=decl.namedBindings;
        if (imports && ts.isNamespaceImport(imports)) prelude+=write(imports.name,null);
        else for(const n of imports?.elements??[]) if (!n.isTypeOnly) prelude+=write(n.name,(n.propertyName??n.name).text);
        return prelude;
      },
      export:(name,variable)=>exports.set(name,{slot:variable}),
      reexport:(node,scope)=>{
        const dep=node.moduleSpecifier?this.dependency(node,source):null;
        if (!node.exportClause) {
          for (const [k,v] of dep) if (k!=='default') exports.set(k,v);
          return;
        }
        if (ts.isNamespaceExport(node.exportClause) && dep) {
          exports.set(node.exportClause.name.text,this.namespace(dep));
          return;
        }
        if (!ts.isNamedExports(node.exportClause)) g.fail(node);
        for (const n of node.exportClause.elements) {
          if (n.isTypeOnly) continue;
          const key=(n.propertyName??n.name).text;
          const id=dep?null:scope.resolve(key);
          const value=dep?.get(key)??(id && {slot:id});
          if (!value) g.fail(n,`Unknown export '${key}'`);
          exports.set(n.name.text,value);
        }
      }
    });
    this.init.push(code);
    this.building.delete(file);
    this.modules.set(file,exports);
    return exports;
  }
  build(dialect,source,unit) {
    let root, types;
    if (dialect==='html') root=this.html(unit??raiseHTML(source??this.read(this.entry).toString(),{filename:this.entry}));
    else if (dialect==='css') {
      this.styleFile(this.entry,source);
      root='V::Null';
    } else {
      const result=viewProgram(this.entry,{...this.options,source});
      this.program=result.program;
      this.assets=result.assets;
      types=result.report;
      this.settings=types;
      const exports=this.module(this.entry);
      const key=this.options.entry??(exports.has('default')?'default':'App');
      const selected=exports.get(key);
      root=selected?.slot?`cx.read(${selected.slot})`:selected;
      if (!this.options.entry && this.containerId && this.renderer) root='cx.require_mount()?';
      if (!root) error(`Export a default component or choose an exported component with --entry (requested '${key}')`,this.entry);
    }
    const styles=compileStyles(this.styles.join('\n'),{filename:this.relative(this.entry)});
    const title=this.title || basename(this.entry,extname(this.entry));
    const rust=`// Generated by @ink/web-compiler. Rebuild from the source project to edit.
#![allow(non_snake_case, unused_imports, unused_variables, unreachable_code, unused_braces, unused_mut)]
use ink_web_render::{Cx,V,Result,Program,StyleBook,arg,styles as css};

pub fn program()->Program{
    Program{title:${quote(title)},start,styles}
}

fn styles()->Result<StyleBook>{
    Ok(StyleBook{sheet:${styles.rust},inline:vec![${this.inline.map(f=>f.rust)}]})
}

fn start(cx:&Cx)->Result<V>{
    ${this.init.join('\n')}
    Ok(${root})
}

${this.generator.functions.join('\n\n')}
`;
    const metadata={format:'ink-web-native-v1',entry:this.relative(this.entry),title,
      inputs:[...this.files.values()],functions:this.generator.locations,typescript:types?.typescript,
      styles:{rules:styles.rules,selectors:styles.selectors,declarations:styles.declarations,
        conditions:styles.conditions,inline:this.inline.length},
      rust_sha256:hash(rust)};
    return {format:metadata.format,rust,metadata};
  }
}

export function compileView(input,options={}) {
  let unit;
  if (typeof input!=='string') unit=validateUnit(input,supported);
  const raw=unit?.filename??input;
  const filename=options.filename??(raw==='<source>'?`entry.${Object.keys(dialects).find(k=>dialects[k]===unit.dialect)?.slice(1)}`:raw);
  if (typeof filename!=='string'||!filename) error('Expected a native view filename',filename);
  const file=resolve(filename);
  const dialect=dialects[extname(file).toLowerCase()];
  if (!dialect || unit && dialect!==unit.dialect) error('Expected an HTML, CSS, JSX, TSX or script file of the captured dialect',file);
  if (unit && options.source!==undefined) error('Supply a captured unit or source, not both',file);
  return new Graph(file,options).build(dialect,unit?.source??options.source,unit);
}
