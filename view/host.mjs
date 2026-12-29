import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {WebDiagnostic} from '@ink/web-ir';

const native=fileURLToPath(new URL('../native',import.meta.url));
const executable=process.platform==='win32'?'.exe':'';
const hash = text => createHash('sha256').update(text).digest('hex');
function fail(code,message) {throw new WebDiagnostic(code,message);}
function check(view) {
  if (view?.format!=='ink-web-native-v1' || typeof view.rust!=='string' ||
      view.metadata?.rust_sha256!==hash(view.rust))
    fail('view-build','Expected unmodified generated Rust and its compilation receipt');
}
function writeIfChanged(file,text) {
  if (existsSync(file) && readFileSync(file,'utf8')===text) return;
  const temporary=file+`.${process.pid}.tmp`;
  writeFileSync(temporary,text,{flag:'wx'});
  try {renameSync(temporary,file);} finally {rmSync(temporary,{force:true});}
}
function run(file,args,options) {
  const r=spawnSync(file,args,{encoding:'utf8',maxBuffer:16*1024*1024,...options});
  if (r.status!==0) {
    const detail=r.error?.message || r.stderr?.trim() || r.signal || `exit code ${r.status}`;
    fail('view-executable',`${file} failed\n${detail}`);
  }
  return r.stdout;
}

// The standalone edition carries the native crate and the exact lock file.
// Keep generated input out of the runtime file system, including in a window.
export function exportRustView(view,output) {
  check(view);
  if (!output || typeof output!=='string') fail('view-output','Supply a fresh Cargo directory');
  const directory=resolve(output);
  if (existsSync(directory)) fail('view-output',`Refusing to replace ${directory}`);
  mkdirSync(dirname(directory),{recursive:true});
  mkdirSync(directory);
  try {
    const manifest=readFileSync(join(native,'Cargo.toml'),'utf8')
      .replace('[features]', '[[bin]]\nname = "ink-view"\npath = "src/main.rs"\n\n[features]\ndefault = ["window"]');
    writeFileSync(join(directory,'Cargo.toml'),manifest);
    for (const name of ['Cargo.lock','src','vendor']) cpSync(join(native,name),join(directory,name),{recursive:true});
    cpSync(join(native,'..','LICENSE'),join(directory,'LICENSE'));
    writeFileSync(join(directory,'src','generated.rs'),view.rust);
    writeFileSync(join(directory,'ink-view.json'),JSON.stringify(view.metadata,null,2)+'\n');
    writeFileSync(join(directory,'.gitignore'),'/target/\n');
  } catch (e) {
    rmSync(directory,{recursive:true,force:true});
    throw e;
  }
  return {directory,manifest:join(directory,'Cargo.toml'),source:join(directory,'src','generated.rs'),
    receipt:join(directory,'ink-view.json'),binary:'ink-view'+executable};
}

// Local previews share a compiled library. The project ID includes the
// emitted source so concurrent builds of unrelated views cannot swap inputs.
export function buildView(view,options={}) {
  check(view);
  const release=Boolean(options.release);
  const target=resolve(options.targetDirectory??process.env.CARGO_TARGET_DIR??join(native,'target'));
  const lock=readFileSync(join(native,'Cargo.lock'),'utf8');
  const main=readFileSync(join(native,'src','main.rs'),'utf8');
  const stamp=hash([native,main,lock,view.rust].join('\0')).slice(0,24);
  const name='ink-view-'+stamp;
  const project=join(target,'ink-web',stamp);
  mkdirSync(join(project,'src'),{recursive:true});
  // Cargo resolves relative paths from the manifest, not the current shell.
  const manifest=`[package]
name = "${name}"
version = "0.1.0"
edition = "2024"
publish = false

[workspace]

[features]
default = ["window"]
window = ["ink-web-render/window"]

[dependencies]
ink-web-render = {path = ${JSON.stringify(native)}}
clap = {version="4",features=["derive"]}
serde_json = "1"

[patch.crates-io]
selectors = {path = ${JSON.stringify(join(native,'vendor','selectors'))}}

[patch."https://github.com/DioxusLabs/blitz"]
blitz-dom = {path = ${JSON.stringify(join(native,'vendor','blitz-dom'))}}
blitz-paint = {path = ${JSON.stringify(join(native,'vendor','blitz-paint'))}}

[profile.dev]
debug = 0

[profile.release]
strip = true
`;
  const pkg=`\n[[package]]\nname = "${name}"\nversion = "0.1.0"\ndependencies = [\n "clap",\n "ink-web-render",\n "serde_json",\n]\n`;
  writeIfChanged(join(project,'Cargo.toml'),manifest);
  writeIfChanged(join(project,'Cargo.lock'),lock+pkg);
  writeIfChanged(join(project,'src','main.rs'),main);
  writeIfChanged(join(project,'src','generated.rs'),view.rust);
  const cargo=options.cargo??process.env.CARGO??'cargo';
  const flags=['build','--locked','--manifest-path',join(project,'Cargo.toml'),'--target-dir',target];
  if (release) flags.push('--release');
  if (options.offline) flags.push('--offline');
  run(cargo,flags,{timeout:options.buildTimeoutMs??1_800_000});
  const binary=join(target,release?'release':'debug',name+executable);
  if (!existsSync(binary)) fail('view-build','Cargo did not produce the requested host binary');
  return {binary,source:join(project,'src','generated.rs'),rust_sha256:view.metadata.rust_sha256};
}

function screenOptions(options) {
  const args=[];
  for(const key of ['width','height','scale']) {
    if (options[key]===undefined) continue;
    const n=Number(options[key]);
    if (!Number.isFinite(n) || n<=0 || key!=='scale'&&!Number.isInteger(n)) fail('view-screen',`Invalid ${key}`);
    args.push('--'+key,String(n));
  }
  if (options.dark) args.push('--dark');
  return args;
}

export function renderView(view,options={}) {
  const args=screenOptions(options);
  if (options.transparent) args.push('--transparent');
  if (options.inspect!==undefined && !Array.isArray(options.inspect)) fail('view-selector','Expected a selector list');
  for (const selector of options.inspect??[]) {
    if (typeof selector!=='string'||!selector) fail('view-selector','Expected non-empty selectors');
    args.push('--inspect',selector);
  }
  if (options.actions!==undefined && !Array.isArray(options.actions)) fail('view-actions','Expected an action array');
  for (const action of options.actions??[]) args.push('--action',JSON.stringify(action));
  const built=buildView(view,options);
  const folder=mkdtempSync(join(tmpdir(),'ink-web-frame-'));
  try {
    const output=join(folder,'view.png');
    const stdout=run(built.binary,[...args,'--output',output],{cwd:folder,timeout:options.timeoutMs??60_000});
    const report=JSON.parse(stdout);
    if (report.format!=='ink-web-frame-v1') fail('view-frame','Unexpected native renderer result');
    return {...built,report,png:readFileSync(output)};
  } finally {rmSync(folder,{recursive:true,force:true});}
}

export function openView(view,options={}) {
  const args=screenOptions(options);
  const built=buildView(view,options);
  run(built.binary,['--window',...args],{stdio:'inherit'});
  return built;
}
