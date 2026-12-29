// Maintenance only. Builds and exports consume the checked-in source directly.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync,lstatSync,mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('.',import.meta.url));
const pin='5a130bcb418d6d51215196f982bf7b26a73d4512';
const archiveSHA='bb00044be5cc25e11bbe0087646a4e4058b0ce6f5d8a0e91991d48000d6de636';
const installedSHA='617365447f3798e4b9d600bb37d1ba8e58c77cfd66998b39b000594becd56346';
const patches=[
  ['manifest.patch','066ac4b5f9d52e24c7e20b6e45d339b41883025468ee1246783c84e7e541b112'],
  ['container-size.patch','f13ae103f24fe6f5f64a9b625e04fe43f5705c73f24253057e24fbb6a92fe56d'],
];
const files=['Cargo.toml','LICENSE-APACHE','LICENSE-MIT','assets','src'];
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
        '--','Cargo.toml','LICENSE-APACHE','LICENSE-MIT','packages/blitz-dom'],{maxBuffer:4*1024*1024})
    : readFileSync(source);
  verify(digest(input),archiveSHA,'Blitz archive');
  execFileSync('tar',['-xf','-','-C',temporary],{input});
  const crate=join(temporary,'packages','blitz-dom');
  for (const name of ['LICENSE-APACHE','LICENSE-MIT']) cpSync(join(temporary,name),join(crate,name));
  for (const [name] of patches) {
    execFileSync('git',['apply','--no-index','--whitespace=error',join(root,name)],{cwd:crate});
  }
  verify(fingerprint(crate),installedSHA,'Prepared Blitz DOM');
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
verify(fingerprint(root),installedSHA,'Installed Blitz DOM');
console.log('Verified blitz-dom '+pin+' SHA-256 '+installedSHA);
