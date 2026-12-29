// Maintenance only. Builds and exports consume the checked-in source directly.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync,lstatSync,mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('.',import.meta.url));
const pin='5a130bcb418d6d51215196f982bf7b26a73d4512';
const archiveSHA='f7b041130286e208ef175f10ea502a145d568fb6c43bc6ca7ea54a2ec0c8bd4a';
const installedSHA='3d45146cf440aa67cc54760962ae621acd5e58b0c1ee9cf0fdcbf736bdb04809';
const patches=[
  ['manifest.patch','9a2f17a9a129da83fed4238883586b608de169b1a8cb0abfa325b1e936bd151b'],
  ['gradient-blend.patch','d1591312ee4d2543a5843ad951184eab3780f20fbd430a6897f5c5fe18199d42'],
];
const files=['Cargo.toml','LICENSE-APACHE','LICENSE-MIT','src'];
const digest=data=>createHash('sha256').update(data).digest('hex');

function verify(actual,expected,what) {
  if (actual!==expected) throw new Error(what+' SHA-256 mismatch, got '+actual);
}

// A sorted list of POSIX relative names and per-file SHA-256 digests avoids
// host-dependent mtimes and archive metadata in the installed content hash.
function fingerprint(dir) {
  const records=[];
  function add(name) {
    const path=join(dir,name),info=lstatSync(path);
    if (info.isDirectory()) {
      for (const child of readdirSync(path).sort()) add(name+'/'+child);
    } else if (info.isFile()) {
      records.push(name+'\0'+digest(readFileSync(path))+'\n');
    } else throw new Error('Expected a regular file or directory at '+name);
  }
  for (const name of files) add(name);
  return digest(records.join(''));
}

function prepare(source,temporary) {
  const input=lstatSync(source).isDirectory()
    ? execFileSync('git',['-C',source,'-c','tar.umask=0002','archive','--format=tar',pin,
        '--','Cargo.toml','LICENSE-APACHE','LICENSE-MIT','packages/blitz-paint'],{maxBuffer:4*1024*1024})
    : readFileSync(source);
  verify(digest(input),archiveSHA,'Blitz archive');
  execFileSync('tar',['-xf','-','-C',temporary],{input});
  const crate=join(temporary,'packages','blitz-paint');
  for (const name of ['LICENSE-APACHE','LICENSE-MIT']) cpSync(join(temporary,name),join(crate,name));
  for (const [name] of patches) {
    execFileSync('git',['apply','--no-index','--whitespace=error',join(root,name)],{cwd:crate});
  }
  verify(fingerprint(crate),installedSHA,'Prepared Blitz paint');
  return crate;
}

const args=process.argv.slice(2);
const check=args[0]==='--check';
if (check) args.shift();
if (args.length>1 || (!check && !args.length)) {
  throw new Error('Usage: node regenerate.mjs [--check] [local-blitz-checkout-or-tar]');
}
for (const [name,expected] of patches) verify(digest(readFileSync(join(root,name))),expected,name);
if (args.length) {
  const temporary=mkdtempSync(join(tmpdir(),'ink-blitz-'));
  try {
    const crate=prepare(resolve(args[0]),temporary);
    if (!check) for (const name of files) cpSync(join(crate,name),join(root,name),{recursive:true});
  } finally {
    rmSync(temporary,{recursive:true,force:true});
  }
}
verify(fingerprint(root),installedSHA,'Installed Blitz paint');
console.log('Verified blitz-paint '+pin+' SHA-256 '+installedSHA);
