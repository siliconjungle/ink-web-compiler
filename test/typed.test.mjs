import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {raise,emitTypedInk,discoverTypedInk,checkInk,compileInk} from '../index.mjs';
import {bindTypedInk} from '../typed/bridge.mjs';

const js=[
  'const sq=x=>x*x;',
  'export function radius(a,b=0){return Math.sqrt(sq(a)+sq(b))}',
  'export const mix=({a,b},t)=>({x:a+(b-a)*t,t});',
  'export const reverse=v=>[v[1],v[0]];',
  'export function mask(x){return Math.imul(x,7)>>>1}',
  'export function valid(x){return Number.isFinite(x)&&x>=0}',
  'export function text(x){return x+"!"}',
  'export const list=xs=>xs.map(x=>x*2);',
  'export function scope(scale){const product=x=>x*scale;return product;}',
].join('\n');
const unit=raise(js,{filename:'sample.js'});
const entries=[
  {source:'radius',types:['number','number']},
  {source:'mix',types:['{a:number,b:number}','number']},
  {source:'reverse',types:['number[2]']},
  {source:'mask',types:['number']},{source:'valid',types:['number']},
  {source:'text',types:['string']},{source:'list',types:['number[]']},
  {source:'product',types:['number'],environment:{scale:'number'}}
];
test('typed functions include record results, omitted argument flags and named closure inputs',()=>{
  const typed=emitTypedInk(unit,{entries});
  assert.deepEqual(typed.exports.map(e=>e.result),['number','{x:number,t:number}','number[2]','number','boolean','string','number[]','number']);
  assert.equal(typed.exports[0].layout.at(-1).kind,'defined');
  assert.equal(typed.exports.at(-1).layout.at(-1).name,'scale');
  assert.match(typed.source,/js-math.ink/);
  const found=discoverTypedInk(unit);
  assert.deepEqual(found.find(e=>e.source==='product').environment,{scale:'number'});
  assert.ok(found.find(e=>e.source==='scope').unsupported);
});
test('ambiguous and unsupported inputs fail at the JS source',()=>{
  for(const code of ['function f(x){return Math.random()*x}',
    'function f(Math){return Math.sin(0)}','function f(x){return x.missing()}',
    'function f(x){return external+x}','function f(x){return f(x)}',
    'function f(x){return x;} function outer(){function f(x){return x*2;}}']){
    assert.throws(()=>emitTypedInk(raise(code,{filename:'test.js'}),{entries:[{source:'f',types:['number']}]}),
      e=>e.code==='ink-typed-unsupported'&&e.location.filename==='test.js'&&e.location.line===1,code);
  }
});
test('JS to checked Ink and back preserves typed results, defaults and captures',{skip:!process.env.INK},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ink-typed-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const checked=checkInk(unit,{entries,mode:'typed',compiler:process.env.INK,output:join(dir,'admission')});
  const built=compileInk(checked);
  const {functions}=await import(pathToFileURL(built.destination));
  const captures={scale:7};
  const api=bindTypedInk(functions,checked.receipt.exports,captures);
  const expected=await import('data:text/javascript,'+encodeURIComponent(js));
  for(const x of [-0,0,1,3.25,-7,Number.MIN_VALUE,NaN,Infinity,-Infinity]){
    for(const name of ['mask','valid','radius'])assert.deepEqual(api[name](x),expected[name](x));
    assert.deepEqual(api.radius(x,0),expected.radius(x,0));
    assert.deepEqual(api.reverse([x,2]),expected.reverse([x,2]));
    assert.deepEqual(api.list([x,x,3]),expected.list([x,x,3]));
    const pair={a:x,b:4};
    assert.deepEqual(api.mix(pair,0.4),expected.mix(pair,0.4));
    assert.deepEqual(api.product(x),expected.scope(captures.scale)(x));
    captures.scale--;
  }
  assert.equal(api.text('🚀'),expected.text('🚀'));
  let reads=0;
  assert.throws(()=>api.mix({get a(){reads++;return 1},b:1},2),TypeError);
  assert.equal(reads,0);
  assert.throws(()=>api.reverse([1]),TypeError);
  assert.throws(()=>api.list(new Array(3)),TypeError);
  assert.throws(()=>api.radius(null),TypeError);
});
