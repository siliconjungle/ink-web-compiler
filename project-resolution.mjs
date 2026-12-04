import {readFileSync, statSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isBuiltin} from 'node:module';
import {createHash} from 'node:crypto';
import {ts} from '@ink/web-syntax';
import {WebDiagnostic} from '@ink/web-ir';

const sha=b=>createHash('sha256').update(b).digest('hex');
const implementation=sha(readFileSync(import.meta.filename));
const own=(o,k)=>Object.hasOwn(o,k),object=o=>o!==null&&typeof o==='object'&&!Array.isArray(o);
const declaration=p=>/\.d\.(?:ts|mts|cts)$/.test(p);

// Filesystem resolution only: never import a package, run a build script, or
// substitute a framework-specific implementation. Captures are identity inputs,
// not source-equivalence proofs or a persistent filesystem cache.
export function projectResolver({conditions=['import'],compilerOptions={},maxSteps=200000,maxMetadataBytes=4000000}={}) {
  if(!Array.isArray(conditions)||conditions.some(c=>typeof c!=='string'))throw new WebDiagnostic('project-resolution-options','Conditions must be strings');
  if(compilerOptions.customConditions!==undefined&&(!Array.isArray(compilerOptions.customConditions)||compilerOptions.customConditions.some(c=>typeof c!=='string')))throw new WebDiagnostic('project-resolution-options','Custom conditions must be strings');
  if(!Number.isSafeInteger(maxSteps)||maxSteps<1||!Number.isSafeInteger(maxMetadataBytes)||maxMetadataBytes<1)throw new WebDiagnostic('project-resolution-options','Resolution budgets must be positive safe integers');
  const enabled=new Set([...conditions,...(compilerOptions.customConditions??[])]),probes=new Map(),reads=new Map(),packages=new Map();
  let steps=0,metadataBytes=0;
  const options={allowJs:true,moduleResolution:ts.ModuleResolutionKind.Bundler,module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ESNext,...compilerOptions};
  const fail=(code,message,filename)=>{throw new WebDiagnostic(code,message,{filename});};
  function spend(){if(++steps>maxSteps)fail('project-resolution-budget','Package resolution step budget exceeded');}
  function kind(filename){
    spend();filename=path.resolve(filename);let result;
    try{const s=statSync(filename);result=s.isFile()?'file':s.isDirectory()?'directory':'other';}
    catch(e){if(!['ENOENT','ENOTDIR'].includes(e.code))throw e;result='missing';}
    probes.set(filename,{filename,kind:result});return result;
  }
  function read(filename){
    spend();filename=path.resolve(filename);if(reads.has(filename))return reads.get(filename).source;
    const size=statSync(filename).size;if(size>maxMetadataBytes-metadataBytes)fail('project-resolution-budget','Package metadata byte budget exceeded',filename);
    const bytes=readFileSync(filename);metadataBytes+=bytes.length;
    if(metadataBytes>maxMetadataBytes)fail('project-resolution-budget','Package metadata byte budget exceeded',filename);
    const source=bytes.toString('utf8');reads.set(filename,{filename,source,sha256:sha(bytes)});return source;
  }
  function manifest(directory){
    const filename=path.join(directory,'package.json');if(packages.has(filename))return packages.get(filename);
    if(kind(filename)!=='file'){packages.set(filename,null);return null;}
    let value;try{value=JSON.parse(read(filename));}catch(e){if(e instanceof WebDiagnostic)throw e;fail('project-package-config','Invalid package JSON',filename);}
    if(!object(value))fail('project-package-config','Package metadata must be an object',filename);
    const result={directory,filename,value};packages.set(filename,result);return result;
  }
  function scope(parent){
    let directory=path.dirname(parent);
    for(;;){if(path.basename(directory)==='node_modules')return null;const p=manifest(directory);if(p)return p;const next=path.dirname(directory);if(next===directory)return null;directory=next;}
  }
  function fileURL(url){
    if(url.protocol!=='file:')fail('project-host','URL scheme needs an explicit source/host loader: '+url.protocol);
    if(url.search||url.hash)fail('project-url-identity','Distinct query/fragment module identities remain unsupported: '+url.href);
    if(/%2f|%5c/i.test(url.pathname))fail('project-specifier','Encoded path separators are invalid module specifiers');
    try{return fileURLToPath(url);}catch{fail('project-specifier','Invalid file URL: '+url.href);}
  }
  function ready(filename){
    const type=kind(filename);if(type==='directory')fail('project-directory-import','Directory import needs an explicit module filename',filename);
    if(type!=='file')fail('project-resolution','Runtime dependency is missing',filename);
    if(declaration(filename))fail('project-declaration-only','Declarations have no executable runtime implementation',filename);
    return realpathSync(filename);
  }
  function segments(value,code){
    let decoded;try{decoded=decodeURIComponent(value);}catch{fail(code,'Invalid percent encoding in package path');}
    if(decoded.split(/[/\\]/).some(s=>s===''||s==='.'||s==='..'||s.toLowerCase()==='node_modules'))fail(code,'Invalid package path segment: '+value);
  }
  function target(base,value,match,internal,depth=0){
    spend();if(depth>128)fail('project-resolution-budget','Package target nesting budget exceeded',base);
    if(typeof value==='string'){
      if(!value.startsWith('./')){
        if(!internal||value.startsWith('../')||value.startsWith('/')||/^[a-zA-Z][\w+.-]*:/.test(value))fail('project-package-target','Package target must stay within its package: '+value,base);
        return bare(match===null?value:value.replaceAll('*',match),path.join(base,'package.json'));
      }
      segments(value.slice(2),'project-package-target');
      if(match!==null)segments(match,'project-specifier');
      const url=new URL(match===null?value:value.replaceAll('*',match),pathToFileURL(base+path.sep));
      return fileURL(url);
    }
    if(Array.isArray(value)){
      let last=null;
      for(const item of value){try{const found=target(base,item,match,internal,depth+1);if(found===undefined)continue;if(found!==null)return found;last=null;}catch(e){if(e.code!=='project-package-target')throw e;last=e;}}
      if(last)throw last;return null;
    }
    if(object(value)){
      if(Object.keys(value).some(k=>String(k>>>0)===k&&k!=='4294967295'))fail('project-package-config','Integer condition keys are invalid',base);
      for(const key of Object.keys(value))if(key==='default'||enabled.has(key)){const found=target(base,value[key],match,internal,depth+1);if(found!==undefined)return found;}
      return undefined;
    }
    if(value===null)return null;
    fail('project-package-target','Invalid package target value',base);
  }
  function mapping(base,key,map,internal){
    spend();if(key.endsWith('/'))fail('project-specifier','Package subpaths cannot end in a slash',base);
    if(own(map,key)&&!key.includes('*'))return target(base,map[key],null,internal);
    const patterns=Object.keys(map).filter(k=>k.split('*').length===2).sort((a,b)=>b.indexOf('*')-a.indexOf('*')||b.length-a.length);
    for(const pattern of patterns){const [prefix,suffix]=pattern.split('*');if(key.startsWith(prefix)&&key!==prefix&&key.endsWith(suffix)&&key.length>=pattern.length)return target(base,map[pattern],key.slice(prefix.length,key.length-suffix.length),internal);}
    return null;
  }
  function exported(pkg,subpath){
    const value=pkg.value.exports,keys=object(value)?Object.keys(value):[],paths=keys.filter(k=>k.startsWith('.'));
    if(paths.length&&paths.length!==keys.length)fail('project-package-config','Exports cannot mix subpaths and condition keys',pkg.filename);
    let found;
    if(subpath==='.'&&(!paths.length||own(value,'.')))found=target(pkg.directory,paths.length?value['.']:value,null,false);
    else if(paths.length)found=mapping(pkg.directory,subpath,value,false);
    if(found===null||found===undefined)fail('project-package-export','Package subpath is not exported: '+subpath,pkg.filename);
    return found;
  }
  function legacy(directory,metadata,subpath){
    if(subpath!=='.')return fileURL(new URL(subpath,pathToFileURL(directory+path.sep)));
    const main=typeof metadata?.main==='string'?path.resolve(directory,metadata.main):null;
    const candidates=main?[main,...['.js','.json','.node'].map(x=>main+x),...['index.js','index.json','index.node'].map(x=>path.join(main,x))]:[];
    candidates.push(...['index.js','index.json','index.node'].map(x=>path.join(directory,x)));
    for(const candidate of candidates)if(kind(candidate)==='file')return candidate;
    fail('project-resolution','Package has no executable main entry',directory);
  }
  function bare(specifier,parent){
    spend();if(isBuiltin(specifier))fail('project-host','Builtin module requires a host implementation: '+specifier,parent);
    const parts=specifier.split('/'),name=specifier.startsWith('@')?parts.slice(0,2).join('/'):parts[0];
    if(!name||name.startsWith('.')||/[\\%]/.test(name)||name.startsWith('@')&&(!parts[1]||parts[0]==='@'))fail('project-specifier','Invalid package specifier: '+specifier,parent);
    const subpath='.'+specifier.slice(name.length),self=scope(parent);
    if(self?.value.name===name&&self.value.exports!=null)return exported(self,subpath);
    let directory=path.dirname(parent);
    for(;;){
      const base=path.join(directory,'node_modules',name);
      if(kind(base)==='directory'){const pkg=manifest(base);return pkg?.value.exports!=null?exported(pkg,subpath):legacy(base,pkg?.value,subpath);}
      const next=path.dirname(directory);if(next===directory)break;directory=next;
    }
    fail('project-resolution','Unresolved runtime package: '+specifier,parent);
  }
  function internal(specifier,parent){
    spend();if(specifier==='#'||specifier.startsWith('#/'))fail('project-specifier','Invalid package import: '+specifier,parent);
    const pkg=scope(parent);if(pkg&&object(pkg.value.imports)){const found=mapping(pkg.directory,specifier,pkg.value.imports,true);if(found!=null)return found;}
    fail('project-package-import','Package import is not defined: '+specifier,parent);
  }
  const host={...ts.sys,fileExists:f=>kind(f)==='file',directoryExists:f=>kind(f)==='directory',readFile:f=>kind(f)==='file'?read(f):undefined};
  function resolve(specifier,parent){
    if(typeof specifier!=='string'||!specifier)fail('project-specifier','Import specifier must be nonempty',parent);
    let filename;
    if(specifier.startsWith('#'))filename=internal(specifier,parent);
    else if(/^(?:\.\/|\.\.\/|\/|file:)/.test(specifier)){
      filename=fileURL(new URL(specifier,pathToFileURL(parent)));
      if(kind(filename)==='missing'){
        const found=ts.resolveModuleName(specifier,parent,options,host).resolvedModule;
        if(found)filename=found.resolvedFileName;
      }
    } else if(/^[a-zA-Z][\w+.-]*:/.test(specifier))fail('project-host','URL import requires a host/source loader: '+specifier,parent);
    else {
      // Keep explicitly configured source aliases; an external TypeScript
      // declaration result must never replace runtime package selection.
      const alias=options.paths||options.baseUrl?ts.resolveModuleName(specifier,parent,options,host).resolvedModule:null;
      filename=alias&&!alias.isExternalLibraryImport?alias.resolvedFileName:bare(specifier,parent);
    }
    return ready(filename);
  }
  function format(filename,source){
    const extension=path.extname(filename);
    if(extension==='.cjs'||extension==='.cts')return 'commonjs';
    if(extension!=='.js')return ['.mjs','.mts','.ts','.jsx','.tsx'].includes(extension)?'module':'asset';
    const type=scope(filename)?.value.type;if(type==='module'||type==='commonjs')return type;
    const tree=ts.createSourceFile(filename,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    if(ts.isExternalModule(tree))return 'module';
    const wrapper=new Set(['require','exports','module','__filename','__dirname']);
    function binding(name){return ts.isIdentifier(name)?wrapper.has(name.text):name.elements.some(e=>!ts.isOmittedExpression(e)&&binding(e.name));}
    for(const node of tree.statements){
      if(ts.isClassDeclaration(node)&&node.name&&wrapper.has(node.name.text))return 'module';
      if(ts.isVariableStatement(node)&&(node.declarationList.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const))&&node.declarationList.declarations.some(d=>binding(d.name)))return 'module';
    }
    let module=false;
    function inspect(node,functionDepth){
      if(ts.isMetaProperty(node)&&node.keywordToken===ts.SyntaxKind.ImportKeyword)module=true;
      if(functionDepth===0&&(ts.isAwaitExpression(node)||ts.isForOfStatement(node)&&node.awaitModifier))module=true;
      ts.forEachChild(node,child=>inspect(child,functionDepth+(ts.isFunctionLike(node)?1:0)));
    }
    inspect(tree,0);return module?'module':'commonjs';
  }
  function capture(){return {format:'ink-web-runtime-resolution-v1',implementation_sha256:implementation,conditions:[...enabled].sort(),typescript_version:ts.version,compiler_options:options,budgets:{max_steps:maxSteps,max_metadata_bytes:maxMetadataBytes},metadata:[...reads.values()].sort((a,b)=>a.filename.localeCompare(b.filename)),probes:[...probes.values()].sort((a,b)=>a.filename.localeCompare(b.filename)),scope:'Runtime package selection and captured filesystem inputs only; no package execution, module source equivalence, complete host/bundler support or persistent cache claim.'};}
  return {resolve,capture,format};
}
