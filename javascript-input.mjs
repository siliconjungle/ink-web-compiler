// Standalone JavaScript source driver for ink build. Import graphs are
// inspected as source. No JavaScript from the input is executed here.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,resolve,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {WebDiagnostic} from '@ink/web-ir';
import {raise} from '@ink/raising-javascript';
import {emitAutomaticInk} from './typed/automatic.mjs';
import {emitTypedInk} from './typed.mjs';
import {emitSemanticInk} from './semantic.mjs';
import {loadProject} from './project.mjs';
import {emitProjectInk} from './project-semantic.mjs';

export function emitJavaScriptInput(text,{filename='input.js',mode='auto',entries,project=false,reserved}={}){
  if(!['auto','typed','machine'].includes(mode))throw new TypeError('Expected auto, typed or machine mode');
  if(entries!==undefined&&(mode==='machine'||project))throw new TypeError('Entry signatures select typed single-file emission');
  if(project){
    if(mode==='typed')throw new TypeError('A linked project currently requires machine mode');
    return {...emitProjectInk(loadProject(filename)),mode:'machine'};
  }
  const unit=raise(text,{filename});
  if(entries!==undefined)return {...emitTypedInk(unit,{entries}),mode:'typed'};
  let reason;
  if(mode!=='machine'){
    try{return {...emitAutomaticInk(unit,reserved),mode:'typed'};}
    catch(error){
      if(mode==='typed'||!error.code?.startsWith('ink-typed-'))throw error;
      reason=error;
    }
  }
  try{return {...emitSemanticInk(unit),mode:'machine'};}
  catch(error){
    if(!reason||!error.code)throw error;
    throw new WebDiagnostic(error.code,error.message+' (typed route: '+reason.message+')',error.location??reason.location);
  }
}

const inkImport=/^import ("(?:\\.|[^"\\])*") as (\w+);/gm;
const simple=/^[a-zA-Z0-9_-]+[.]ink$/;
function collect(source,files={}){
  const artifacts=new Map();
  function capture(path,contents){
    const name=basename(path);
    if(!simple.test(name))throw new Error('Unexpected generated Ink module '+name);
    if(artifacts.has(name)){
      if(artifacts.get(name)!==contents)throw new Error('Conflicting Ink modules '+name);
      return;
    }
    artifacts.set(name,contents);
    for(const [,str] of contents.matchAll(inkImport)){
      const relative=JSON.parse(str);
      if(isAbsolute(relative)||!simple.test(relative))throw new Error('Unexpected library import '+relative);
      const next=join(dirname(path),relative);
      if(!artifacts.has(relative))capture(next,files[relative]??readFileSync(next,'utf8'));
    }
  }
  for(const [name,body] of Object.entries(files)){
    if(!/^raised-[a-f0-9]{64}-(?:code|functions|names)-\d+\.ink$/.test(name))throw new Error('Invalid generated file');
    artifacts.set(name,body);
  }
  function relative(body){
    return body.replace(inkImport,(_,str,alias)=>{
      const file=JSON.parse(str),name=basename(file);
      if(isAbsolute(file))capture(file,readFileSync(file,'utf8'));
      else if(!simple.test(file)||!artifacts.has(file))throw new Error('Missing generated module '+file);
      return 'import '+JSON.stringify(name)+' as '+alias+';';
    });
  }
  for(const [key,value] of Object.entries(files))artifacts.set(key,relative(value));
  return {local:relative(source),artifacts};
}
function putSupport(out,stage,files){
  const hash=createHash('sha256');
  for(const [name,text] of files){
    hash.update(JSON.stringify([name,Buffer.byteLength(text)])).update(text);
    writeFileSync(join(stage,name),text,{flag:'wx'});
  }
  const name='ink-deps-'+hash.digest('hex').slice(0,24),dest=join(dirname(out),name);
  if(!existsSync(dest))renameSync(stage,dest);
  for(const [key,text] of files)if(readFileSync(join(dest,key),'utf8')!==text)
    throw new Error('Existing dependency differs from generated contents: '+key);
  return name;
}
function wrapper(translation,folder){
  const names=translation.exports.map((e,i)=>{
    const name=e.source??e.ink;
    return 'const entry'+i+'=bindings['+JSON.stringify(name)+'];\nexport {entry'+i+' as '+JSON.stringify(name)+'};';
  });
  return ['import {functions} from "./'+folder+'/compiled.mjs";',
    'import {bindTypedInk} from "./'+folder+'/bridge.mjs";',
    'const bindings=bindTypedInk(functions,'+JSON.stringify(translation.exports)+');',...names,''].join('\n');
}

export function buildJavaScriptInput(input,{target='ink',output,compiler=process.env.INK,mode='auto',entries,project=false}={}){
  if(!output||!['ink','javascript','rust'].includes(target))throw new TypeError('Expected --target ink|javascript|rust and -o OUTPUT');
  const filename=resolve(input),out=resolve(output);
  if(filename===out)throw new Error('Output would replace the input module');
  const text=readFileSync(filename,'utf8');
  if(!compiler)throw new Error('Supply the Ink compiler executable with --compiler or INK');
  const reserved=mode==='machine'||entries?new Set():new Set(
    JSON.parse(execFileSync(compiler,['reference'],{encoding:'utf8',maxBuffer:4_000_000})).builtins.map(b=>b.name));
  const translated=emitJavaScriptInput(text,{filename,mode,entries,project,reserved});
  if(target==='javascript'&&translated.exports.some(e=>e.layout?.some(s=>s.kind==='capture')))
    throw new Error('External captures require explicit bindTypedInk bindings');
  const {local,artifacts}=collect(translated.source,translated.files);
  const js=translated.mode==='typed'&&target==='javascript';
  mkdirSync(dirname(out),{recursive:true});
  const scratch=mkdtempSync(join(dirname(out),'.ink-input-'));
  try{
    const stage=join(scratch,'deps'),entry=join(scratch,'raised.ink'),result=join(scratch,'result');
    mkdirSync(stage);
    const heading=translated.mode==='typed'?'// Typed JavaScript ABI '+JSON.stringify(translated.exports)+'\n':'';
    const source=heading+local.replace(inkImport,(_,str,alias)=>'import "deps/'+JSON.parse(str)+'" as '+alias+';');
    for(const [name,body] of artifacts)writeFileSync(join(stage,name),body);
    writeFileSync(entry,source);
    function run(args){execFileSync(compiler,args,{stdio:['ignore','ignore','pipe'],maxBuffer:4_000_000});}
    if(target==='ink'){
      run(['check',entry]);
      const dir=artifacts.size?putSupport(out,joinEmpty(scratch),artifacts):'';
      writeFileSync(result,heading+local.replace(inkImport,(_,str,alias)=>'import "'+dir+'/'+JSON.parse(str)+'" as '+alias+';'));
    }else{
      const compiled=js?join(scratch,'compiled.mjs'):target==='rust'?result:join(scratch,'program.mjs');
      run(['build',entry,'--target',target,'-o',compiled]);
      if(js){
        const dependencies=new Map([['compiled.mjs',readFileSync(compiled,'utf8')]]);
        for(const part of ['bridge.mjs','numeric-values.mjs','record-shapes.mjs'])
          dependencies.set(part,readFileSync(new URL('./typed/'+part,import.meta.url),'utf8'));
        const dir=putSupport(out,joinEmpty(scratch),dependencies);
        writeFileSync(result,wrapper(translated,dir));
      }else if(target==='javascript')renameSync(compiled,result);
    }
    renameSync(result,out);
    return {mode:translated.mode,inferred:!!translated.inferred,target,output:out,exports:translated.exports};
  }finally{rmSync(scratch,{recursive:true,force:true});}
}
function joinEmpty(root){const dir=join(root,'package');mkdirSync(dir);return dir;}

export function command(argv){
  const [file,...args]=argv;
  const options={},seen=new Set();
  for(let i=0;i<args.length;i++){
    const key=args[i];
    if(seen.has(key))throw new TypeError('Repeated option '+key);
    seen.add(key);
    if(key==='--project'){options.project=true;continue;}
    if(!['--compiler','--mode','--target','-o','--signatures'].includes(key)||i+1>=args.length)
      throw new TypeError('Unknown option or missing value for '+key);
    const val=args[++i];
    if(key==='--signatures')options.entries=JSON.parse(readFileSync(val,'utf8'));
    else options[key==='-o'?'output':key.slice(2)]=val;
  }
  if(!file||!options.target||!options.output)throw new TypeError('Expected INPUT.js --target ink|javascript|rust -o OUTPUT');
  return buildJavaScriptInput(file,options);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{console.log(JSON.stringify(command(process.argv.slice(2))));}
  catch(error){
    console.error(JSON.stringify(error.toJSON?.()??{message:error.message}));
    process.exitCode=1;
  }
}
