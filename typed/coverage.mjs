// Inspect tracked JS at an immutable revision, one file at a time. No source
// from the measured project is executed. Emission is not proof of correctness.
//
// node typed/coverage.mjs REPOSITORY REVISION [DIRECTORY] [--sites]
// Append --web-compiler=PATH_TO_INDEX_MJS for standalone whole-file emission.
// --source=DIR can use a package installation if its bytes match the Git blob.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {ts} from '@ink/web-syntax';
import {emitScalarInk} from './scalar.mjs';
import {inferVectorTypes} from './vectors.mjs';
import {inferStringTypes} from './strings.mjs';
import {inferRecordTypes} from './infer-records.mjs';
import {emitClosureInk,inferClosure} from './closures.mjs';

function classify(node,file){
  if(ts.isConstructorDeclaration(node)||ts.isGetAccessorDeclaration(node)||ts.isSetAccessorDeclaration(node))
    return {reason:'Accessors / constructors'};
  const types=inferStringTypes(node,inferVectorTypes(node));
  let failure;
  try{
    emitScalarInk(node,'probe',{types,link:true});
    return {accepted:'plain'};
  }catch(error){
    if(!(error instanceof SyntaxError))throw error;
    failure=error;
  }
  const shaped=inferRecordTypes(node,types);
  if(shaped.some((t,i)=>types[i]!==t)){
    try{
      emitScalarInk(node,'probe',{types:shaped,link:true});
      return {accepted:'record'};
    }catch(error){if(!(error instanceof SyntaxError))throw error;}
  }
  try{
    emitClosureInk(node,'probe',inferClosure(node));
    return {accepted:'closure'};
  }catch(error){if(!(error instanceof SyntaxError))throw error;}

  // Keep the initial scalar diagnosis when no specialization succeeds.
  const at=Number(/ at (\d+)$/.exec(failure.message)?.[1]);
  let reason=failure.message.split(' in '+file.fileName+' at ')[0]
    .replace(/^Unresolved or not-yet-supported JavaScript binding:.*/,'Captured name')
    .replace(/^Unsupported Math operation .*/,'Math call')
    .replace(/^JavaScript syntax has no executable Ink translation yet: /,'')
    .replace(/^Statement needs general JavaScript control-flow semantics.*/,'Control flow');
  if(reason==='Control flow'&&ts.isBlock(node.body)){
    const first=node.body.statements.find(s=>s.getStart(file)===at);
    if(first)reason=ts.SyntaxKind[first.kind];
  }
  return {reason,at};
}

export function measureSource(text,path='input.js',report=()=>{}){
  const file=ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  if(file.parseDiagnostics.length)throw new SyntaxError('Parse failure in '+path);
  const rows=text.split(/\r\n|\r|\n|\u2028|\u2029/);
  const masks=new Uint8Array(rows.length),reasons=[],locations=new Set(),issues=new Map();
  const line=pos=>file.getLineAndCharacterOfPosition(pos).line;
  const totals={lines:rows.length-Number(!rows.at(-1)),code:0,candidate:0,blocked:0,mixed:0,outside:0,
    firstSites:0,functions:0,emitted:0,plain:0,record:0,closure:0,rejected:0};
  function issue(reason){
    if(!issues.has(reason))issues.set(reason,{functions:0,lines:0});
    return issues.get(reason);
  }
  // Assign tokens to the innermost function. An outer failure does not
  // consume the bodies of its nested helpers. Collapse line overlaps only
  // after all tokens are known, with rejection taking precedence.
  const outside=1,emitted=2,rejected=4;
  function visit(n,owner=outside,reason){
    if(ts.isFunctionLike(n)&&n.body){
      totals.functions++;
      const result=classify(n,file);
      if(result.accepted){
        owner=emitted;
        totals.emitted++;
        totals[result.accepted]++;
      }else{
        owner=rejected;
        totals.rejected++;
        reason=result.reason;
        issue(reason).functions++;
        const offset=result.at>0&&result.at<text.length?result.at:n.getStart(file);
        locations.add(line(offset));
        report({path,line:line(offset)+1,reason,start:line(n.getStart(file))+1,end:line(n.end-1)+1});
      }
    }
    if(n.kind<=ts.SyntaxKind.LastToken){
      if(n.kind===ts.SyntaxKind.EndOfFileToken)return;
      const start=n.getStart(file),end=n.getEnd();
      if(end<=start)return;
      for(let i=line(start),last=line(end-1);i<=last;i++){
        if(!rows[i]?.trim())continue;
        masks[i]|=owner;
        if(owner===rejected)reasons[i]??=reason;
      }
      return;
    }
    if(n.kind>=ts.SyntaxKind.FirstJSDocNode&&n.kind<=ts.SyntaxKind.LastJSDocNode)return;
    for(const child of n.getChildren(file))visit(child,owner,reason);
  }
  visit(file);
  totals.firstSites=locations.size;
  for(const [i,mask] of masks.entries()){
    if(!mask)continue;
    totals.code++;
    if(mask&rejected){
      totals.blocked++;
      if(mask&emitted)totals.mixed++;
      issue(reasons[i]).lines++;
    }else if(mask&emitted)totals.candidate++;
    else totals.outside++;
  }
  return {totals,issues};
}

export async function audit(args){
  const [repo,revision,root='']=args.filter(arg=>!arg.startsWith('--'));
  if(!repo||!revision)throw new Error('Expected REPOSITORY REVISION [DIRECTORY]');
  const option=key=>args.find(v=>v.startsWith('--'+key+'='))?.slice(key.length+3);
  const compiler=option('web-compiler'),source=option('source')??repo;
  const web=compiler?await import(pathToFileURL(resolve(compiler))):args.includes('--whole')?await import('../index.mjs'):null;
  const git=(...argv)=>execFileSync('git',['-C',repo,...argv],{encoding:'utf8',maxBuffer:32*1024*1024});
  const pin=git('rev-parse','--verify','--end-of-options',revision+'^{commit}').trim();
  const tree=git('ls-tree','-rz',pin,'--',...(root?[root]:[]));
  const totals={files:0},issues=new Map(),rejected=new Map();
  const machine={emitted:0,rejected:0,emittedLines:0,rejectedLines:0};
  const write=args.includes('--sites')?row=>console.log(JSON.stringify(row)):undefined;
  for(const entry of tree.split('\0')){
    const index=entry.indexOf('\t'),path=entry.slice(index+1);
    if(!/^100[0-7]{3} blob /.test(entry)||!/[.][cm]?js$/.test(path))continue;
    if(/(^|\/)(reports|results|node_modules|build|dist|target|out|\.cache|vendor)\//.test(path))continue;
    const hash=entry.slice(0,index).split(' ')[2],local=join(source,path);
    const data=existsSync(local)?readFileSync(local):null;
    const matched=data&&createHash(hash.length===40?'sha1':'sha256')
      .update('blob '+data.length+'\0').update(data).digest('hex')===hash;
    const text=matched?data.toString():git('cat-file','blob',hash);
    const summary=measureSource(text,path,write);
    totals.files++;
    for(const [key,v] of Object.entries(summary.totals))totals[key]=(totals[key]??0)+v;
    for(const [reason,v] of summary.issues){
      const sum=issues.get(reason)??{lines:0,functions:0};
      sum.lines+=v.lines;
      sum.functions+=v.functions;
      issues.set(reason,sum);
    }
    if(web){
      try{
        const unit=web.raise(text,{filename:path,dialect:'javascript'});
        if(!web.emitSemanticInk(unit)?.source)throw Error('Missing Ink output for '+path);
        machine.emitted++;
        machine.emittedLines+=summary.totals.lines;
      }catch(error){
        if(!error.code?.startsWith('ink-')&&error.code!=='javascript-early-error')throw error;
        machine.rejected++;
        machine.rejectedLines+=summary.totals.lines;
        rejected.set(error.message,(rejected.get(error.message)??0)+1);
        write?.({path,reason:error.message,stage:'file'});
      }
    }
  }
  if(!totals.files)throw Error('No tracked JavaScript source matched');
  const ranked=Object.fromEntries([...issues].sort((a,b)=>b[1].lines-a[1].lines));
  const failures=Object.fromEntries([...rejected].sort((a,b)=>b[1]-a[1]));
  return {pin,root,totals,issues:ranked,...(web?{machine:{...machine,failures}}:{})};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(await audit(process.argv.slice(2))));
