import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,renameSync,rmSync,mkdirSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {emitJavaScriptInput,buildJavaScriptInput,command} from '../javascript-input.mjs';
import {bindTypedInk} from '../typed/bridge.mjs';

const sample=[
  'const square=v=>v*v;',
  'export function length(a,b=4){return Math.sqrt(square(a)+square(b));}',
  'export const twice=xs=>xs.map(x=>2*x);',
  'const sum=({x,y})=>x+y;export {sum as total};',
  'export default function sign(x){return Math.sign(x)}'
].join('\n');
test('automatic extraction makes inferred domains visible and leaves effects in the machine',()=>{
  const translated=emitJavaScriptInput(sample);
  assert.equal(translated.mode,'typed');
  assert.deepEqual(translated.exports.map(x=>x.source),['length','twice','total','default']);
  assert.deepEqual(translated.exports[1].inputTypes,['number[]']);
  assert.deepEqual(translated.exports[2].inputTypes,['{x:number,y:number}']);
  assert.throws(()=>emitJavaScriptInput('let x=0;export function f(){return ++x}',{mode:'typed'}),/machine/);
  assert.equal(emitJavaScriptInput('let x=0;export function f(){return ++x}').mode,'machine');
  assert.throws(()=>emitJavaScriptInput('export function f(x,x){return x;}'),e=>e.code==='javascript-early-error');
  assert.throws(()=>command(['input.js','--target','ink','--target','javascript']),/Repeated/);
  assert.throws(()=>command(['input.js','--fast']),/Unknown/);
});
test('portable JS to Ink to JS round trip and direct JS build',{skip:!process.env.INK},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ink-round-trip-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const input=join(dir,'source.mjs'),out=join(dir,'before'),moved=join(dir,'after');
  mkdirSync(out);writeFileSync(input,sample);
  const result=command([input,'--target','ink','-o',join(out,'generated.ink')]);
  assert.ok(result.inferred);
  assert.doesNotMatch(readFileSync(result.output,'utf8'),/import "(\/|[A-Za-z]:)/);
  buildJavaScriptInput(input,{target:'javascript',output:join(out,'api.mjs')});
  renameSync(out,moved);
  const ink=join(moved,'generated.ink'),js=join(moved,'compiled.mjs');
  execFileSync(process.env.INK,['build',ink,'--target','javascript','-o',js]);
  const compiled=await import(pathToFileURL(js));
  const nativeNames=bindTypedInk(compiled.functions,result.exports);
  const direct=await import(pathToFileURL(join(moved,'api.mjs')));
  const original=await import(pathToFileURL(input));
  for(const impl of [nativeNames,direct]){
    for(const v of [0,-0,3,-1,2**52,Number.MIN_VALUE,Infinity,-Infinity,NaN]){
      for(const [name,args] of [['length',[v]],['length',[v,0]],['twice',[[v,-0,2]]],['twice',[[]]],
        ['total',[{x:v,y:2}]],['default',[v]]])
        assert.deepEqual(impl[name](...args),original[name](...args),name+' '+String(v));
    }
  }
  assert.throws(()=>direct.twice([1,,3]),TypeError);
  assert.throws(()=>direct.length('3'),TypeError);
  const before=readFileSync(ink);
  writeFileSync(input,'export function broken(x){return host(x);}');
  assert.throws(()=>buildJavaScriptInput(input,{output:ink,mode:'typed'}),e=>e.code==='ink-typed-unsupported');
  assert.deepEqual(readFileSync(ink),before);
  assert.ok(!readdirSync(moved).some(name=>name.startsWith('.ink-input-')));
});
