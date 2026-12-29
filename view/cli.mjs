import {parseArgs} from 'node:util';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {WebDiagnostic} from '@ink/web-ir';
import {compileView, exportRustView, renderView, openView} from '../view.mjs';

export const viewUsage = [
  'ink-web check-view INPUT [--tsconfig FILE] [--check-js] [--entry NAME]',
  'ink-web rust-source INPUT [-o SOURCE.rs]',
  'ink-web build INPUT --mode view --target rust -o FRESH_DIRECTORY',
  'ink-web render INPUT -o FRAME.png [--width N] [--height N] [--scale N] [--dark] [--transparent]',
  '    [--inspect SELECTOR] [--actions FILE.json] [--timeout-ms N] [--release] [--offline]',
  'ink-web open INPUT [--width N] [--height N] [--dark] [--release] [--offline]',
  'All five commands compile JSX, TSX, HTML or CSS for Rust. Build and run only trusted projects.',
  'View options include --title TITLE, --entry NAME, --tsconfig FILE, --check-js,',
  '    --jsx-runtime automatic|automatic-dev|classic, --jsx-import-source MODULE,',
  '    --jsx-factory NAME and --jsx-fragment NAME.',
].join('\n');
const string={type:'string'},flag={type:'boolean'};
const shared={entry:string,tsconfig:string,'check-js':flag,title:string,
  'jsx-factory':string,'jsx-fragment':string,'jsx-runtime':string,'jsx-import-source':string};
const display={width:string,height:string,dark:flag,release:flag,offline:flag,'target-dir':string};
const output={output:{...string,short:'o'}};
const byCommand={
  'check-view':{},'rust-source':output,
  render:{...output,...display,scale:string,transparent:flag,inspect:{...string,multiple:true},actions:string,'timeout-ms':string},
  open:display,
  build:{...output,mode:string,target:string},
};
function fail(message) {throw new WebDiagnostic('view-option',message);}
function save(file,data) {
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,data);
}
export function viewCommand(command,file,args) {
  if (!file || file.startsWith('-')) fail(viewUsage);
  const {values:v}=parseArgs({args,options:{...shared,...byCommand[command]}});
  if (command==='build' && (v.mode!=='view' || v.target!=='rust')) fail('Expected --mode view --target rust');
  if (['render','build'].includes(command) && !v.output) fail('Supply -o with an output path');
  const view=compileView(file,{entry:v.entry,title:v.title,tsconfig:v.tsconfig,checkJs:v['check-js'],
    jsxRuntime:v['jsx-runtime'],jsxImportSource:v['jsx-import-source'],
    jsxFactory:v['jsx-factory'],jsxFragmentFactory:v['jsx-fragment']});
  if (v.output && view.metadata.inputs.some(i=>resolve(dirname(file),i.file)===resolve(v.output)))
    fail('Use an output distinct from the source files');
  if (command==='check-view') return view.metadata;
  if (command==='rust-source') {
    if (v.output) save(v.output,view.rust); else process.stdout.write(view.rust);
    return;
  }
  const summary={output:v.output,rust_sha256:view.metadata.rust_sha256};
  if (command==='build') return {...summary,...exportRustView(view,v.output)};
  const screen={width:v.width,height:v.height,dark:v.dark,release:v.release,offline:v.offline,targetDirectory:v['target-dir']};
  if (command==='open') return openView(view,screen);
  const actions=v.actions?JSON.parse(readFileSync(v.actions,'utf8')):[];
  const timeoutMs=v['timeout-ms']===undefined?undefined:Number(v['timeout-ms']);
  if (timeoutMs!==undefined && (!Number.isSafeInteger(timeoutMs)||timeoutMs<1)) fail('Expected a positive integer timeout');
  const {png,report,binary}=renderView(view,{...screen,scale:v.scale,transparent:v.transparent,inspect:v.inspect,actions,timeoutMs});
  save(v.output,png);
  return {...summary,binary,...report};
}
