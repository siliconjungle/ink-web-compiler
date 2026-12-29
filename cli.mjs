#!/usr/bin/env node
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import path from 'node:path';
import {viewCommand, viewUsage} from './view/cli.mjs';
import {raise, lower, emitTypedInk, emitScalarInk, emitSemanticInk, emitDocumentInk, emitSelectorInk, emitStylesheetCandidatesInk, emitComponentValuesInk, emitUnicodeRangesInk, emitCustomPropertiesInk, emitMathInk, emitProjectInk, checkInk, checkProjectInk, compileInk, loadProject} from './index.mjs';
const args = process.argv.slice(2), command = args.shift(), file = args.shift();
const option = name => {const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1];};
const usage = 'Usage: ink-web raise|emit|ink-source|check-ink|build|project INPUT [--project] [--conditions import,browser] [--dialect DIALECT] [-o OUTPUT] [--target html|css|jsx|tsx|javascript|rust] [--compiler PATH] [--timeout-ms MILLISECONDS] [--mode machine|scalar|typed|document|selector|stylesheet-candidates|component-values|unicode-range|custom-properties|math] [--signatures FILE] [--percentage-basis length|angle|time|frequency|resolution|flex|percent] [--inline-style PATH] [--intrinsics-profile ecma-initial|web-strict] [--library-calls] [--library-globals NAMES] [--jsx-factory NAME] [--jsx-fragment NAME] [--jsx-runtime automatic|automatic-dev|classic] [--jsx-import-source PACKAGE]\n\n' + viewUsage;
if (command === '--help' || command === 'help') {process.stdout.write(usage + '\n');process.exit(0);}
async function main() {
  if (['check-view','rust-source','render','open'].includes(command) || (command === 'build' && (option('--mode') === 'view' || args.includes('--mode=view')))) {
    const result = await viewCommand(command, file, args);
    if (result) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (!file || !['raise', 'emit', 'ink-source', 'check-ink', 'build', 'project'].includes(command)) throw Error(usage);
  const timeoutValue=option('--timeout-ms');let timeoutMs;
  if(args.includes('--timeout-ms')){
    if(!['check-ink','build'].includes(command))throw Error('--timeout-ms requires check-ink or build');
    if(!timeoutValue||!/^\d+$/.test(timeoutValue)||!Number.isSafeInteger(Number(timeoutValue))||Number(timeoutValue)<1||Number(timeoutValue)>2147483647)throw Error('--timeout-ms requires an integer from 1 to 2147483647 milliseconds');
    timeoutMs=Number(timeoutValue);
  }
  const mode=option('--mode')??'machine';
  if(!['machine','scalar','typed','document','selector','stylesheet-candidates','component-values','unicode-range','custom-properties','math'].includes(mode))throw Error('Expected machine, scalar, typed, document, selector, stylesheet-candidates, component-values, unicode-range, custom-properties or math execution mode');
  const percentageBasis=option('--percentage-basis');
  if(args.includes('--percentage-basis')&&(mode!=='math'||!percentageBasis||!['length','angle','time','frequency','resolution','flex','percent'].includes(percentageBasis)))throw Error('--percentage-basis requires math mode and a supported CSS percentage basis');
  const inlinePath=option('--inline-style');let inlineStyle;
  if(args.includes('--inline-style')){
    if(mode!=='custom-properties'||!['ink-source','check-ink','build'].includes(command))throw Error('--inline-style requires custom-properties ink-source/check-ink/build');
    if(!inlinePath||inlinePath.startsWith('-'))throw Error('--inline-style requires a path');
    const filename=path.resolve(inlinePath);inlineStyle=raise(readFileSync(filename,'utf8'),{dialect:'css',filename,context:'declarationList'});
  }
  const profile=option('--intrinsics-profile');
  if(args.includes('--intrinsics-profile')&&(!profile||profile.startsWith('--')))throw Error('--intrinsics-profile requires a value');
  if(profile&&(mode!=='machine'||!['ink-source','check-ink','build'].includes(command)))throw Error('--intrinsics-profile requires machine ink-source/check-ink/build');
  const semantics={jsxFactory:option('--jsx-factory'),jsxFragmentFactory:option('--jsx-fragment'),intrinsicsProfile:profile};
  if(args.includes('--library-calls')||args.includes('--library-globals')){
    if(mode!=='machine'||!['ink-source','check-ink','build'].includes(command))throw Error('Library calls require machine ink-source/check-ink/build');
    const globals=option('--library-globals');
    if(args.includes('--library-globals')&&(!globals||globals.startsWith('--')||globals.split(',').some(name=>!name)))throw Error('--library-globals requires a comma-separated identifier list');
    semantics.libraryCalls=true;semantics.libraryGlobals=globals?.split(',')??[];
  }
  if(mode==='typed'||args.includes('--signatures')){
    const signatures=option('--signatures');
    if(mode!=='typed'||!signatures||!['ink-source','check-ink','build'].includes(command))
      throw Error('Typed execution requires --mode typed and --signatures FILE for ink-source, check-ink or build');
    semantics.entries=JSON.parse(readFileSync(signatures,'utf8'));
  }
  const linked=args.includes('--project');
  const conditions=option('--conditions');
  if(args.includes('--conditions')&&(!conditions||conditions.startsWith('--')||conditions.split(',').some(c=>!c)))throw Error('--conditions requires a comma-separated list');
  if(conditions&&!(linked||command==='project'))throw Error('--conditions requires project capture or --project');
  for (const flag of ['--jsx-runtime','--jsx-import-source']) {
    if (!args.includes(flag)) continue;
    if (!option(flag) || option(flag).startsWith('-')) throw Error(flag+' requires a value');
    if (!linked && command !== 'project') throw Error(flag+' requires project capture or --project');
  }
  const capture=()=>loadProject(file,{
    ...(conditions ? {conditions:conditions.split(',')} : {}),
    jsxRuntime:option('--jsx-runtime'), jsxImportSource:option('--jsx-import-source'),
    jsxFactory:semantics.jsxFactory, jsxFragmentFactory:semantics.jsxFragmentFactory,
  });
  if(linked&&(!['ink-source','check-ink','build'].includes(command)||mode!=='machine'))throw Error('--project requires ink-source/check-ink/build in machine mode');
  const inferred = {'.ts':'typescript','.mts':'typescript','.cts':'typescript','.jsx':'jsx','.tsx':'tsx','.html':'html','.css':'css'}[path.extname(file)] ?? 'javascript';
  const unit = command === 'project' ? null : linked?capture():raise(readFileSync(file, 'utf8'), {filename: file, dialect: option('--dialect') ?? inferred,...(mode==='math'?{context:'math',percentageBasis}:mode==='selector'?{context:'selectorList'}:mode==='unicode-range'?{context:'unicodeRange'}:mode==='component-values'?{context:'componentValues'}:{})});
  let result;
  if (command === 'raise') result = JSON.stringify(unit, null, 2) + '\n';
  if (command === 'project') result = JSON.stringify(capture(), null, 2) + '\n';
  if (command === 'emit') result = lower(unit, option('--target'));
  if (command === 'ink-source') {
    const translation=linked?emitProjectInk(unit,semantics):mode==='typed'?emitTypedInk(unit,semantics):mode==='math'?emitMathInk(unit):mode==='unicode-range'?emitUnicodeRangesInk(unit):mode==='component-values'?emitComponentValuesInk(unit):mode==='custom-properties'?emitCustomPropertiesInk(unit,{inline:inlineStyle}):mode==='stylesheet-candidates'?emitStylesheetCandidatesInk(unit):mode==='selector'?emitSelectorInk(unit):mode === 'document' ? emitDocumentInk(unit) : mode === 'machine' ? emitSemanticInk(unit,semantics) : emitScalarInk(unit);
    const modules=Object.entries(translation.files ?? {});
    if(modules.length&&!option('-o'))throw Error('Multi-module Ink source requires -o PATH for the main file and generated sibling modules');
    if(modules.length) {
      const destination=path.resolve(option('-o')),directory=path.dirname(destination);mkdirSync(directory,{recursive:true});
      for(const [name,text]of modules) {
        if(!/^raised-[a-f0-9]{64}-(?:code|functions|names)-[0-9]+\.ink$/.test(name)||name===path.basename(destination))throw Error('Invalid generated module path');
        const file=path.join(directory,name);
        if(existsSync(file)) {if(readFileSync(file,'utf8')!==text)throw Error('Generated module would overwrite different content: '+file);}
        else writeFileSync(file,text,{flag:'wx'});
      }
    }
    result=translation.source;
  }
  if (command === 'check-ink' || command === 'build') {
    const admitted = (linked?checkProjectInk:checkInk)(unit, {compiler: option('--compiler'), output: option('-o'), mode,...semantics,inlineStyle,timeoutMs});
    result = JSON.stringify(command === 'build' ? compileInk(admitted, {target: option('--target') ?? 'javascript', selection: option('--selection'),timeoutMs}) : admitted.receipt, null, 2) + '\n';
    process.stdout.write(result); process.exit(0);
  }
  if (option('-o')) writeFileSync(option('-o'), result); else process.stdout.write(result);
}
try { await main(); } catch (error) {
  process.stderr.write(JSON.stringify(error.toJSON?.() ?? {message: error.message}) + '\n');
  process.exitCode = 1;
}
