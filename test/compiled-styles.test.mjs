import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {validateUnit, WebDiagnostic} from '@ink/web-ir';
import {raise} from '@ink/raising-css';
import {ts} from '@ink/web-syntax';
import {compileInline, compileStyles, raiseStyles} from '../view/styles.mjs';
import {checkedNode, compileDynamic} from '../view/styles/dynamic.mjs';
import {compileView} from '../view/compiler.mjs';
import {exportRustView} from '../view/host.mjs';

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');

function dynamicProgram(style,expr,options={}) {
  const file='view.tsx';
  const source=[
    'declare const x:number, ratio:number, angle:number, hot:boolean, unknownColor:string;',
    'declare const tone:"#ff0011"|"#1122ff";',
    'const style = '+style+';',
  ].join('\n');
  const settings={target:ts.ScriptTarget.ESNext,noLib:true,noResolve:true,strict:true};
  const host=ts.createCompilerHost(settings);
  const sf=ts.createSourceFile(file,source,settings.target,true,ts.ScriptKind.TSX);
  host.getSourceFile=name=>name === file ? sf : undefined;
  const program=ts.createProgram([file],settings,host);
  const tree=program.getSourceFile(file);
  assert.deepEqual(program.getSyntacticDiagnostics(tree),[]);
  const obj=tree.statements.at(-1).declarationList.declarations[0].initializer;
  return compileDynamic(obj,{filename:file,checker:program.getTypeChecker(),unitless:new Set(['opacity','zIndex','fontWeight']),...options,
    expr:expr ?? (n=>{
      if (n.text === 'hot') return 'V::Bool(hot)';
      if (n.text === 'tone') return 'V::Lit(tone)';
      assert.ok(['x','ratio','angle'].includes(n.text));
      return 'V::Num('+n.text+')';
    })});
}
const dynamicSource = [
  '{ "--base":hot ? x : 12, width:"calc(var(--base) * 1px + 1px)", height:x,',
  'opacity:ratio, zIndex:x, color:hot ? "#aa4422" : "#22aa44", backgroundColor:tone,',
  'transform:`translateX(${x}px) rotate(${angle}deg) scale(${ratio})`,',
  'outlineColor:`rgb(${x} 0 0 / ${ratio})`, marginLeft:`-${x}px`, paddingTop: hot ? 2 : null }',
].join('\n');

function importedProgram(folder) {
  const sheets=join(folder,'sheets');
  mkdirSync(sheets);
  writeFileSync(join(folder,'entry.html'),[
    '<style>@layer defaults,base,overlay,compact; @layer defaults {#imported {width:17px;height:11px}}</style>',
    '<link rel="stylesheet" href="./sheets/panel.css" media="(min-width:160px)">',
    '<style media="(max-width:199px)">',
    '@import "./sheets/short.css" layer(compact) supports((display:grid) and selector(:where(*)));',
    '</style><div id="imported"></div>',
  ].join('\n'));
  writeFileSync(join(sheets,'panel.css'),[
    '@layer defaults,base,overlay;',
    '@import "./size.css" layer(overlay) supports(display:grid) (min-width:240px);',
    '@import url(./fallback.css) layer(base) supports(not (unsupported:1));',
    '@import "./size.css" layer(overlay) supports(((display:flex) and (color:red))) (max-width:175px);',
    '@import "./not-read.css" layer supports(display:unknown);',
    '@import "./missing.css" supports(selector(:not-supported));',
  ].join('\n'));
  writeFileSync(join(sheets,'fallback.css'),'@import "./panel.css"; #imported {width:61px; height:19px}');
  writeFileSync(join(sheets,'short.css'),'#imported {height:27px}');
  writeFileSync(join(sheets,'size.css'),'#imported {width:93px; background-image:url("./icon.svg")}');
  writeFileSync(join(sheets,'icon.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="6" height="6"/></svg>');
  return compileView(join(folder,'entry.html'));
}

test('local imports preserve conditional layers, source order, resource scope and repeat occurrences',t=>{
  const folder=mkdtempSync(join(tmpdir(),'ink-import-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const {rust,metadata}=importedProgram(folder);
  assert.deepEqual(metadata.inputs.map(i=>i.file).sort(),['entry.html','sheets/fallback.css','sheets/icon.svg',
    'sheets/panel.css','sheets/short.css','sheets/size.css']);
  assert.ok(metadata.inputs.filter(n=>n.dialect==='css').every(n=>n.identity));
  assert.equal(rust.match(/data:image\/svg\+xml;base64,/g).length,2);
  assert.doesNotMatch(rust,/@import|@media|@layer|not-read\.css|size\.css/);
  assert.ok(!rust.includes(folder));
  const entry=join(folder,'test.css');
  writeFileSync(entry,'@import "./sheets/short.css" layer screen;');
  assert.match(compileView(entry).rust,/css::Rule::Layer\(None/);
  for (const source of ['p{} @import "missing.css";','@media screen { @import "missing.css"; }',
      '@import "./sheets/short.css" layer();','@import "./sheets/short.css" supports();',
      '@import "./sheets/short.css" (pointer:high);','@import "./sheets/short.css" layer(one) layer(two);']) {
    writeFileSync(entry,source);
    assert.throws(()=>compileView(entry),e=>e instanceof WebDiagnostic && e.location.filename===entry,source);
  }
  writeFileSync(entry,'@import "https://example.com/blocked.css" layer(theme);');
  assert.throws(()=>compileView(entry),/local compiled resource/);
  writeFileSync(entry,'@import "./sheets/short.css" supports(display:flex);');
  writeFileSync(join(folder,'sheets/short.css'),'\n@import "bad.css" (pointer:invalid);');
  assert.throws(()=>compileView(entry),e=>e instanceof WebDiagnostic &&
    e.location.filename===join(folder,'sheets/short.css') && e.location.line===2);
});

function containerHtml() {
  const source=[
    '<style>',
    ':root {font-size:16px; --wide:74px} body {margin:0;background:white}',
    '#host {container-name:deck outer; container-type:size; width:100%; height:140px; position:relative;',
    ' box-sizing:border-box; border:4px solid black; padding:6px; font-size:20px}',
    '#host::after {content:"";position:absolute;left:12px;top:8px;width:14px;height:12px;background:red}',
    '#host::before {content:"";position:absolute;left:52px;top:8px;width:14px;height:12px;background:red}',
    '#inner {position:absolute;left:12px;top:24px;container:card / inline-size; width:90px;height:54px}',
    '#item {width:20px;height:12px;background:#aa0000}',
    '#strong {width:33px;height:4px} #other{width:15px;height:4px}',
    '#metric{width:18px;height:8px;background:red}',
    '#reading{position:absolute;left:0;top:42px;container:reading / size;width:56px;height:60px}',
    '#needle{width:9px;height:4px}',
    '#moving {position:absolute;top:84px;left:12px;width:24px;height:10px;transition:width 1s linear}',
    '#chip {position:absolute;top:98px;left:116px;container:badge / inline-size;',
    ' --base:12px;--extent:calc(var(--base) * 2);width:var(--extent);height:16px;--tone:#ba1620;background:var(--tone)}',
    '#chip::after {position:absolute;left:2px;top:2px;content:"";width:8px;height:8px;',
    ' --spot:#fad112;background:var(--spot)}',
    '@supports (container-type:inline-size) {',
    ' @container deck (min-width:10em) and (height = 120px) and (orientation:landscape) {',
    '   #host::after {background:#0088ff} #host::before {content:none} #inner {width:164px}',
    ' }',
    ' @container outer (aspect-ratio >= 5/3) {',
    '   @container card (10rem <= inline-size < 170px) { #item {width:var(--wide);background:#10b070} }',
    ' }',
    '}',
    '@container (block-size > 80px) {#item {height:24px}}',
    '@container (width >= 170px) { #item {background:orange} }',
    '@container Deck (width > 100px) { #item {height:1px} }',
    '@container (inline-size >= 0px) {.strong {width:93px} #other {width:88px}}',
    '@container not (width > 0px) {#other{height:40px}}',
    '@container deck not (width < 200px) {#moving{width:124px} #host{height:99px}}',
    '@container card (width >= 70cqw) {#metric{width:64px}}',
    '@container card (width >= calc(70cqi + 1px)) {#metric{height:9px}}',
    '@container deck (width >= 91cqw) {#metric{background:lime}}',
    '@container reading (width > 40cqw) and (height = 50cqh) {#needle{width:14px}}',
    '@layer lower { @container deck (200px = width) {#inner{width:120px}} }',
    '@container deck (min-width:10em) {#chip{--base:28px;--tone:#147de0}}',
    '@media (min-width:250px) {@container deck (width >= 200px) {#chip{--tone:#4e179d}}}',
    '@container badge (width >= 56px) {#chip::after{--spot:#17aa44}}',
    '#item[*|ink-container-match] {width:7px} #strong[*|ink-container-match] {height:8px}',
    '</style><section id="host"><div id="moving"></div><div id="chip"></div><div id="inner"><div id="item"></div>',
    '<div id="strong" class="strong" ink-container-match="d0"></div><div id="metric"></div>',
    '<div id="reading"><div id="needle"></div></div></div></section><div id="other"></div>',
  ].join('\n');
  return compileView('cards.html',{source});
}

function containerTsx() {
  const css=[
    'body{margin:0;background:white} button{position:absolute;left:0;top:80px}',
    '#frame{container:panel / inline-size;font-size:20px}',
    '#enter{height:5px;width:10px} @container panel (width >= 101px){#enter{width:50px;transition:width 1s linear}}',
    '#child{height:20px;width:22px;background:red; @container panel (width >= calc(5em + 1px)) {',
    ' width:55px;background:var(--active);--active:blue}}',
    '#v{writing-mode:vertical-rl;container:turn / inline-size;width:75px;height:125px;position:absolute;top:0;left:130px}',
    '#vchild{width:10px;height:18px;background:orange}',
    '#vlogical{width:8px;height:14px}',
    '@container turn (height < 100cqi) and (height > 80cqi) and (height < 80cqb){#vlogical{width:17px}}',
    '@container turn (height > 60cqmin) and (height < 60cqmax){#vlogical{height:20px}}',
    '@container turn (inline-size >= 125px){#vchild{width:23px}}',
    '@container turn (height >= 125px){#vchild{height:48px;background:lime}}',
    '@container turn (width > 0px){#vchild{height:36px}}',
    '@container turn ((block-size > 0px) or (inline-size > 0px)){#vchild{height:31px}}',
  ].join('\n');
  const source=[
    'import {useState} from "react";',
    'export default function Tile(){ const [step,update]=useState(0);',
    ' return <main><style>{'+JSON.stringify(css)+'}</style>',
    ' <button id="flip" onClick={()=>update((step+1)%4)}>Switch</button>',
    ' {step===2 ? <div id="empty"/> : <section id="frame" style={{width:100+step}}><div id="child"/><div id="enter"/></section>}',
    ' <div id="v"><div id="vchild"/><div id="vlogical"/></div></main>',
    '}',
  ].join('\n');
  return compileView('containers.tsx',{source});
}

test('container conditions become typed guards on each subject including pseudo-elements',()=>{
  const {rust}=containerHtml();
  assert.match(rust,/css::Rule::Container\(css::container::Query/);
  assert.match(rust,/css::container::guard\(0, true\)/);
  assert.match(rust,/css::container::guard\(0, false\)/);
  assert.match(rust,/q\.em \* 10f32/);
  assert.match(rust,/q\.rem \* 10f32/);
  assert.match(rust,/q\.ancestor_inline \* 0\.7f32/);
  assert.doesNotMatch(rust,/with_container_units/);
  assert.match(rust,/200f32 == q\.width/);
  assert.match(rust,/!\(q\.width < 200f32\)/);
  assert.doesNotMatch(rust,/@container|@supports/);
  const nested=containerTsx().rust;
  assert.match(nested,/css::container::Axis::Block, css::container::Axis::Inline/);
  assert.match(nested,/css::media_length\(/);
  assert.equal(compileStyles('@supports (width:calc(1cqi + 2px)){a{width:4px}}').rules,1);
  assert.equal(compileStyles('@supports (container:outer / size){a{width:4px}}').rules,1);
  for (const input of ['@container style(--open:1) {p{width:1px}}',
    '@container (max-width:25%) {p{height:2px}}','@container foo (display:flex) {a{color:blue}}',
    '@container (max-height:2em) {p{--x:100px}} span{width:var(--x)}','@container (100px < width > 200px){p{color:red}}',
    '@container (width == 50px) {p{width:1px}}','@container (width = 50px = 0) {p{width:1px}}',
    '@container (width>5px) {@keyframes fade {to {opacity:0}}}','@container (min-orientation:portrait) {}']) {
    assert.throws(()=>compileStyles(input),WebDiagnostic,input);
  }
});

test('local container variables use the same subject, specificity and conditional precedence',()=>{
  const result=compileStyles([
    '@layer low,high; @layer low {.a {--n:8px; width:var(--n)}}',
    '@layer high {@container abc (width>20rem){@container (height>10rem){.a {--n:32px}}}}',
  ].join('\n'));
  assert.match(result.rust,/guard\(0, false\).*guard\(1, false\)/);
  assert.doesNotMatch(result.rust,/var\(|--n/);
  const local=compileStyles('@container (width>0px){.a{width:var(--x);--x:24px}}');
  assert.equal(local.rules,1);
  assert.equal(local.rust.match(/css::container::guard/g).length,1);
  for (const css of [
    '@container (width>0px){.a{--x:24px}} .a {width:var(--x,8px)}',
    '.a {--x:8px} @container (width>0px){.a{--x:24px}} .a span{width:var(--x)}',
    '.a {--x:8px;--chain:var(--x)} @container (width>0px){.a{--x:24px}} .a span{width:var(--chain)}',
    '.a {--x:8px;width:var(--x)} @container (width>0px){.a{--x:inherit}}',
  ]) assert.throws(()=>compileStyles(css),e=>e.code==='css-native-variable',css);
});

function relativeHtml() {
  // Deliberately no @container. Lengths alone need a post-layout pass.
  const source=[
    '<style>body{margin:0;background:white}',
    '#outer{width:80%;height:160px;border:4px solid black;padding:6px;box-sizing:border-box;container:box / size}',
    '#item{width:50cqw;height:50cqh;background:red}',
    '#inner{container-type:inline-size;width:50%;height:24px}',
    '#nested{width:50cqi;height:25cqb;background:blue}',
    '#math{width:calc(50cqmax - 4px);height:10cqmin}',
    '#free{width:10cqi;height:10cqh}',
    '#v{writing-mode:vertical-rl;container-type:size;width:80px;height:128px}',
    '#turn{width:60px;height:80px;container-type:size} #deep{width:25cqi;height:50cqb}',
    '#vert{width:50cqi;height:50cqb}</style>',
    '<section id="outer"><div id="item"></div><div id="inner"><div id="nested"></div></div>',
    '<div id="math"></div></section><div id="free"></div>',
    '<div id="v"><div id="vert"></div><div id="turn"><div id="deep"></div></div></div>',
  ].join('\n');
  return compileView('units.html',{source});
}

function relativeTsx() {
  const source=[
    'import {useState} from "react";',
    'export default function Panels(){const [n,set]=useState(1);',
    ' return <main><style>{"body{margin:0} #shell{height:100px} #inner{container-type:inline-size;width:50%;height:20px}"}</style>',
    ' <button id="go" onClick={()=> set(n % 4 + 1)}>Resize</button>',
    ' <div id="shell" style={{width:100*n,containerType:n===4?"normal":"size"}}>',
    ' <div id="fixed" style={{width:"50cqi",height:"10cqh"}}/>',
    ' <div id="dynamic" style={{width:`${n*10}cqw`,height:12}}/>',
    ' <div id="inner"><div id="leaf" style={{width:"50cqw",height:"20cqh"}}/></div></div></main>}',
  ].join('\n');
  return compileView('panels.tsx',{source});
}

test('container-relative lengths request measurement only for live declarations',()=>{
  const direct=relativeHtml().rust;
  for (const suffix of ['Cqw','Cqh','Cqi','Cqb','Cqmin','Cqmax']) assert.ok(direct.includes('css::Unit::'+suffix));
  assert.doesNotMatch(direct,/css::Rule::Container\(/);
  for (const source of [direct,relativeTsx().rust,
    compileView('units.html',{source:'<div style="height:2cqb"></div>'}).rust,
    compileView('dynamic.tsx',{source:'export default function Tile({n}:{n:number}){return <div style={{width:`${n}cqi`}}/>}'}).rust,
    compileStyles('@supports (width:1cqi) {:root{--w:5cqw} .a {width:var(--w)}}').rust,
  ]) assert.match(source,/\.with_container_units\(\)/);
  assert.equal(compileInline('height:1cqh').containerUnits,true);
  assert.equal(dynamicProgram('{width:`${x}cqw`}').containerUnits,true);
  const inert=':root{--unused:1cqi} @supports (width:1cqw) {.x{width:15px;content:"2cqb"}}';
  assert.doesNotMatch(compileStyles(inert).rust,/with_container_units/);
});

test('standalone exports carry verified container and paint support with relative Cargo paths',t=>{
  const tmp=mkdtempSync(join(tmpdir(),'ink-container-export-'));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const {directory,manifest}=exportRustView(relativeHtml(),join(tmp,'app'));
  const cargo=readFileSync(manifest,'utf8');
  assert.match(cargo,/\[patch\."https:\/\/github\.com\/DioxusLabs\/blitz"\]/);
  assert.doesNotMatch(cargo,/path\s*=\s*"([/\\]|[A-Za-z]:)/);
  for (const name of ['blitz-dom','blitz-paint']) {
    assert.ok(cargo.includes(name+' = { path = "vendor/'+name+'" }'));
    const vendor=join(directory,'vendor',name);
    assert.doesNotMatch(readFileSync(join(vendor,'Cargo.toml'),'utf8'),/path\s*=\s*"([/\\]|[A-Za-z]:)/);
    const result=execFileSync(process.execPath,[join(vendor,'regenerate.mjs'),'--check'],{cwd:tmp,encoding:'utf8'});
    assert.match(result,new RegExp('Verified '+name+' [a-f0-9]{40} SHA-256 [a-f0-9]{64}'));
  }
});

function geometryProgram() {
  return compileView('geometry.tsx',{source:[
    'import {useRef,useState} from "react";',
    'export default function Geometry() {',
    ' const [wide,setWide]=useState(false);',
    ' const [text,report]=useState("untouched");',
    ' const box=useRef<HTMLDivElement>(null);',
    ' function read() {',
    '   const node=box.current;',
    '   if (!node) return;',
    '   const r=node.getBoundingClientRect();',
    '   report([r.x,r.y,r.left,r.top,r.right,r.bottom,r.width,r.height,node.offsetWidth,node.offsetHeight].join("/"));',
    '   setWide(!wide);',
    ' }',
    ' return <main>',
    '   <style>{"body{margin:0} #plain{position:absolute;left:4px;top:70px;width:70px;height:26px}"}</style>',
    '   <div id="moving" ref={box} onClick={read} style={{position:"absolute",left:20,top:10,width:60.5,height:20.5,',
    '     transformOrigin:"0 0", transform:wide ? "translate(80px,25px) scale(2,1.5)" : "translate(100px,30px) scale(1.5,2)"}}/>',
    '   <button id="plain" onClick={()=>report("plain")}>Read</button>',
    '   <div style={{position:"absolute",left:241,top:20,width:55,height:38,transform:"rotate(30deg)",fontSize:14,lineHeight:"18px"}}>',
    '     <span id="words"><span id="upper">MMM</span><br/><span id="lower">i</span></span>',
    '   </div>',
    '   <output>{text}</output>',
    ' </main>',
    '}',
  ].join('\n')});
}

function gradientProgram() {
  const source = [
    'import {useState} from "react";',
    'export default function Gradients(){',
    ' const [hot,setHot]=useState(false);',
    ' return <main>',
    '  <style>{"body{margin:0} main>div{height:16px} #band{background-image:linear-gradient(90deg,red,blue)}"}</style>',
    '  <div id="band" style={{backgroundBlendMode:hot ? "multiply" : "screen",backgroundColor:"lime"}} />',
    '  <div style={{background:"repeating-linear-gradient(red 35%,transparent 35%,blue 35%), black"}} />',
    '  <div style={{background:"repeating-radial-gradient(red 35%,blue 35%)"}} />',
    '  <div style={{background:"repeating-conic-gradient(red 35%,lime 35%,blue 35%)"}} />',
    '  <button id="switch" onClick={()=>setHot(!hot)}>Toggle blending</button>',
    ' </main>',
    '}',
  ].join('\n');
  return compileView('gradients.tsx',{source});
}

test('a reactive TSX gradient and blend mode stay typed across both branches',()=>{
  const {rust}=gradientProgram();
  assert.match(rust,/cx\.typed_style\(/);
  for (const mode of ['Screen','Multiply']) assert.ok(rust.includes('Blend::'+mode));
  for (const kind of ['linear','radial','conic']) assert.ok(rust.includes('css::'+kind+'('));
  assert.doesNotMatch(rust,/linear-gradient|radial-gradient|conic-gradient|background-blend-mode|set_style_property/);
});

function liveProgram() {
  const source = [
    'import {useState} from "react";',
    'type Color = "#136acc" | "#ad3825";',
    'function Sample(props:{tone:Color;w:number}) {',
    ' const color:Color=props.tone;',
    ' return <div id="union" style={{position:"absolute",top:50,left:0,width:props.w,height:12,backgroundColor:color}} />;',
    '}',
    'function Mixed(props:{tone:string;w:number}) {',
    ' return <div id="mixed" style={{backgroundColor:props.tone, position:"absolute",top:50,left:90,width:props.w/2,height:12}} />;',
    '}',
    'export default function Dynamic(){',
    ' const [hot,setHot]=useState(false);',
    ' const w=hot ? 84 : 40, x=hot ? 20 : 0;',
    ' return <main>',
    '  <style>{"body {margin:0} #bar {position:absolute;top:0;left:0} #flip{position:absolute;top:72px;left:0}"}</style>',
    '  <style>{"#state {width:24px;height:4px} @supports selector(:has(.lit)) { main:has(> .lit) > #state {width:40px} }"}</style>',
    '  <div id="state"/>',
    '  <div id="wheel" style={{position:"absolute",top:50,left:140,width:12,height:12,',
    '    backgroundColor:`color-mix(in srgb, hsl(${x*6}deg 100% 50%) 75%, blue)`}}/>',
    '  <button id="flip" onClick={()=>setHot(!hot)}>Toggle</button>',
    '  <Sample w={w} tone={hot ? "#136acc" : "#ad3825"} />',
    '  <Mixed w={w} tone={hot ? "rgb(24, 68, 160)" : "rgb(174, 24, 38)"} />',
    '  <div id="bar" className={hot?"lit":"idle"} style={{"--span":w, width:"calc(var(--span) * 1px + 1px)", height:w/2,',
    '    backgroundColor:hot ? "#136acc" : "#ad3825", opacity:hot ? 1 : 0.5,',
    '    transform:`translateX(${x}px)`} as React.CSSProperties & {"--span":number}} />',
    ' </main>',
    '}',
  ].join('\n');
  return compileView('dynamic.tsx',{source});
}

test('the view compiler joins checked TypeScript against validated style expressions',()=>{
  const tree=text=>ts.createSourceFile('a.ts',text,ts.ScriptTarget.ESNext,true);
  const a=tree('const x = 2 * 4;'), b=tree(a.text);
  const init=node=>node.statements[0].declarationList.declarations[0].initializer;
  assert.equal(checkedNode(init(a),b),init(b));
  assert.equal(checkedNode(init(a),tree('const x = 2 * 5;')),undefined);
  const {rust}=liveProgram();
  assert.match(rust,/cx\.typed_style\(/);
  assert.equal(rust.match(/cx\.typed_style\(/g).length,3);
  assert.match(rust,/css::color_mix/);
  assert.match(rust,/css::absolute_color\(css::Space::Hsl, \[Some\(css::dynamic::number/);
  assert.equal(rust.match(/cx\.mixed_style\(/g).length,1);
  assert.match(rust,/css::Math::Product/);
  assert.match(rust,/css::TransformOp::TranslateX/);
  assert.doesNotMatch(rust,/--span|var\(--|translateX\(|set_style_property|\.parse_style/);
});

test('a mixed JSX plan moves only an independent open-ended string after the typed block',()=>{
  const order=[];
  const mixed=dynamicProgram('{width:x,backgroundColor:unknownColor,height:ratio}',node=>{
    order.push(node.text);
    return 'V::Null';
  },{mixed:true});
  assert.deepEqual(order,['x','unknownColor','ratio']);
  assert.ok(mixed.mixed);
  assert.match(mixed.rust,/"background-color"\.to_owned\(\)/);
  assert.match(mixed.rust,/css::P::Width/);
  assert.match(mixed.rust,/css::P::Height/);
  assert.doesNotMatch(mixed.rust,/css::P::BackgroundColor/);
  const finite=dynamicProgram('{backgroundColor:tone,width:x}',undefined,{mixed:true});
  assert.equal(finite.mixed,false);
  assert.match(finite.rust,/css::P::BackgroundColor/);
  assert.doesNotMatch(finite.rust,/__ink_pair/);
  const conditional=dynamicProgram('{"--a":x,"--b":ratio,width:hot?"calc(var(--a) * 1px)":"calc(var(--b) * 1px)"}');
  assert.equal(conditional.mixed,false);
  assert.equal(conditional.rust.match(/css::dynamic::number/g).length,2);
  const reject=()=>assert.fail('An unsafe plan must fail before expression emission');
  for (const object of ['{backgroundColor:unknownColor,background:"red"}','{background:"blue",backgroundColor:unknownColor}',
    '{marginLeft:unknownColor,marginInlineStart:x}', '{width:unknownColor,inlineSize:x}',
    '{columnWidth:unknownColor,columns:"3 10em"}',
    '{color:unknownColor,all:"unset"}','{width:x,color:unknownColor,backgroundColor:unknownColor}',
    '{color:unknownColor}', '{"--x":unknownColor,color:"var(--x)"}',
    '{"--size":x, width:"calc(var(--size) * 1px)",color:unknownColor}']) {
    assert.equal(dynamicProgram(object,reject,{mixed:true}),undefined,object);
  }
});

test('typed JSX style holes use exact token locations and select only authored values',()=>{
  const dynamic=dynamicProgram(dynamicSource);
  assert.equal(dynamic.fields,11);
  assert.equal(dynamic.slots,10);
  assert.match(dynamic.rust,/css::dynamic::number/);
  assert.match(dynamic.rust,/css::dynamic::integer/);
  assert.match(dynamic.rust,/css::TransformOp::Rotate/);
  assert.match(dynamic.rust,/css::dynamic::channel/);
  assert.match(dynamic.rust,/::Px, 1f32/);
  assert.doesNotMatch(dynamic.rust,/set_style_property|var\(--|--base|translateX\(|format!|parse\(/);
  const single=dynamicProgram('{height:x, width: x + "px", transform:`scale(${ratio})`}');
  assert.equal(single.rust.match(/V::Num\(ratio\)/g).length,1);
  assert.equal(single.rust.match(/css::dynamic::number/g).length,4);
  const reject=()=>assert.fail('The generator must not run for a fallback path');
  for (const object of ['{color:unknownColor}', '{...style}', '{height:x, color:unknownColor}',
    '{"--external":x}', '{color:`#${x}`}','{[unknownColor]:x}']) {
    assert.equal(dynamicProgram(object,reject),undefined,object);
  }
  assert.throws(()=>dynamicProgram('{width:x, color:hot?"red":"blue; width:20px"}'),e=>
    e instanceof WebDiagnostic && e.location.filename==='view.tsx' && e.location.line===3);
});
const layouts = ['cascade','lines','paint','tracks','viewport'];
const sources = Object.fromEntries(layouts.map(name => [
  name, read('./layout-fixtures/' + name + '.html').match(/<style>([\s\S]*?)<\/style>/)[1],
]));
sources.gradient_blend = read('./layout-fixtures/gradient-blend.html').match(/<style>([\s\S]*?)<\/style>/)[1];
sources.panel = read('../examples/linked-ui/styles.ts').split('\x60')[1];
const cursors=('auto default none context-menu help pointer progress wait cell crosshair text vertical-text alias copy move '+
  'no-drop not-allowed grab grabbing e-resize n-resize ne-resize nw-resize s-resize se-resize sw-resize w-resize '+
  'ew-resize ns-resize nesw-resize nwse-resize col-resize row-resize all-scroll zoom-in zoom-out').split(' ');
sources.cursors='body{margin:0} div{position:absolute;top:0;height:14px;width:14px}\n'+cursors.map((cursor,i)=>
  '.cursor'+i+'{left:'+(i*16)+'px;cursor:'+cursor+'}').join('\n');
test('browser cursor keywords lower to native CSS including splitter handles',()=>{
  for (const cursor of cursors) assert.match(compileInline('cursor:'+cursor).rust,/css::CursorKind::/);
  assert.match(compileInline('cursor:EW-RESIZE').rust,/css::CursorKind::EwResize/);
  const source='export default function Split(){return <div style={{cursor:"ew-resize"}}/>}';
  assert.match(compileView('split.tsx',{source}).rust,/css::CursorKind::EwResize/);
  for (const bad of ['resize','resize-ew','e-resize w-resize','url(icon.cur), pointer']) {
    assert.throws(()=>compileInline('cursor:'+bad), WebDiagnostic);
  }
});
sources.motion = [
  '@keyframes grow { from { height: 10px } to { height: 90px } }',
  '#item { width: 60px; transition: width 1s linear }',
  '#item.wide { width: 160px }',
  '#item > .link { display:block; width: 50%; animation: grow 1s linear both }',
].join('\n');
sources.easing = [
  '#curve {width:20px;height:20px; transition:unknown-prop 3s ease,',
  ' width calc(250ms * 4) linear(0, .25 25% 75%, 1),height 1s steps(4, end) -250ms}',
  '#curve.active {width:180px;height:100px}',
  '#missing {width:20px; transition:width calc(500ms + .5s) linear(0, .25, 1)}',
  '#missing.active {width:180px}',
  '.other {animation:slide 1s ease-in-out calc(-250ms + .15s) calc(2 + 1) alternate both;',
  ' transition:--Accent 2s cubic-bezier(calc(.5), .4, .25, .1); animation-timing-function:linear(0 20%, .5 10%, 1)}',
].join('\n');

test('easing retains omitted inputs, flat segments, calculated times and list slots',()=>{
  const code=compileStyles(sources.easing).rust;
  assert.match(code,/css::linear_easing\(vec!\[\(0f32, None\), \(0.25f32, Some\(0.25f32\)\), \(0.25f32, Some\(0.75f32\)\)/);
  assert.match(code,/css::v::TransitionProperty::Unsupported\(css::CustomIdent\("unknown-prop"/);
  assert.match(code,/css::v::TransitionProperty::Custom\("Accent"/);
  assert.match(code,/css::Leaf::Time\(css::v::NoCalcTime::from_seconds\(0.25f32/);
  assert.match(compileInline('animation:1s linear linear').rust,/css::animation\("linear"\)/);
  const dynamic=dynamicProgram('{transition:`width ${x}ms linear(0,${ratio} 40% 60%,1)`,animationTimingFunction:`steps(${x},jump-none)`}');
  assert.equal(dynamic.slots,3);
  assert.match(dynamic.rust,/css::dynamic::integer/);
  for (const invalid of ['steps(1,jump-none)','steps(0)','linear(0 0% 100%)','linear(0,30%)','cubic-bezier(-1, 0, 1, 1)']) {
    assert.throws(()=>compileInline('animation-timing-function:'+invalid),WebDiagnostic,invalid);
  }
  for (const invalid of ['-2s','calc(12px)','calc(1s + 10%)','calc(1s + 2)']) {
    assert.throws(()=>compileInline('transition-duration:'+invalid),WebDiagnostic,invalid);
  }
});

sources.focus = [
  'main { width:240px;',
  '  > button, > input { display:block; box-sizing:border-box; padding:0; border:none; width:64px; height:24px }',
  '  :where(&):focus-within { width:300px }',
  '  > :is(button,input):not([disabled]):focus { width:90px }',
  '  > :is(button,input):not([disabled]):focus-visible { width:130px }',
  '  > button[*|ink-focus-visible] {margin-left:5px}',
  '  .child { height:12px; &:not(.skip) { width:11px } }',
  '  @media (width > 500px) { .child { height:16px } }',
  '  > .child::before { content:"Before" }',
  '}',
].join('\n');

test('nested rules retain enclosing selectors and source locations through graph discovery', () => {
  const options = {filename:'nested.css'};
  const unit = raiseStyles(sources.focus,options);
  validateUnit(unit);
  assert.equal(unit.diagnostics.length,0);
  assert.equal(unit.parser.nesting,'ink-style-block-v1');
  assert.equal(unit.tree.children[0].block.children[1].loc.start.line,2);
  const result = compileStyles(sources.focus,options);
  assert.equal(result.identity,unit.identity);
  assert.match(result.rust,/css::focus_visible\(\)/);
  assert.match(result.rust,/css::Element::Before/);
  assert.match(result.rust,/css::Pseudo::FocusWithin/);
  assert.deepEqual(raiseStyles('main{ color:red }',options),raise('main{ color:red }',options));
  const raw = {context:'selectorList',filename:'selector.css'};
  assert.deepEqual(raiseStyles(':is(a,button)',raw),raise(':is(a,button)',raw));
  const explicit = compileStyles('.p { :is(&, .x) {color:green} }');
  assert.doesNotMatch(explicit.rust,/Combinator::Descendant/);
  for (const invalid of ['.p{.child{color: (}}','.p{.child{width red}}',
    '.p:has(::after) {color:blue}', 'button:not(::before) {color:teal}', '::before{ & .child{opacity:1} }']) {
    assert.throws(()=>compileStyles(invalid), WebDiagnostic,invalid);
  }
});
sources.selector_lists = [
  ':is(.cell,#strong:unknown) {height:71px}',
  ':is(.cell,#valid) {margin-left:9px}',
  '.cell {width:20px;height:14px;margin-left:4px}',
  ':where(.cell,::after) {height:80px}',
  ':is( #, .cell ) {padding-left:2px}',
  ':where(:unknown) {width:101px!important}',
  ':is() {height:901px!important}',
  '.cell:nth-child(2 of .eligible) {width:32px}',
  '.cell:nth-last-child(1 of .eligible) {height:28px}',
  '*|section[DATA-tag="ok" i][|lang|=en][*|data-list~=one] {margin-right:11px}',
  '|section {margin-right:101px!important}',
  'section[DATA-tag="ok" s] {margin-right:201px!important}',
  ':is(:has(> :bad),:has(> .eligible)) {padding-top:3px}',
  '@supports selector(:is(.cell,:bad)) { .cell {height:401px!important} }',
  '@supports selector(:where(.cell,#)) { .cell {height:402px!important} }',
].join('\n');

test('selector list recovery is local to :is() and :where(), excluding feature tests',()=>{
  const unit=raiseStyles(sources.selector_lists,{filename:'branches.css'});
  validateUnit(unit);
  assert.equal(unit.diagnostics.length,0);
  assert.equal(unit.parser.forgiving,'selectors-4');
  const {rust}=compileStyles(sources.selector_lists);
  assert.match(rust,/css::never_matches\(\)/);
  assert.match(rust,/css::Part::ID\("valid"/);
  assert.match(rust,/css::Part::ExplicitAnyNamespace/);
  assert.match(rust,/css::Part::ExplicitNoNamespace/);
  assert.match(rust,/css::attribute\("DATA-tag", "data-tag", false,/);
  assert.match(compileStyles('.x[foo\\|bar] { color:red }').rust,/local_name: "foo\|bar"/);
  assert.doesNotMatch(rust,/unknown|strong|401f32|402f32/);
  const recovered=compileStyles(':where(.ok, [foo="a,b"]#, .later, :invalid-branch(a,b)) { height: 2px }');
  assert.match(recovered.rust,/Class\("ok"/);
  assert.match(recovered.rust,/Class\("later"/);
  assert.doesNotMatch(recovered.rust,/a,b|foo|invalid-branch/);
  assert.equal(compileStyles('@supports selector(:is(.ok,.later)) { div{height:1px} }').rules,1);
  for (const head of ['svg|div','[xlink|href]','.cell,:unknown',':not(.cell,:unknown)',':has(.cell,:unknown)',
    ':nth-child(2 of .cell,:unknown)',':not(.cell,#)',':is(.ok,#), :bogus',':not()',':has()']) {
    assert.throws(()=>compileStyles(head+' {height:3px}'),WebDiagnostic,head);
  }
  assert.throws(()=>compileStyles(':is(.ok,#){ width:red; }'),WebDiagnostic);
});

sources.advanced = [
  ':root { --gap: 20px }',
  '@media (width < 500px) { :root { --gap: 10px } }',
  'main { --size: 20px; display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: var(--gap); width: 310px }',
  'main:has(> a[role=button i]) { width: 340px }',
  'main > a:nth-child(odd):where([data-test]) { height: calc(2 * var(--size)); font-variant-numeric: tabular-nums }',
  'main > a { &:focus-visible, &:hover { outline: 2px solid currentColor; outline-offset: -2px } }',
  'path { fill: #abc; stroke: currentColor; stroke-width: 2; stroke-linejoin: round; stroke-dasharray: 3 5; fill-opacity: .85 }',
  'footer { filter: contrast(1) blur(1px) sepia(0); aspect-ratio: 4 / 3; text-overflow: ellipsis }',
  'footer::after { content: \'" }; panic!("payload") //\' }',
  'nav { transition: transform 150ms cubic-bezier(.2, .4, .6, 1), opacity 300ms steps(3, end);',
  'transform: translateY(5px) rotate(30deg) scale(1.5); transform-origin: bottom left;',
  'width: clamp(10px, 50vw - 1rem, 400px); border: 2px solid hsl(60 50% 60%);',
  'background: linear-gradient(to bottom right, rgba(0,0,0,.3), transparent 80%) }',
].join('\n');


sources.areas = [
  '#board { display: grid; grid: [header] "logo title" 32px [body] "nav page" 64px [end] / [left] 60px [right] 1fr; width: 300px; gap: 4px 10px }',
  '#page { grid-area: page } #nav { grid-area: nav } #title { grid-area: title } #logo { grid-area: logo }',
  '#flow {display:grid; grid:auto-flow dense 24px / repeat(2, minmax(0, 1fr) [edge]) }',
  '#fit { grid-template-columns: [first] repeat(auto-fit,minmax(10em,1fr)) [last]; max-width:fit-content(70%) }',
].join('\n');
sources.math = [
  'body {margin:0}',
  '#calc { --gap: 5px; width:min(100% - 2 * var(--gap), 440px); height:round(up,33px,10px); display:block flex }',
  '#half { width:calc((100% - 20px) / 2); height:calc(hypot(30px,40px) - abs(-6px)); flex:0 0 auto }',
  '#rest { height:calc(mod(-1px, 8px) + rem(31px, 10px) + 2px); flex:1; line-height:calc(3 / 2) }',
  '.extras { width:calc(24px * sin(pi / 2)); height:clamp(none,50%,20px);',
  'margin: calc(2px * pow(2,3)) calc(1px * sqrt(4)) calc(2px * log(8,2)) calc(1px * exp(0));',
  'flex-grow:calc(2 * sign(1em)); flex-shrink:calc(progress(1,0,3)); box-shadow:0 1px calc(2px + 1em) #f00 }',
].join('\n');
sources.preferences = [
  '#controls {width:1px;height:1px}',
  '@media only screen and (prefers-reduced-motion:no-preference) { #controls {width:50px} }',
  '@media screen and (prefers-reduced-motion) { #controls {width:80px} }',
  '@media print and (orientation:landscape) { #controls {width:110px} }',
  '@media not print and (orientation:landscape) { #controls {height:25px} }',
  '@media (prefers-contrast:more) { #controls {height:32px} }',
  '@media (prefers-contrast:less) { #controls {height:40px} }',
  '@media (prefers-contrast:custom) and (forced-colors:active) { #controls {height:48px} }',
  '@media (prefers-contrast) and (prefers-reduced-transparency:reduce) { #controls {z-index:20} }',
  '@media (pointer:coarse) and (hover:none) { #controls {margin-left:7px} }',
  '@media (any-pointer:fine) and (any-pointer:coarse) and (any-hover:hover) { #controls {margin-right:9px} }',
  '@media (pointer:none) and (any-pointer:none) and (any-hover:none) { #controls {margin-right:15px} }',
  '@media (pointer:fine) and (hover) and (forced-colors:none) { #controls {margin-left:11px} }',
].join('\n');
sources.media_math = [
  ':root { font-size:30px; --width:30px; --height:10px }',
  '@media (min-width:calc(20em + 10vw)) and (min-resolution:96dpi) { :root { --width:120px } }',
  '@media (4/3 < aspect-ratio <= 16/9) { :root { --width:80px } }',
  '@media (orientation:portrait) or ((min-width:480px) and (resolution >= 2x)) { :root { --height:60px } }',
  '#responsive { width:var(--width); height:var(--height) }',
].join('\n');
sources.features = [
  ':root {--span:40px}',
  '#enhanced { width:var(--span); height:20px }',
  '@supports ((display:grid) and (width:calc(100% - 2em))) or (unknown-prop:1) { :root {--span:140px} }',
  '@supports selector(:has(> .child)) and selector(:focus-visible) { #enhanced:has(> .child) {height:36px} }',
  '#next {width:24px} @layer status { :is(#enhanced:has(> .child)) + #next {height:16px} }',
  '@supports not (transform-style:preserve-3d) { #enhanced {padding-left:12px} }',
  '@supports (unknown-prop:1) { :root {--span:901px} .a {unknown-prop:bad} }',
  '@supports selector(::unavailable) or future-feature(x) { #enhanced {width:902px} }',
  '#enhanced { @supports (display:flex) { display:flex } }',
].join('\n');

test('feature queries gate declaration construction, selectors and variable collection',()=>{
  const result=compileStyles(sources.features);
  assert.equal(result.conditions,6);
  assert.match(result.rust,/css::v::Display::Flex/);
  assert.match(result.rust,/140f32/);
  assert.doesNotMatch(result.rust,/901f32|902f32|future-feature|unknown-prop|@supports|Rule::Media/);
  assert.equal(compileStyles('@supports (width:var(--later)) { p { height:1px } }').rules,1);
  assert.equal(compileStyles('@supports (width:red) { p { height:1px } }').rules,0);
  assert.equal(compileStyles('@supports (margin:10px 1s) { p { height:1px } }').rules,0);
  assert.equal(compileStyles('@supports selector(:invalid) { p { height:1px } }').rules,0);
  for (const bad of ['@supports (width:1px) and {}','@supports (width:1px) and (height:5px) or (color:red) {}',
    '@supports (display:grid) { p{unknown-prop:bad} }']) {
    assert.throws(()=>compileStyles(bad), WebDiagnostic,bad);
  }
});
sources.variables = [
  '@layer base, app;',
  '@layer base { #layer { --w:80px; --h:20px !important } @layer inner { #layer { --w:140px; --h:40px !important } } }',
  '@layer app { #layer { --w:revert-layer; --h:60px !important } }',
  '#layer { width:var(--w); height:var(--h) }',
  ':root { --base:17px; --derived:calc(2 * var(--base)); --invalid:initial; --parent:28px }',
  '.override { --base:70px; width:var(--derived); height:var(--invalid,33px) }',
  '.card { --parent:20px; > .child { --parent:unset; --height:9px; width:var(--parent); height:var(--height) } }',
  '#cycle { --x:var(--ok,var(--y)); --ok:40px; --y:var(--x); --missing:var(--unknown);',
  'width:var(--x,43px); height:var(--missing,var(--unused,23px)) }',
  '#switch { --span:50px; width:var(--span,110px); height:24px;',
  '  &.active { --span:150px } &:focus { --span:170px } }',
  '#switch::before { content:"-"; display:block; width:var(--span,110px); height:2px }',
  '@media (max-width:400px) { #switch.active { --span:initial } }',
].join('\n');
sources.typography = [
  'ol {list-style:none} li {list-style:inside square;list-style-type:"*"}',
  'em {font:italic small-caps 700 18px/1.5 Georgia,serif; font-variant:small-caps tabular-nums;',
  'font-feature-settings:"tnum" on, "smcp" off; font-variation-settings:"wght" 510; font-kerning:normal;',
  'text-decoration:underline dotted red 1px; text-underline-offset:0.2em; text-wrap:balance; text-indent:1em;',
  'line-break:normal; word-wrap:break-word; word-break:keep-all; writing-mode:vertical-rl; vertical-align:bottom }',
  'section {all:unset; display:inline grid; grid-gap:8px 16px; place-content:first baseline;',
  'border-inline:1px solid teal; border-inline-color:red blue; border-block-style:dotted solid;',
  'border-start-end-radius:1em; overflow-inline:hidden; place-self:safe end unsafe center }',
  'table {border-collapse:separate; border-spacing:2em 1px; table-layout:fixed; caption-side:bottom }',
  'button {appearance:none; touch-action:manipulation; overscroll-behavior:contain; transform-style:preserve-3d;',
  'transition:opacity 0.3s allow-discrete; animation-composition:add; line-clamp:3; -webkit-line-clamp:2;',
  'text-rendering:optimizeLegibility; alignment-baseline:text-top; flex:calc(2 + 1) 1 2rem }',
].join('\n');

test('logical, inline and font shorthands expand into the correct longhands and resets', () => {
  const code = compileStyles(sources.typography).rust;
  assert.match(code,/css::reset\(css::Short::All, css::Wide::Unset/);
  for (const name of ['Font','FontVariant','TextWrap','TextDecoration','ListStyle','BorderInline','VerticalAlign']) {
    assert.ok(code.includes('css::reset(css::Short::'+name+', css::Wide::Initial'),name);
  }
  for (const name of ['BorderInlineStartStyle','BorderInlineEndStyle','BorderBlockEndStyle','FontFeatureSettings',
    'FontVariantCaps','FontVariantNumeric','TextDecorationThickness','TextWrapStyle','BaselineShift','ColumnGap']) {
    assert.ok(code.includes('css::P::'+name+'('),name);
  }
  assert.match(code,/css::v::Display::InlineGrid/);
  assert.match(code,/css::v::TransitionBehavior::AllowDiscrete/);
  assert.match(code,/css::P::FlexGrow\(css::Positive\(css::calc_number\(css::Math::Sum/);
  assert.match(code,/css::P::LineClamp\(.*webkit_legacy: false/);
  assert.match(code,/css::P::LineClamp\(.*webkit_legacy: true/);
  assert.match(code,/FontTag\(1953396077\)/); // big-endian "tnum"
  assert.match(code,/JustifyContent\(css::v::ContentDistribution::new\(css::Align::START/);
  assert.match(code,/AlignSelf\(css::v::SelfAlignment\(css::Align::END \| css::Align::SAFE/);
  assert.match(code,/JustifySelf\(css::v::SelfAlignment\(css::Align::CENTER \| css::Align::UNSAFE/);
  assert.match(compileInline('font:medium Georgia;vertical-align:middle').rust,/css::v::AlignmentBaseline::Middle/);
  const math = compileStyles(sources.math).rust;
  for (const op of ['Hypot','Abs','ModRem','Round','Sign','Pow','Log','Sin','Progress','Invert']) {
    assert.ok(math.includes('css::Math::'+op+'(') || math.includes('css::Math::'+op+' {'),op);
  }
  for (const bad of ['font-feature-settings:"xx"','font-variation-settings:"abcd"','width:abs(1px,2px)',
    'width:round(1em,2)','width:min(2px,3)','box-shadow:0 1px calc(1em + 20%) red','height:pow(2px,3px)']) {
    assert.throws(()=>compileInline(bad), WebDiagnostic,bad);
  }
});
sources.font_face = [
  '@font-face {font-family: "Compiled"; font-display: swap; font-weight: 200 700; font-style: oblique 0deg 15deg;',
  'src: local("Fallback"), url(data:font/woff2;base64,QUFBQQ==) format("woff2");',
  'unicode-range: U+0020-007E, U+2026; ascent-override: 90%; size-adjust: 95% } body {font-family: "Compiled", sans-serif}',
].join('\n');
// A constant three by three RGBA PNG with every pixel set to (25,90,176,255).
const swatch = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAEUlEQVR4nGOQjNrwH4YZcHIAaOETM9/jNTsAAAAASUVORK5CYII=';
sources.paint_probe = [
  'body {margin:0}',
  '#swatch { display:block; width:60px; height:60px; background:url(data:image/png;base64,' + swatch + ') center/cover no-repeat #d43 }',
  ':is(#swatch,button):not([disabled]):hover { background: #03a052 }',
  '#swatch:focus:not([disabled]) { background: #ae4218 }',
  '#swatch:focus-visible:not([disabled]) { background: #5712bd }',
  '.layers {background: radial-gradient(circle at left top,#222,white 90%) no-repeat center/cover,',
  'conic-gradient(from .25turn at 50% 40%,green, 20deg, red 25%, blue); background-blend-mode: multiply, normal;',
  'object-position:right 2px bottom 8px; background-position: left bottom, center top }',
].join('\n');
sources.text_flow = [
  'html, body { padding:0; margin:0; }',
  '#columns { width:212px; columns:100px calc(3 / 2); column-gap:12px }',
  '#columns > div { height:20px } #columns > .span {column-span:all;height:10px}',
  '#columns.wide {width:320px; columns:3 90px;column-gap:10px}',
  '.measure {font:16px/20px monospace; width:1px; font-optical-sizing:none; unicode-bidi:isolate;',
  ' font-synthesis:weight small-caps; font-variant-numeric:tabular-nums; order:calc(-1.5)}',
  '#anywhere {overflow-wrap:anywhere} #break {word-break:break-all}',
  '#nowrap {overflow-wrap:anywhere; text-wrap:nowrap}',
  '#pre {white-space:pre} #lines {white-space:pre-line}',
  '#space,#wide {width:max-content} #wide {letter-spacing:3px}',
  '.type { tab-size:3; tab-size:2em; text-justify:inter-word; hyphens:auto; hyphenate-character:"-";',
  ' hyphenate-limit-chars:6 2; initial-letter:3 2; text-emphasis:open double-circle red;',
  ' text-emphasis-position:over left; text-underline-position:under right; text-emphasis-style:"*";',
  ' font-size-adjust:cap-height .5; font-size-adjust:from-font; font-size-adjust:none }',
  '.slant { font:calc(500 + 150) 1rem/1.5 sans-serif; font-style:oblique calc(5deg + 10deg);',
  ' font-variation-settings:"wght" calc(600 + 50); font-feature-settings:"kern" calc(1 + 1) }',
].join('\n');

test('typographic controls and column resets use exact longhand constructors',()=>{
  const code=compileStyles(sources.text_flow).rust;
  assert.match(code,/css::P::FontSynthesisWeight\(css::v::FontSynthesis::Auto/);
  assert.match(code,/css::P::FontSynthesisStyle\(css::v::FontSynthesisStyle::None/);
  assert.match(code,/css::P::FontSynthesisSmallCaps\(css::v::FontSynthesis::Auto/);
  assert.match(code,/css::P::FontSynthesisPosition\(css::v::FontSynthesis::None/);
  assert.match(code,/css::P::ColumnSpan\(css::v::ColumnSpan::All/);
  assert.match(code,/css::calc_integer\(/);
  assert.match(code,/css::v::FontSizeAdjust::CapHeight/);
  assert.match(code,/css::v::text::TextEmphasisShapeKeyword::DoubleCircle/);
  assert.match(code,/css::Weight::Weight\(css::calc_number/);
  assert.equal(compileStyles('@supports (column-span:all) { div {height:10px} }').rules,0);
  const dynamic=dynamicProgram('{fontVariationSettings:`"wght" ${x}`,fontFeatureSettings:`"ss02" ${x}`,fontStyle:`oblique ${angle}deg`}');
  assert.equal(dynamic.slots,3);
  assert.match(dynamic.rust,/css::dynamic::integer/);
  assert.match(compileInline('columns:auto 10em').rust,/css::reset\(css::Short::Columns.*\n.*css::P::ColumnWidth/);
  assert.doesNotMatch(compileInline('columns:auto 10em').rust,/css::P::ColumnCount/);
  for (const value of ['columns:2 3','columns:-1','columns:20%','column-count:0','column-width:-2px',
    'columns:3 / 20px','font-synthesis:weight weight','font-size-adjust:-1','tab-size:-1']) {
    assert.throws(()=>compileInline(value),WebDiagnostic,value);
  }
});

function imageProgram(folder) {
  const dir=join(folder,'art');
  mkdirSync(dir);
  writeFileSync(join(dir,'swatch.png'),Buffer.from(swatch,'base64'));
  writeFileSync(join(dir,'style.css'),[
    'html,body {margin:0; background:white} div{width:20px;height:20px}',
    ':root {--source:image-set("unavailable.avif" type("image/avif") 1x,',
    ' linear-gradient(blue,blue) 3x, linear-gradient(red,red),',
    ' url(./swatch.png) type("image/png") 192dpi, "duplicate.png" 2x)}',
    '@supports (background-image:url("./probe-only.png")) {#art {background:var(--source) center/cover no-repeat}}',
    '#mask {background:red; mask-image:image-set(linear-gradient(to right,black 50%,transparent 50%) 1x,',
    ' linear-gradient(to right,transparent 50%,black 50%) 2x)}',
    '#bad {background:red; mask:image-set("missing.png" type("image/invented") 1x)}',
  ].join('\n'));
  const entry=join(folder,'images.html');
  writeFileSync(entry,[
    '<link rel="stylesheet" href="./art/style.css">',
    '<div id="art"></div>',
    '<div style=\'background:-webkit-image-set("art/swatch.png" 1x,linear-gradient(lime,lime) 2dppx) center/cover no-repeat\'></div>',
    '<div id="mask"></div><div id="bad"></div>',
  ].join('\n'));
  return compileView(entry);
}

test('image-set filters candidates before reads and preserves sorted typed options',t=>{
  const folder=mkdtempSync(join(tmpdir(),'ink-density-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const {rust,metadata}=imageProgram(folder);
  assert.deepEqual(metadata.inputs.map(n=>n.file).sort(),['art/style.css','art/swatch.png','images.html']);
  assert.equal(rust.match(/css::image_set\(/g).length,3);
  assert.equal(rust.match(/data:image\/png;base64,/g).length,2);
  assert.ok(rust.indexOf('named_color("red")')<rust.indexOf('named_color("blue")'));
  assert.doesNotMatch(rust,/image-set\(|missing\.png|duplicate\.png|unavailable\.avif/);
  const dynamic=dynamicProgram('{backgroundImage:hot ? \'image-set("a.png", "b.png" 2x)\' : "none",opacity:ratio}',
    undefined,{resource:ref=>{
      assert.ok(['a.png','b.png'].includes(ref));
      return 'data:image/png;base64,'+swatch;
    }});
  assert.match(dynamic.rust,/css::image_set\(/);
  assert.match(compileInline('background:image-set(linear-gradient(red,blue) 96dpi)').rust,/1f32, None/);
  for (const value of ['"file.png" 1x','"file.png" -2x','image-set(url(x.png) 1x) 2x',
    'linear-gradient(red,blue) 2px','linear-gradient(red,blue) 1x 2x','url(https://example.com/a.png) 1x']) {
    assert.throws(()=>compileInline('background:image-set('+value+')'),WebDiagnostic,value);
  }
});

test('custom-property resources resolve at use sites and inactive branches perform no reads',t=>{
  const folder=mkdtempSync(join(tmpdir(),'ink-css-resource-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const dir=join(folder,'theme');
  mkdirSync(dir);
  const tokens=join(dir,'tokens.css');
  writeFileSync(join(dir,'local.png'),Buffer.from(swatch,'base64'));
  writeFileSync(join(folder,'here.png'),Buffer.from(swatch,'base64'));
  writeFileSync(tokens,[
    ':root {--img:url(./here.png); --fallback:var(--missing,url(./here.png));--unused:url(unused.png)}',
    '@supports (display:grid) {@supports (unsupported:test) {p {background:url(never-opened.png)}}}',
    '@supports not (display:grid) { :root {--other:image-set("missing.png" 1x)} }',
    '@supports (background-image:image-set("not-loaded.png" 2x)) {b {background:var(--absent,url(local.png))}}',
  ].join('\n'));
  const file=join(folder,'entry.css');
  writeFileSync(file,'@import "./theme/tokens.css";.one {background:var(--img,url(not-needed.png))}.two{background:var(--fallback)}');
  const result=compileView(file);
  assert.deepEqual(result.metadata.inputs.map(n=>n.file).sort(),['entry.css','here.png','theme/local.png','theme/tokens.css']);
  assert.equal(result.rust.match(/data:image\/png;base64,/g).length,3);
  assert.doesNotMatch(result.rust,/never-opened|not-loaded|missing\.png|--img|--fallback/);
  writeFileSync(tokens,'@supports (display:grid) { :root {--img:url(missing.png)} }');
  assert.throws(()=>compileView(file),/missing\.png/);
  writeFileSync(tokens,'\n.broken {\n  width: red;\n}');
  assert.throws(()=>compileView(file),e=>e instanceof WebDiagnostic && e.location.filename===tokens &&
    e.location.line===3 && e.location.column===3);
});

sources.scopes = [
  ':root { --direct:30px }',
  '@scope (.inner) { .item {width:80px} }',
  '@scope (#host) to (.stop) {',
  ' height:90px;',
  ' :scope {width:240px} & {height:120px}',
  ' .item {width:60px}',
  ' @media screen { > .item {height:var(--direct)} }',
  ' @scope (.inner) { .item {height:45px} }',
  ' width:160px; height:135px;',
  '}',
  'section { @scope (&.inner) { @media screen { margin-left:18px; } } }',
  '@scope { body {margin:0} }',
  '.item {width:20px; height:10px}',
  '.item.strong {width:35px}',
].join('\n');

test('scope roots and boundaries retain scoped cascade and selector specificity',()=>{
  const code=compileStyles(sources.scopes).rust;
  assert.equal(code.match(/css::Rule::Scope\(/g).length,5);
  assert.match(code,/css::scoped_selector\(vec!\[css::Part::Scope\]/);
  assert.match(code,/css::scoped_selector\(vec!\[css::Part::ParentSelector\]/);
  assert.match(code,/css::scoped_selector\(vec!\[css::Part::Combinator\(css::Combinator::Child\)/);
  for (const css of ['@scope (.frame) to (::after) {div{color:red}}',
    '@scope (p:before) {div{color:red}}','@scope (.frame);',
    '@scope (.a) {p{--unsupported:20px;width:var(--unsupported)}}']) {
    assert.throws(()=>compileStyles(css),WebDiagnostic,css);
  }
});

sources.markers = [
  '#cycle {list-style:outside symbols(cyclic "♠" "◆" "☆") none}',
  '#latin {list-style-type:UPPER-LATIN}',
  '#plain {list-style:inside "!"}',
].join('\n');

test('anonymous cyclic symbols use the type slot and include the standard marker suffix',()=>{
  const code=compileStyles(sources.markers).rust;
  assert.match(code,/css::cyclic_markers\(&\["♠ ", "◆ ", "☆ "\]\)/);
  assert.match(code,/css::CustomIdent\("upper-alpha"/);
  assert.match(code,/css::v::ListStylePosition::Outside/);
  assert.match(compileInline('list-style-type:symbols(CYCLIC "a" "b")').rust,/cyclic_markers/);
  assert.match(compileInline('list-style-type:lower-latin').rust,/lower-alpha/);
  assert.equal(compileStyles('@supports (list-style-type:symbols(numeric "0" "1")) {li{color:red}}').rules,0);
  for (const css of ['list-style:symbols(cyclic)','list-style-type:symbols(cyclic one two)',
    'list-style:symbols(cyclic "x", "y")','list-style:symbols("x")',
    'list-style:symbols(cyclic "a") disc','list-style-type:symbols(cyclic "a") none']) {
    assert.throws(()=>compileInline(css),WebDiagnostic,css);
  }
});

sources.surfaces = [
  'html,body {margin:0; padding:0; background:white}',
  '#title {font:26px/32px monospace; margin:0; width:120px;height:32px;overflow:hidden;',
  ' background:linear-gradient(to right,red 50%,blue 50%); -webkit-background-clip:text;',
  ' -webkit-text-fill-color:transparent; color:black}',
  '#holder {margin-left:32px; width:72px; height:32px; contain:layout paint}',
  '#pin {position:fixed;top:8px;left:4px;width:50%;height:16px;background:#0f745b}',
  '#scroll {width:36px;height:24px;overflow:auto; color:#156daa;scrollbar-color:currentColor #fffcdb}',
  '#zoom {zoom:125%;width:40px;height:16px}',
  '#edges {width:16px; height:10px; border:solid calc(1pc - 12px) black; outline:calc(1pt + 2pt) solid blue;',
  ' outline-offset:calc(3px - 5px); border-top-width:calc(1px - 3px)}',
  '.side {container:Card / inline-size;container-name:Card Side; container-type:size; forced-color-adjust:none}',
].join('\n');

test('contained layout and clipped text use direct properties without a raw fallback',()=>{
  const code=compileStyles(sources.surfaces).rust;
  assert.match(code,/css::P::WebkitTextFillColor/);
  assert.match(code,/css::v::BackgroundClip::Text/);
  assert.match(code,/css::v::Contain::LAYOUT \| css::v::Contain::PAINT/);
  assert.match(code,/css::v::ContainerName\(vec!\[css::CustomIdent\("Card"/);
  assert.match(code,/css::v::BorderSideWidth::from_px\(css::fraction/);
  assert.match(compileInline('container:inherit').rust,/css::Id::ContainerType, css::Wide::Inherit/);
  assert.equal(compileStyles('@supports (container-type:inline-size) {div{height:12px}}').rules,1);
  assert.equal(compileStyles('@supports (container-type:scroll-state) {div{height:12px}}').rules,0);
  for (const css of ['container:and / size','container-name:not','container-name:A or','container-type:size inline-size',
    'contain:strict paint','scrollbar-color:blue','zoom:-10%','outline-offset:calc(1px + 2)',
    'border-width:calc(10% + 2px)','border:calc(1em / 2) solid']) assert.throws(()=>compileInline(css),WebDiagnostic,css);
});

sources.masks = [
  'html,body {margin:0} main {display:flex;background:white}',
  'main > div {width:24px;height:24px;background:#2a59d2}',
  '#alpha {mask:linear-gradient(to right,black 50%,transparent 50%) alpha}',
  '#middle {mask:linear-gradient(black,black) center / 8px 24px no-repeat}',
  '.pair {mask-image:linear-gradient(to right,black 16px,transparent 16px),',
  ' linear-gradient(to right,transparent 8px,black 8px)}',
  '#add {mask-composite:add} #subtract {mask-composite:subtract}',
  '#intersect {mask-composite:intersect} #exclude {mask-composite:exclude}',
  '#content {box-sizing:border-box; padding:6px; -webkit-mask:linear-gradient(black,black) content-box}',
  '.mix {mask:linear-gradient(white,black) content-box padding-box left 1px top 3px / 12px 10px repeat-y',
  ' luminance subtract, radial-gradient(ellipse,transparent,black); mask-position-x:10px,center;',
  ' mask-position-y:50%; mask-position:25% 50%;mask-type:alpha}',
].join('\n');

test('mask shorthand keeps every layer aligned, including omitted defaults and both boxes',()=>{
  const code=compileStyles(sources.masks).rust;
  assert.match(code,/css::reset\(css::Short::Mask/);
  assert.match(code,/css::v::MaskMode::Luminance, css::v::MaskMode::MatchSource/);
  assert.match(code,/css::v::MaskComposite::Subtract, css::v::MaskComposite::Add/);
  assert.match(code,/css::v::BackgroundOrigin::ContentBox, css::v::BackgroundOrigin::BorderBox/);
  assert.match(code,/css::v::BackgroundClip::PaddingBox, css::v::BackgroundClip::BorderBox/);
  assert.match(code,/css::P::MaskPositionX/);
  assert.match(code,/css::P::MaskPositionY/);
  assert.doesNotMatch(code,/css::P::Background(?:Position|Image|Clip)|linear-gradient\(|radial-gradient\(/);
  assert.equal(compileStyles('@supports (mask-mode:luminance) {div{display:block}}').rules,0);
  assert.equal(compileStyles('@supports (mask-mode:alpha) {div{display:block}}').rules,1);
  for (const decl of ['mask:no-clip','mask-image:url(https://example.org/one.png)','mask-origin:fill-box',
    'mask-clip:stroke-box','mask-position-x:top','mask-repeat:round round repeat']) {
    assert.throws(()=>compileInline(decl),WebDiagnostic,decl);
  }
});

sources.clips = [
  'html,body {margin:0} main {display:flex;background:white}',
  'main > div {width:24px;height:24px;background:#4080ff}',
  '#round {clip-path:circle(40% at center)}',
  '#oval {clip-path:ellipse(9px 5px at 50% 50%)}',
  '#inset {clip-path:inset(2px 4px round 8px / 6px)}',
  '#poly {clip-path:polygon(nonzero, 0 0, 100% 0, 0 100%)}',
  '#xy {clip-path:xywh(4px 3px 12px 8px)}',
  '#rect {clip-path:rect(8px auto 15px 6px)}',
  '#padding {box-sizing:border-box;padding:4px;clip-path:content-box}',
  '#path {clip-path:path("M 2,2 h20 v8 H2z M12 15 L21 22 3 22 Z")}',
  '#blur {background:linear-gradient(to right,black 50%,white 50%);filter:blur(2px)}',
  '#blend {background:red} #blend span {display:block;width:12px;height:24px;background:cyan;mix-blend-mode:multiply}',
  '.paths {d:path("m3.4.5 2.5e1 3q2 3 4 5T6 7C1 2 3 4 5 6s3 4 1 2A10 20 30 0130 50 Z")}',
  '.extra {image-rendering:pixelated;mix-blend-mode:multiply;caret-color:currentColor;',
  ' backdrop-filter:blur(3px) saturate(calc(50% + 75%));clip-path:border-box circle(closest-side at 10% 30%)}',
].join('\n');

test('shape constructors preserve rounded corners, reference boxes and coordinates',()=>{
  const code=compileStyles(sources.clips).rust;
  assert.match(code,/ShapeRadius::Length\(css::Positive\(css::Distance::Percentage/);
  assert.match(code,/ShapeBox::ContentBox/);
  assert.match(code,/css::v::border::BorderRadius::new/);
  assert.match(code,/css::v::basic_shape::Polygon/);
  assert.match(code,/css::P::BackdropFilter/);
  assert.match(code,/svg::PathCommand::QuadCurve/);
  assert.match(code,/svg::PathCommand::SmoothCubic/);
  assert.match(code,/g::ArcSweep::Cw/);
  assert.doesNotMatch(code,/M 2,2|m3\.4\.5|path\("/);
  assert.match(code,/css::P::MixBlendMode\(css::v::Blend::Multiply/);
  assert.match(code,/css::P::ImageRendering\(css::v::ImageRendering::Pixelated/);
  assert.doesNotMatch(code,/circle\(|ellipse\(|inset\(|polygon\(|xywh\(|backdrop-filter|clip-path/);
  assert.equal(compileStyles('@supports (clip-path:circle(30%)) { div {height:12px} }').rules,1);
  assert.match(compileInline('clip-path:ellipse(closest-side 20% at top right)').rust,/ShapeRadius::ClosestSide/);
  assert.match(compileInline('clip-path:ellipse(10px farthest-corner)').rust,/ShapeRadius::FarthestCorner/);
  assert.equal(compileStyles('@supports (filter:blur(2px)) { div {height:12px} }').rules,1);
  for (const condition of ['backdrop-filter:blur(2px)','filter:grayscale(1)','filter:blur(2px) blur(2px)']) {
    assert.equal(compileStyles('@supports ('+condition+') { div {height:12px} }').rules,0);
  }
  for (const data of ['','L10 20','M3 4z,','M0 0,','M0,,0','M1 1 C4 5 6','M0 0 A5 5 0 21 20 10','M1e400 0']) {
    assert.throws(()=>compileInline('clip-path:path("'+data+'")'),WebDiagnostic,data);
  }
  for (const value of ['ellipse(closest-side)','ellipse(4%)','ellipse(2px -1px)','circle(20% at wrong)',
    'circle(10% 5%)','circle(-30%)','xywh(0 0 -1px 3px)',
    'inset(1px round)','polygon(0 0, 100%)','url(#external)']) {
    assert.throws(()=>compileInline('clip-path:'+value),WebDiagnostic,value);
  }
  const dynamic=dynamicProgram('{clipPath:`circle(${x}% at 50% 50%)`,backdropFilter:`brightness(${ratio})`}');
  assert.equal(dynamic.slots,2);
  assert.match(dynamic.rust,/css::dynamic::number/);
});

sources.colors = [
  'html, body, main { margin:0; padding:0; background:white }',
  'main {display:flex; color:red} main > div {width:10px; height:12px}',
  '#srgb {background:color(srgb 0 .4 100%)}',
  '#mix {background:color-mix(in srgb, currentColor 25%, blue)}',
  '#green {background:hwb(480deg 0% 0%)}',
  '#black {background:oklab(0% 0 0)}',
  '#scheme {background:light-dark(rgb(17 34 51), rgb(68 85 102))}',
  '#half {background:color-mix(in srgb, red 25%, 25% red)}',
  '#zero {background:color-mix(in srgb, red 0%, black 0%)}',
  '#none {background:color-mix(in srgb, rgb(none 0 0), red)}',
  '#math {background:hsl(calc(30deg + 30deg) 100% calc(100% / 2))}',
  '#p3 {background:color(display-p3 0% 0% 0%)}',
  '.unused {color:oklch(60% 50% .25turn / .8); outline-color:lab(60% 50% -10%);',
  ' border-color:lch(60 10% none); background:color-mix(in oklch longer hue, red calc(10% + 20%), blue);',
  ' box-shadow:0 1px color(xyz .1 .3 .5), 0 1px color(rec2020 .2 0 1) }',
  '.angles { background-image:linear-gradient(in oklab to right,red,blue),',
  ' radial-gradient(ellipse at 30% 40% in hsl shorter hue,red,blue),',
  ' conic-gradient(in srgb from calc(30deg + 1turn),red,blue) }',
].join('\n');

test('modern colors preserve interpolation, per-axis ranges and missing channels',()=>{
  const code = compileStyles(sources.colors).rust;
  assert.match(code,/css::Space::Oklch, \[Some\(0.6f32\), Some\(0.2f32\), Some\(90f32\)/);
  assert.match(code,/css::Space::Lab, \[Some\(60f32\), Some\(62.5f32\), Some\(-12.5f32\)/);
  assert.match(code,/css::Space::Lch, \[Some\(60f32\), Some\(15f32\), None/);
  assert.match(code,/css::color_mix\(css::Interpolation \{ space: css::Space::Oklch, hue: css::Hue::Longer/);
  assert.match(code,/css::Space::XyzD65/);
  assert.equal(code.match(/css::interpolate_gradient\(/g).length,3);
  assert.match(code,/css::v::Color::LightDark/);
  assert.doesNotMatch(code,/color-mix\(|color\(display-p3|oklch\(|light-dark\(/);
  for (const value of ['oklch(0.5 50%)','color(unknown 1 0 0)','color-mix(in srgb longer hue, red, blue)',
    'color-mix(in srgb, red 120%, blue)','lab(0 0 1px)','color(from red srgb r g b)']) {
    assert.throws(()=>compileInline('color:'+value),WebDiagnostic);
  }
});

sources.transforms = [
  'body { margin:0 }',
  '#turn { position:absolute; left:20px; top:20px; width:20px; height:10px; background:#d21f43;',
  '  transform-origin:0 0; translate:100% 10px; rotate:z calc(.125turn + 45deg);',
  '  scale:calc(100% + 50%) calc(2 * sin(90deg)); transform:translateX(4px) }',
  '#shadow { position:absolute; left:60px; top:20px; width:16px; height:16px; background:#106a57;',
  '  box-shadow:6px 8px 0 #181818, inset 0 0 0 2px #7711bb }',
  '#gradient { position:absolute; left:60px; top:60px; width:32px; height:16px;',
  '  opacity:calc(65% + 35%); background:linear-gradient(to right, #cc0000 0 50%, #0033ff 50% 100%) }',
  '.axes { transform-box:fill-box; scale:none; rotate:0 0 1 .5turn; translate: 50% 30% 1rem; perspective:400px;',
  '  perspective-origin:50% 35%; transform:perspective(40em) matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,3,4,0,1) }',
].join('\n');

test('individual transforms preserve their own axes and matrix order',()=>{
  const code=compileStyles(sources.transforms).rust;
  assert.match(code,/css::v::Translate::Translate\(css::Distance::Percentage/);
  assert.match(code,/css::v::Rotate::Rotate3D\(css::v::Number::new\(0f32\), css::v::Number::new\(0f32\), css::v::Number::new\(1f32\)/);
  assert.match(code,/css::v::Scale::Scale\(css::scale_factor\(css::fraction\(css::Math::Sum/);
  assert.match(code,/css::calc_angle\(css::Math::Sum/);
  assert.match(code,/css::Math::Sin/);
  assert.match(compileInline('scale:150% 2').rust,/css::scale_factor\(1.5f32\), css::scale_factor\(2f32\), css::scale_factor\(1f32\)/);
  assert.match(code,/css::TransformOp::Matrix3D\(.*m41: css::v::Number::new\(3f32\), m42: css::v::Number::new\(4f32\)/);
  assert.match(code,/css::TransformOp::Perspective\(/);
  assert.match(compileInline('rotate:90deg z;scale:150%').rust,/css::scale_factor\(1.5f32\), css::scale_factor\(1.5f32\)/);
  for (const bad of ['translate:50% 50% 20%','perspective:-1px','rotate:1 2 15deg','scale:1 2 3 4',
    'scale:calc(10% + 2px)','rotate:calc(30deg - 10%)','opacity:sin(1rem)']) {
    assert.throws(()=>compileInline(bad),WebDiagnostic,bad);
  }
});

test('named grid rectangles, positioned layers and font descriptors are concrete records', () => {
  const areas = compileStyles(sources.areas);
  assert.match(areas.rust,/\("page", 2, 3, 2, 3\)/);
  assert.match(areas.rust,/GridAutoFlow::COLUMN|GridAutoFlow::ROW/);
  assert.match(areas.rust,/css::RepeatCount::AutoFit/);
  const paint = compileStyles(sources.paint_probe).rust;
  assert.match(paint,/css::v::Image::Url\(css::data_uri\("data:image\/png;base64,/);
  assert.match(paint,/css::radial\(/);
  assert.match(paint,/css::conic\(/);
  assert.match(paint,/BackgroundSize::Cover/);
  const font = compileStyles(sources.font_face).rust;
  assert.match(font,/css::font::FontWeightRange/);
  assert.match(font,/css::UnicodeRange \{ start: 32, end: 126 \}/);
  assert.match(font,/FontFaceSourceFormatKeyword::Woff2/);
  assert.doesNotMatch(font,/@font-face|format\("woff2"\)|U\+0020/);
  for (const css of [
    '#board {grid-template-areas:"a a" "a b"}', '#board {grid-template-areas:"a a" "b"}',
    'a{grid-template-columns:repeat(auto-fit,1fr)}',
    '@font-face {font-family: "No file"; src: local("missing") }',
    '@font-face {font-family: "Remote"; src: url(https://example.org/a.woff2)}',
    'p {background-image: url(data:text/html;base64,Zm9v)}',
  ]) assert.throws(() => compileStyles(css),WebDiagnostic,css);
});


test('complete layout fixtures and linked UI lower to specified-value constructors', () => {
  for (const [name, css] of Object.entries(sources)) {
    const file = {filename: name + '.css'};
    const one = compileStyles(css, file);
    assert.deepEqual(compileStyles(css, file), one);
    assert.ok(one.rules > 0 && one.selectors > 0 && one.declarations > 0);
    assert.match(one.rust, /^css::Sheet\(vec!\[/);
    assert.doesNotMatch(one.rust, /from_str|parse_into|parse_style|ParserInput|Stylesheet::|@keyframes|@media|var\(--|linear-gradient\(/);
    assert.ok(!one.rust.includes(css.trim()));
    assert.equal(one.source_sha256.length, 64);
    assert.equal(one.identity.length, 64);
  }
  const code = compileStyles(sources.advanced).rust;
  for (const token of ['css::Part::Where','css::has(','css::Combinator::Child','css::track_repeat(',
    'css::v::TrackSize::Minmax','css::Math::Clamp','css::TransformOp::TranslateY','css::v::TimingFunction::CubicBezier',
    'css::linear(','css::Rule::Media','css::v::SVGPaint','css::v::BorderStyle::Solid']) {
    assert.ok(code.includes(token), token);
  }
  assert.ok(code.includes('panic!(\\"payload\\")'));
  const motion = compileStyles(sources.motion).rust;
  assert.match(motion,/Rule::Keyframes/);
  assert.match(motion,/TransitionProperty::NonCustom\(css::Id::Width/);
  assert.match(motion,/css::animation\("grow"\)/);
});

test('inline values share typed declarations, importance and shorthand resets', () => {
  const {rust} = compileInline('display: block; width: 50vw !important; margin: 1px 2px 3px; background: #1234;');
  assert.match(rust,/css::P::Display\(css::v::Display::Block\)/);
  assert.match(rust,/css::Unit::Vw, 50f32.*true/);
  assert.match(rust,/MarginLeft.*css::Unit::Px, 2f32/);
  assert.match(rust,/MarginBottom.*css::Unit::Px, 3f32/);
  assert.match(rust,/css::reset\(css::Short::Background/);
  assert.match(rust,/css::rgba\(17, 34, 51,/);
  assert.equal(compileInline('').rust, 'vec![]');
  assert.equal(compileStyles('').rust, 'css::Sheet(vec![])');
  assert.doesNotMatch(rust,/::Sheet|::Style\(/);
});

test('substitution uses selector guards without adding specificity', () => {
  const {rust} = compileStyles(sources.cascade);
  assert.match(rust,/Rule::Order/);
  assert.match(rust,/Rule::Layer/);
  assert.match(rust,/Part::Where/);
  assert.match(rust,/110f32/);
  assert.match(rust,/148f32/);
  assert.match(rust,/56f32/);
  assert.doesNotMatch(rust,/--span|--add|--space/);
  const nested = compileStyles('main { --x: 2em } main > div { width: var(--other, var(--x)) }');
  assert.match(nested.rust,/Unit::Em, 2f32/);
  const inline = compileInline('--x: 20px; width: var(--x);');
  assert.match(inline.rust,/Unit::Px, 20f32/);
  assert.match(compileInline('--x:initial;width:var(--x, 8px)').rust,/Unit::Px, 8f32/);
  assert.match(compileInline('--x:var(--x, 1px);width:var(--x, 7px)').rust,/Unit::Px, 7f32/);
  assert.match(compileInline('margin:10px var(--optional,)').rust,/MarginLeft.*Unit::Px, 10f32/);
  assert.match(compileInline('--x:var(--nope);width:var(--x, var(--other,6px))').rust,/Unit::Px, 6f32/);
  const variables = compileStyles(sources.variables);
  assert.doesNotMatch(variables.rust,/--span|--base|var\(--|--invalid|--derived/);
  assert.match(variables.rust,/css::Part::Where.*css::Element::Before/);
});

test('media, arithmetic and selector syntax become typed Rust', () => {
  const sheet = compileStyles('@media (320px <= width < 64em) and (orientation: portrait) and (min-resolution: 2dppx) {' +
    '#demo > :is(button,a):not([hidden]):nth-child(2n+1) {width:min(100%, calc(10px + 50vw))}}');
  assert.match(sheet.rust,/320f32 <= m.width && m.width < 1024f32/);
  assert.match(sheet.rust,/m.width <= m.height/);
  assert.match(sheet.rust,/m.scale >= 2f32/);
  assert.match(sheet.rust,/css::AnPlusB\(2, 1\)/);
  assert.match(sheet.rust,/css::Math::MinMax/);
  assert.match(sheet.rust,/css::Math::Sum/);
  assert.match(sheet.rust,/css::Part::Negation/);
  assert.equal(sheet.conditions,1);
  const responsive = compileStyles(sources.media_math);
  assert.match(responsive.rust,/css::media_length\(css::Math::Sum/);
  assert.match(responsive.rust,/m\.width \/ m\.height/);
  assert.match(responsive.rust,/m\.width \* 0.1f32/);
  const preferences = compileStyles(sources.preferences);
  assert.match(preferences.rust,/m\.media_type == css::MediaType::print\(\)/);
  assert.match(preferences.rust,/m\.any_pointer\.contains\(css::Pointer::COARSE\)/);
  assert.match(preferences.rust,/m\.contrast == css::Contrast::Less/);
  assert.doesNotMatch(preferences.rust,/prefers-contrast|reduced-motion|any-pointer/);
});

test('malformed, unsupported and unresolvable input fails at its source', () => {
  for (const input of [
    '@import "bad.css";','@media {}','@media (width: 2dppx) {p{color:red}}',
    '@media (width:height){}','@media (300px > width < 600px) {}','@media (width < 10px < 20px) {}',
    '@media (width > 400px) and (height > 20rem) or (resolution > 2x) {}',
    '@media (min-width:calc(10px + 20%)) {}','@media (aspect-ratio:0/0){}',
    '@media (prefers-reduced-motion:true) {}','@media (prefers-contrast:high) {}',
    '@media (pointer:boolean) {}','@media (any-hover:constructor) {}','@media (hover:fine) {}',
    '@media (min-pointer:coarse) {}','@media (forced-colors:light) {}',
    'a:bogus { width: 10px }','a:has(:has(.b)) {width:1px}',
    'a { width: 1e99px }','a {color:var(--missing)}',
    'a {--x:var(--y);--y:var(--x);color:var(--x)}',
    'a { width: calc(1px * 2px) }','a {width:1px !weird}',
    'a{background:url("https://example.test/file")}','a {x-unknown: 1px}',
  ]) {
    assert.throws(() => compileStyles(input, {filename:'invalid.css'}), e =>
      e instanceof WebDiagnostic && e.location.filename === 'invalid.css' &&
      Number.isInteger(e.location.start) && e.code.startsWith('css-'), input);
  }
  const css = '.good { width: 10px }\n.bad {\n  width: red;\n}';
  assert.throws(() => compileStyles(css,{filename:'declarations.css'}), e => {
    assert.equal(e.code,'css-native-value');
    assert.deepEqual(e.location,{filename:'declarations.css',start:css.indexOf('width: red'),line:3,column:3});
    return true;
  });
  assert.throws(() => compileInline('width:20px; unknown: invalid'),WebDiagnostic);
});


// A separate crate type-checks the exact expressions handed to exported
// applications. It does not call a CSS or HTML parser to set up the test.
test('compiled CSS resolves the cascade, grid, responsive sizes and in-flight motion in Blitz',
  {skip: process.env.INK_WEB_RUST_TEST !== '1', timeout: 720_000}, t => {
    const native = fileURLToPath(new URL('../native/',import.meta.url));
    const tmp = mkdtempSync(join(tmpdir(),'ink-css-'));
    t.after(() => rmSync(tmp,{recursive:true,force:true}));
    const deps = read('../native/Cargo.toml').split('[dependencies]')[1].split('\n[')[0]
      .split('\n').filter(line => /^blitz-(dom|traits) = /.test(line));
    assert.equal(deps.length,2);
    const toml = [
      '[package]','name = "ink-css-probe"','version = "0.1.0"','edition = "2024"',
      '[features]', 'window = ["ink-web-render/window"]', '[dependencies]',...deps,'ink-web-render = { path = ' + JSON.stringify(native) + ' }',
      '[patch.crates-io]','selectors = { path = ' + JSON.stringify(join(native,'vendor','selectors')) + ' }',
      '[patch."https://github.com/DioxusLabs/blitz"]','blitz-dom = { path = ' + JSON.stringify(join(native,'vendor','blitz-dom')) + ' }',
      'blitz-paint = { path = ' + JSON.stringify(join(native,'vendor','blitz-paint')) + ' }',
      '[profile.dev]', 'debug = 0','',
    ].join('\n');
    const lock = read('../native/Cargo.lock') + [
      '', '[[package]]', 'name = "ink-css-probe"', 'version = "0.1.0"', 'dependencies = [',
      ' "blitz-dom",', ' "blitz-traits",', ' "ink-web-render",', ']', '',
    ].join('\n');
    const code = Object.entries(sources).map(([name,source]) =>
      'pub fn ' + name + '() -> css::Sheet { ' + compileStyles(source).rust + ' }');
    code.push('const CURSORS: &[&str] = &'+JSON.stringify(cursors)+';');
    code.push('pub fn inline() -> css::Declarations { ' + compileInline('display:block; width:50vw;').rust + ' }');
    code.push('pub fn dynamic(cx:&ink_web_render::Cx,x:f64,ratio:f64,angle:f64,hot:bool,tone:&\'static str)' +
      ' -> css::Declarations { use ink_web_render::V; '+dynamicProgram(dynamicSource).rust+' }');
    code.push('mod dynamic_view; mod imported_view; mod image_view; mod cards; mod container_tsx; mod relative; mod panels; mod gradients;');
    code.push('mod geometry_refs;');
    mkdirSync(join(tmp,'src'));
    writeFileSync(join(tmp,'Cargo.toml'),toml);
    writeFileSync(join(tmp,'Cargo.lock'),lock);
    writeFileSync(join(tmp,'src/main.rs'),probe + '\n' + code.join('\n'));
    writeFileSync(join(tmp,'src/dynamic_view.rs'),liveProgram().rust);
    writeFileSync(join(tmp,'src/gradients.rs'),gradientProgram().rust);
    writeFileSync(join(tmp,'src/geometry_refs.rs'),geometryProgram().rust);
    writeFileSync(join(tmp,'src/imported_view.rs'),importedProgram(tmp).rust);
    writeFileSync(join(tmp,'src/image_view.rs'),imageProgram(tmp).rust);
    writeFileSync(join(tmp,'src/cards.rs'),containerHtml().rust);
    writeFileSync(join(tmp,'src/container_tsx.rs'),containerTsx().rust);
    writeFileSync(join(tmp,'src/relative.rs'),relativeHtml().rust);
    writeFileSync(join(tmp,'src/panels.rs'),relativeTsx().rust);
    const out = execFileSync('cargo',['run','--quiet','--locked','--jobs','1'],{
      cwd:tmp, timeout:700_000, encoding:'utf8', maxBuffer:8_000_000,
      env:{...process.env,CARGO_TARGET_DIR:resolve(process.env.CARGO_TARGET_DIR ?? join(native,'target'))},
    });
    assert.equal(out.trim(),'CSS probe passed');
  });


const probe = String.raw`
use blitz_dom::{Attribute,BaseDocument as Doc,DocumentConfig,NodeId,QualName,UserAgentStylesheet,ns};
use blitz_traits::{shell::{ColorScheme,Viewport}, time::Timestamp};
use ink_web_render::styles as css;
use std::time::Duration;

fn add(d: &mut Doc, parent: NodeId, tag: &str, attrs: &[(&str,&str)]) -> NodeId {
    let attrs = attrs.iter().map(|(k,v)|Attribute {
        name:QualName::new(None,ns!(),(*k).into()), value:v.to_string()
    }).collect();
    let node = d.mutate().create_element(QualName::new(None,ns!(html),tag.into()),attrs);
    d.mutate().append_children(parent,&[node]);
    node
}

fn base() -> (Doc,NodeId,NodeId) {
    let mut doc=Doc::new(DocumentConfig {
        ua_stylesheets:vec![UserAgentStylesheet::default_sheet()],
        viewport:Some(Viewport::new(640,200,1.,ColorScheme::Light)),
        ..Default::default()
    });
    let root = doc.root_node().id;
    let html=add(&mut doc,root,"html",&[]);
    let owner=add(&mut doc,html,"head",&[]);
    let body=add(&mut doc,html,"body",&[]);
    (doc,owner,body)
}

fn size(d:&Doc,id:NodeId)->(f32,f32) {
    let s=d.get_node(id).unwrap().final_layout().size;
    (s.width,s.height)
}

fn main() -> ink_web_render::Result<()> {
    for scale in [1.,2.] {
        use ink_web_render::{Action, Screen, View};
        let mut view=View::new(geometry_refs::program(),Screen {width:300,height:110,scale,dark:false})?;
        let bounds=|view:&View| {
            let b=&view.inspect("#moving").unwrap()[0];
            (b.x,b.y,b.width,b.height)
        };
        assert_eq!(bounds(&view),(120.,40.,90.75,41.));
        // Transformed line fragments must be enclosed individually. The
        // two text lines have different lengths in any ordinary UI font.
        let whole=&view.inspect("#words")?[0];
        let a=&view.inspect("#upper")?[0];
        let b=&view.inspect("#lower")?[0];
        assert!(a.width>b.width);
        let actual=[whole.x,whole.y,whole.x+whole.width,whole.y+whole.height];
        let union=[a.x.min(b.x),a.y.min(b.y),(a.x+a.width).max(b.x+b.width),(a.y+a.height).max(b.y+b.height)];
        for (edge,expected) in actual.into_iter().zip(union) {
            assert!((edge-expected).abs()<0.001,"inline union {actual:?} vs {union:?}");
        }
        // The layout position no longer hits the transformed target.
        view.dispatch(&Action::ClickAt {x:25.,y:20.})?;
        assert_eq!(view.inspect("output")?[0].text,"untouched");
        view.dispatch(&Action::ClickAt {x:180.,y:50.})?;
        // The client rectangle is fractional, while offsetWidth and
        // offsetHeight stay at the rounded, untransformed 61 by 21.
        assert_eq!(view.inspect("output")?[0].text,"120/40/120/40/210.75/81/90.75/41/61/21");
        assert_eq!(bounds(&view),(100.,35.,121.,30.75));
        view.dispatch(&Action::ClickAt {x:180.,y:50.})?;
        assert_eq!(view.inspect("output")?[0].text,"100/35/100/35/221/65.75/121/30.75/61/21");
        assert_eq!(bounds(&view),(120.,40.,90.75,41.));
        view.dispatch(&Action::ClickAt {x:24.,y:84.})?;
        assert_eq!(view.inspect("output")?[0].text,"plain");
    }
    {
        use ink_web_render::{Action, Screen, View};
        let screen=Screen {width:120,height:100,scale:1.,dark:false};
        let mut view=View::new(gradients::program(),screen)?;
        let toggle=Action::Click {selector:"#switch".into()};
        for (width,scale) in [(120,1.),(160,2.),(160,1.),(120,2.)] {
            view.resize(Screen {width,scale,..screen})?;
            let stride=(width as f32 * scale) as usize;
            for hot in [false,true] {
                let frame=view.paint(false)?;
                let expect=|x:usize,y:usize,rgb:[u8;3]| {
                    let offset=(stride*y*scale as usize+x)*4;
                    let pixel=&frame.rgba[offset..offset+4];
                    assert!(pixel[3]==255 && rgb.iter().zip(pixel).all(|(a,b)|a.abs_diff(*b)<=1),
                        "{width} at {scale}x hot={hot} pixel {x},{y} expected {rgb:?}, got {pixel:?}");
                };
                for x in [stride/4,stride/2,3*stride/4] {
                    let blue=(255.*(x as f64+0.5)/stride as f64).round() as u8;
                    expect(x,8,if hot {[0;3]} else {[255-blue,255,blue]});
                    // CSS Images 3 §3.3: distribute stops of a zero-length
                    // repetition evenly and average premultiplied sRGBA.
                    expect(x,24,[64,0,64]); // Transparent middle over black
                    expect(x,40,[128,0,128]);
                    expect(x,56,[64,128,64]);
                }
                view.dispatch(&toggle)?;
            }
        }
    }
    {
        let (mut d,owner,body)=base();
        for i in 0..CURSORS.len() {
            add(&mut d,body,"div",&[("class",&format!("cursor{i}"))]);
        }
        css::attach(&mut d,owner,&cursors())?;
        d.resolve_at_time_origin();
        for (i,&name) in CURSORS.iter().enumerate() {
            d.set_hover_to((i*16+6) as f32,6.);
            let expected=match name {"none"=>None, "auto"=>Some("default"), _=>Some(name)};
            assert_eq!(d.get_cursor().map(|icon|icon.name()), expected, "cursor {name}");
        }
    }
    {
        use ink_web_render::{Screen,View};
        let screen=Screen {width:219,height:160,scale:1.,dark:false};
        let mut view=View::new(cards::program(),screen)?;
        let bounds=|view:&View,id|->(f64,f64) {
            let r=&view.inspect(id).unwrap()[0];
            (r.width,r.height)
        };
        for (width,scale,wide) in [(219,1.,false),(220,1.,true),(260,2.,true),(219,2.,false),(220,2.,true)] {
            view.resize(Screen {width,scale,..screen})?;
            let frame=view.paint(true)?;
            assert_eq!(bounds(&view,"#host"),(width as f64,140.),"ordinary subjects cannot query themselves");
            assert_eq!(bounds(&view,"#inner"),(if wide {164.} else {90.},54.),"content width at {width}");
            assert_eq!(bounds(&view,"#item"),(if wide {74.} else {20.},24.),"nested queries at {width}");
            assert_eq!(bounds(&view,"#strong"),(33.,8.),"strong specificity, authored attribute");
            assert_eq!(bounds(&view,"#other"),(15.,4.),"outside query container");
            assert_eq!(bounds(&view,"#chip"),(if wide {56.} else {24.},16.),"conditional custom property chain");
            assert_eq!(bounds(&view,"#metric"),if width==220 {(64.,9.)} else {(18.,8.)},
                "query operand takes width from the card's parent at {width}");
            assert_eq!(bounds(&view,"#needle"),(if wide {9.} else {14.},4.),
                "query operand takes width from the card and height from the outer box");
            for (x,y,color) in [(20.,16.,if wide {[0,136,255]} else {[255,0,0]}),
                (60.,16.,if wide {[255;3]} else {[255,0,0]}),
                (20.,63.,if width==260 {[0,255,0]} else {[255,0,0]}),
                (126.,108.,if wide {[23,170,68]} else {[250,209,18]}),
                (136.,108.,match width {260=>[78,23,157],220=>[20,125,224],_=>[186,22,32]}),
                (20.,32.,if wide {[16,176,112]} else {[170,0,0]})] {
                let i=4*((y*scale) as usize *frame.width as usize+(x*scale) as usize);
                assert_eq!(&frame.rgba[i..i+3],&color,"generated pseudo and nested fill at {width}, {y}");
            }
        }
        for (wait,expected) in [(0,24.),(250,49.),(250,74.),(500,124.)] {
            view.advance(wait)?;
            assert_eq!(bounds(&view,"#moving").0,expected,"query transition at {expected}");
        }
        let mut initial=View::new(cards::program(),Screen {width:220,..screen})?;
        assert_eq!(bounds(&initial,"#moving").0,124.,"first layout has no previous style");
        let frame=initial.paint(true)?;
        let i=4*(16*frame.width as usize+60);
        assert_eq!(&frame.rgba[i..i+3],&[255;3],"unmatched generated content removed on first layout");
    }
    {
        use ink_web_render::{Action,Screen,View};
        let screen=Screen {width:400,height:320,scale:1.,dark:false};
        let mut view=View::new(relative::program(),screen)?;
        for (width,scale) in [(400,1.),(500,2.),(300,2.),(400,1.)] {
            view.resize(Screen {width,scale,..screen})?;
            let frame=view.paint(true)?;
            let half=(width as f64*0.8-20.)/2.;
            for (name,w,h) in [("#item",half,70.),("#nested",half/2.,35.),("#math",half-4.,14.),
                               ("#free",width as f64/10.,32.),("#vert",64.,40.),("#deep",20.,30.)] {
                let e=&view.inspect(name)?[0];
                assert_eq!((e.width,e.height),(w,h),"container units {name} at {width}");
            }
            for (x,rgb) in [(half+8.,[255,0,0]),(half+12.,[255;3])] {
                let pos=4*((16.*scale) as usize*frame.width as usize+(x as f32*scale) as usize);
                assert_eq!(&frame.rgba[pos..pos+3],&rgb,"painted relative width at {width}");
            }
        }
        let mut view=View::new(panels::program(),Screen {width:520,height:360,..screen})?;
        for n in [1,2,3,4,1,2] {
            let (w,h)=if n==4 {(520,360)} else {(100*n,100)};
            for (name,x,y) in [("#fixed",w/2,h/10),("#dynamic",n*w/10,12),("#leaf",25*n,h/5)] {
                let e=&view.inspect(name)?[0];
                assert_eq!((e.width,e.height),(x as f64,y as f64),"reactive {name} at step {n}");
            }
            view.dispatch(&Action::Click{selector:"#go".to_owned()})?;
        }
    }
    {
        use ink_web_render::{Action,Screen,View};
        let mut view=View::new(container_tsx::program(),Screen {width:220,height:140,scale:1.,dark:false})?;
        for step in [0,1,2,3,0] {
            let frame=view.paint(true)?;
            let vertical=&view.inspect("#vchild")?[0];
            assert_eq!((vertical.width,vertical.height),(23.,48.),"vertical axes");
            let logical=&view.inspect("#vlogical")?[0];
            assert_eq!((logical.width,logical.height),(17.,20.),"vertical query operands fall back to logical viewport axes");
            let i=4*((vertical.y as usize+6)*frame.width as usize+vertical.x as usize+5);
            assert_eq!(&frame.rgba[i..i+3],&[0,255,0]);
            let child=view.inspect("#child")?;
            if step==2 {
                assert!(child.is_empty());
            } else {
                assert_eq!(child[0].width,if step==0 {22.} else {55.});
                assert_eq!(view.inspect("#enter")?[0].width,if step==3 {50.} else {10.},"transition on remount {step}");
            }
            let i=4*(5*frame.width as usize+10);
            assert_eq!(&frame.rgba[i..i+3], &[[255,0,0],[0,0,255],[255;3],[0,0,255]][step]);
            view.dispatch(&Action::Click{selector:"#flip".to_owned()})?;
        }
    }
    {
        use ink_web_render::{Screen,View};
        let screen=Screen {width:20,height:80,scale:1.,dark:false};
        let mut view=View::new(image_view::program(),screen)?;
        let raster=[25u8,90,176];
        for (scale,art,inline) in [(1.,[255,0,0],raster),(1.5,raster,[0,255,0]),
             (2.,raster,[0,255,0]),(4.,[0,0,255],[0,255,0]),(1.,[255,0,0],raster)] {
            view.resize(Screen {scale,..screen})?;
            let output=view.paint(true)?;
            let white=[255u8;3];
            let red=[255u8,0,0];
            let (left,right)=if scale>1. {(white,red)} else {(red,white)};
            for (x,y,rgb) in [(10.,10.,art),(10.,30.,inline),(5.,50.,left),(15.,50.,right),(10.,70.,white)] {
                let offset=4*((y*scale) as usize*output.width as usize+(x*scale) as usize);
                assert_eq!(&output.rgba[offset..offset+3],&rgb,"image-set at {scale}, ({x},{y})");
            }
        }
    }
    {
        use ink_web_render::{Screen,View};
        for (width,w,h) in [(145,17.,27.),(160,93.,27.),(176,61.,27.),(200,61.,19.),(239,61.,19.),(240,93.,19.)] {
            let view=View::new(imported_view::program(),Screen {width,height:80,scale:1.,dark:false})?;
            let layout=&view.inspect("#imported")?[0];
            assert_eq!((layout.width,layout.height),(w,h),"conditional import at {width}");
        }
    }
    {
        let (mut d,owner,body)=base();
        let host=add(&mut d,body,"section",&[("id","host")]);
        let direct=add(&mut d,host,"div",&[("class","item")]);
        let strong=add(&mut d,host,"div",&[("class","item strong")]);
        let inner=add(&mut d,host,"section",&[("class","inner")]);
        let nested=add(&mut d,inner,"div",&[("class","item")]);
        let stop=add(&mut d,host,"section",&[("class","item stop")]);
        let excluded=add(&mut d,stop,"div",&[("class","item")]);
        let outside=add(&mut d,body,"div",&[("class","item")]);
        css::attach(&mut d,owner,&scopes())?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,host),(240.,135.),"direct runs have zero specificity, :scope wins");
        assert_eq!(d.resolved_style_value(inner,"margin-left"),"18px");
        assert_eq!(d.resolved_style_value(body,"margin-left"),"0px");
        assert_eq!(size(&d,direct),(60.,30.),"relative child");
        assert_eq!(size(&d,strong),(35.,30.),"specificity beats proximity");
        assert_eq!(size(&d,nested),(80.,45.),"nearest scope and nested root");
        assert_eq!(size(&d,stop),(20.,10.),"lower boundary itself");
        assert_eq!(size(&d,excluded),(20.,10.),"excluded subtree");
        assert_eq!(size(&d,outside),(20.,10.),"outside scope");
        d.mutate().set_attribute(stop,QualName::new(None,ns!(),"class".into()),"item");
        d.resolve_at_frame_time();
        assert_eq!(size(&d,stop),(60.,30.),"removed boundary");
        assert_eq!(size(&d,excluded),(60.,10.),"reopened subtree");
    }
    {
        use blitz_dom::node::Marker;
        let (mut d,owner,body)=base();
        let mut expected=Vec::new();
        for (id,labels) in [("cycle",["♠ ","◆ ","☆ ","♠ "]),("latin",["A. ","B. ","C. ","D. "]),
                           ("plain",["!","!","!","!"])] {
            let parent=add(&mut d,body,"ol",&[("id",id)]);
            for label in labels {
                let item=add(&mut d,parent,"li",&[]);
                expected.push((item,Marker::String(label.to_owned())));
            }
        }
        css::attach(&mut d,owner,&markers())?;
        d.resolve_at_time_origin();
        for (item,marker) in expected {
            let data=d.get_node(item).unwrap().element_data().unwrap().list_item_data.as_ref().unwrap();
            assert_eq!(data.marker,marker);
        }
    }
    {
        let (mut d,owner,body)=base();
        let list=add(&mut d,body,"section",&[("data-tag","OK"),("lang","en-US"),("data-list","two one")]);
        let cells=["cell eligible","cell","cell eligible","cell eligible"].map(|class|
            add(&mut d,list,"div",&[("class",class)]));
        let sheet=selector_lists();
        css::attach(&mut d,owner,&sheet)?;
        d.resolve_at_time_origin();
        assert_eq!(cells.map(|n|size(&d,n)),[(22.,14.),(22.,14.),(34.,14.),(22.,28.)]);
        assert_eq!(d.resolved_style_value(cells[0],"margin-left"),"9px");
        assert_eq!(d.resolved_style_value(list,"padding-top"),"3px");
        assert_eq!(d.resolved_style_value(list,"margin-right"),"11px");
        d.mutate().set_attribute(cells[1],QualName::new(None,ns!(),"class".into()),"cell eligible");
        css::invalidate_relatives(&mut d,&sheet);
        d.resolve_at_frame_time();
        assert_eq!(cells.map(|n|size(&d,n)),[(22.,14.),(34.,14.),(22.,14.),(22.,28.)]);
        d.mutate().set_attribute(cells[3],QualName::new(None,ns!(),"class".into()),"cell");
        css::invalidate_relatives(&mut d,&sheet);
        d.resolve_at_frame_time();
        assert_eq!(cells.map(|n|size(&d,n)),[(22.,14.),(34.,14.),(22.,28.),(22.,14.)]);
    }
    {
        let (mut d,owner,body)=base();
        let columns=add(&mut d,body,"section",&[("id","columns")]);
        let items=(0..6).map(|_|add(&mut d,columns,"div",&[])).collect::<Vec<_>>();
        let rows=[("anywhere","WWWW"),("break","WWWW"),("nowrap","WWWW"),
                  ("pre","a\nb"),("lines","a\nb"),("space","WWWW"),("wide","WWWW")].map(|(name,text)| {
            let node=add(&mut d,body,"div",&[("id",name),("class","measure")]);
            let text=d.mutate().create_text_node(text);
            d.mutate().append_children(node,&[text]);
            node
        });
        css::attach(&mut d,owner,&text_flow())?;
        d.resolve_at_time_origin();
        let item=|d:&Doc,id:NodeId| {
            let offset=d.get_node(id).unwrap().final_layout().location;
            (offset.x,offset.y,size(d,id))
        };
        assert_eq!(size(&d,columns),(212.,60.));
        for (i,id) in items.iter().enumerate() {
            assert_eq!(item(&d,*id),((i/3) as f32*112.,(i%3) as f32*20.,(100.,20.)));
        }
        assert_eq!(rows.map(|node|size(&d,node).1),[80.,80.,20.,40.,40.,20.,20.]);
        assert_eq!(size(&d,rows[6]).0-size(&d,rows[5]).0,12.);
        assert_eq!(d.resolved_style_value(columns,"column-count"),"2");
        assert_eq!(d.resolved_style_value(rows[0],"order"),"-1");
        assert_eq!(d.resolved_style_value(rows[0],"font-synthesis-style"),"none");
        assert_eq!(d.resolved_style_value(rows[0],"font-synthesis-weight"),"auto");
        assert_eq!(d.resolved_style_value(rows[0],"font-optical-sizing"),"none");
        d.mutate().set_attribute(columns,QualName::new(None,ns!(),"class".into()),"wide");
        d.resolve_at_frame_time();
        assert_eq!(size(&d,columns),(320.,40.));
        for (i,id) in items.iter().enumerate() {
            assert_eq!(item(&d,*id),((i/2) as f32*110.,(i%2) as f32*20.,(100.,20.)));
        }
        // The pinned host falls back to one column for a full-width spanner.
        let span=add(&mut d,columns,"div",&[("class","span")]);
        d.resolve_at_frame_time();
        assert_eq!(size(&d,span),(320.,10.));
    }
    {
        let (mut d,owner,body)=base();
        let node=add(&mut d,body,"div",&[("id","enhanced")]);
        let child=add(&mut d,node,"div",&[("class","child")]);
        let next=add(&mut d,body,"div",&[("id","next")]);
        let sheet=features();
        css::attach(&mut d,owner,&sheet)?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,node),(152.,36.));
        assert_eq!(size(&d,next),(24.,16.));
        d.mutate().set_attribute(child,QualName::new(None,ns!(),"class".into()),"other");
        css::invalidate_relatives(&mut d,&sheet);
        d.resolve_at_frame_time();
        assert_eq!(size(&d,node),(152.,20.));
        assert_eq!(size(&d,next),(24.,0.));
        d.mutate().set_attribute(child,QualName::new(None,ns!(),"class".into()),"child");
        css::invalidate_relatives(&mut d,&sheet);
        d.resolve_at_frame_time();
        assert_eq!(size(&d,node),(152.,36.));
        assert_eq!(size(&d,next),(24.,16.));
    }
    {
        use ink_web_render::{Program, Screen, StyleBook, V, View};
        let program=Program {
            title:"Gradient text",
            start:|cx| {
                let title=cx.component(V::Lit("div"),cx.object(&[("id",V::Lit("title")),("children",V::Lit("MMMMMMMMMMMM"))]));
                let pin=cx.component(V::Lit("div"),cx.object(&[("id",V::Lit("pin"))]));
                let holder=cx.component(V::Lit("div"),cx.object(&[("id",V::Lit("holder")),("children",pin)]));
                Ok(cx.component(V::Lit("main"),cx.object(&[("children",cx.array(vec![title,holder]))])))
            },
            styles:||Ok(StyleBook {sheet:surfaces(),inline:vec![]}),
        };
        let mut view=View::new(program,Screen {width:120,height:64,scale:1.,dark:false})?;
        let pin=&view.inspect("#pin")?[0];
        assert_eq!((pin.x,pin.y,pin.width,pin.height),(36.,40.,36.,16.));
        let output=view.paint(false)?;
        let mut counts=[0;4];
        for (i,px) in output.rgba.chunks_exact(4).take(120*32).enumerate() {
            match px {
                [255,255,255,255] => counts[0]+=1,
                [255,0..=32,0..=32,255] if i%120<60 => counts[1]+=1,
                [0..=32,0..=32,255,255] if i%120>=60 => counts[2]+=1,
                [0..=32,0..=32,0..=32,255] => counts[3]+=1,
                _=>(),
            }
        }
        // White outside glyphs, strong red and blue on opposite sides,
        // and no unmasked black text over the gradient.
        assert!(counts[0]>1000 && counts[1]>10 && counts[2]>10 && counts[3]==0,"text pixels {counts:?}");
        let center=(120*48+48)*4;
        assert_eq!(&output.rgba[center..center+4],&[15,116,91,255]);
        let (mut d,owner,body)=base();
        let scroll=add(&mut d,body,"div",&[("id","scroll")]);
        let zoom=add(&mut d,body,"div",&[("id","zoom")]);
        let edges=add(&mut d,body,"div",&[("id","edges")]);
        css::attach(&mut d,owner,&surfaces())?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,zoom),(50.,20.));
        assert_eq!(size(&d,edges),(24.,14.));
        assert_eq!(d.resolved_style_value(edges,"outline-offset"),"-2px");
        let blitz_dom::node::ScrollbarColor::Colors{thumb,track}=d.get_node(scroll).unwrap().scrollbar_color()
            else { panic!("expected explicit scrollbar colors") };
        for (color,rgb) in [(thumb,[21u8,109,170]),(track,[255,252,219])] {
            let c=color.into_srgb_legacy().components;
            assert_eq!([c.0,c.1,c.2].map(|n|(n*255.).round() as u8),rgb);
        }
    }
    {
        use ink_web_render::{Program, Screen, StyleBook, V, View};
        let program=Program {
            title:"Mask layers",
            start:|cx| {
                let nodes=["alpha","middle","add","subtract","intersect","exclude","content"].map(|id|
                    cx.component(V::Lit("div"),cx.object(&[("id",V::Lit(id)),("class",V::Lit("pair"))])));
                Ok(cx.component(V::Lit("main"),cx.object(&[("children",cx.array(nodes.to_vec()))])))
            },
            styles:||Ok(StyleBook {sheet:masks(),inline:vec![]}),
        };
        let mut view=View::new(program,Screen {width:168,height:24,scale:1.,dark:false})?;
        let output=view.paint(false)?;
        // Two masks overlap only in the middle third. Check all four
        // composition operators, against a solid white canvas.
        for (i,flags) in [0b100,0b010,0b111,0b100,0b010,0b101,0b010].into_iter().enumerate() {
            for (bit,x) in [(4,4),(2,12),(1,20)] {
                let index=(168*12+24*i+x)*4;
                let color=if flags & bit!=0 {[42u8,89,210,255]} else {[255;4]};
                let pixel=&output.rgba[index..index+4];
                assert!(color.iter().zip(pixel).all(|(a,b)|a.abs_diff(*b)<=1),
                    "mask {i} at x={x} expected {color:?}, got {pixel:?}");
            }
        }
    }
    {
        use ink_web_render::{Program, Screen, StyleBook, V, View};
        let program=Program {
            title:"Shape geometry",
            start:|cx| {
                let mut nodes=["round","oval","inset","poly","xy","rect","padding","path","blur"].map(|id|
                    cx.component(V::Lit("div"),cx.object(&[("id",V::Lit(id))]))).to_vec();
                let layer=cx.component(V::Lit("span"),cx.object(&[]));
                nodes.push(cx.component(V::Lit("div"),cx.object(&[("id",V::Lit("blend")),("children",layer)])));
                Ok(cx.component(V::Lit("main"),cx.object(&[("children",cx.array(nodes))])))
            },
            styles:||Ok(StyleBook {sheet:clips(),inline:vec![]}),
        };
        let mut view=View::new(program,Screen {width:240,height:24,scale:1.,dark:false})?;
        let output=view.paint(false)?;
        // For each shape take a sample strictly inside and strictly outside.
        for (i,(inside,outside)) in [((12,12),(2,2)),((5,12),(12,5)),((6,12),(4,2)),
            ((4,4),(20,20)),((10,8),(18,5)),((20,12),(20,18)),((8,9),(2,15)),
            ((12,20),(12,12))].into_iter().enumerate() {
            for ((x,y),expected) in [(inside,[64,128,255,255]),(outside,[255;4])] {
                let index=(240*y+24*i+x)*4;
                assert_eq!(&output.rgba[index..index+4],&expected,"shape {i} at ({x},{y})");
            }
        }
        let sample=|x:usize| &output.rgba[(240*12+x)*4..(240*12+x)*4+4];
        assert_eq!(&output.rgba[(240*6+174)*4..(240*6+174)*4+4],&[64,128,255,255]);
        assert_eq!(sample(222),&[0,0,0,255]);
        assert_eq!(sample(234),&[255,0,0,255]);
        let edge=[198,203,204,209].map(|x|sample(x)[0]);
        assert!(edge[0]<10 && edge[1]>25 && edge[1]<edge[2] && edge[2]<230 && edge[3]>245,"blur {edge:?}");
    }
    {
        use ink_web_render::{Program, Screen, StyleBook, V, View};
        let program=Program {
            title:"Colors",
            start:|cx| {
                let nodes=["srgb","mix","green","black","scheme","half","zero","none","math","p3"].map(|id|
                    cx.component(V::Lit("div"),cx.object(&[("id",V::Lit(id))])));
                Ok(cx.component(V::Lit("main"),cx.object(&[("children",cx.array(nodes.to_vec()))])))
            },
            styles:||Ok(StyleBook {sheet:colors(),inline:vec![]}),
        };
        for dark in [false,true] {
            let mut view=View::new(program,Screen {width:100,height:12,scale:1.,dark})?;
            let output=view.paint(false)?;
            for (i,color) in [[0u8,102,255],[64,0,191],[0,255,0],[0,0,0],
                if dark {[68,85,102]} else {[17,34,51]},[255,128,128],[255;3],[255,0,0],[255,255,0],[0,0,0]]
                .into_iter().enumerate() {
                let at = (605+i*10)*4;
                let pixel=&output.rgba[at..at+4];
                assert!(pixel[3]==255 && color.iter().zip(pixel).all(|(a,b)|a.abs_diff(*b)<=1),
                    "color {i} dark={dark} expected {color:?}, got {pixel:?}");
            }
        }
    }
    {
        use ink_web_render::{Program, Screen, StyleBook, V, View};
        let program=Program {
            title:"Transform order",
            start:|cx| {
                let nodes=["turn","shadow","gradient"].map(|id|
                    cx.component(V::Lit("div"),cx.object(&[("id",V::Lit(id))])));
                Ok(cx.component(V::Lit("main"),cx.object(&[("children",cx.array(nodes.to_vec()))])))
            },
            styles:||Ok(StyleBook {sheet:transforms(),inline:vec![]}),
        };
        let mut view=View::new(program,Screen {width:100,height:100,scale:1.,dark:false})?;
        let output=view.paint(false)?;
        let pixel=|x:usize,y:usize| {
            let i=(y*100+x)*4;
            &output.rgba[i..i+4]
        };
        // (20,20) + translate(20,10) + rotate(90deg) * scale(1.5,2) * translate(4,0)
        // maps the original 20x10 box to x=20..40, y=36..66.
        for (x,y) in [(23,38),(36,63)] { assert_eq!(pixel(x,y),&[210,31,67,255]); }
        for (x,y) in [(23,32),(36,68),(18,42),(42,42)] { assert_eq!(pixel(x,y),&[255;4]); }
        assert_eq!(pixel(68,26),&[16,106,87,255]);
        assert_eq!(pixel(72,40),&[24,24,24,255]);
        assert_eq!(pixel(61,26),&[119,17,187,255]);
        assert_eq!(pixel(66,65),&[204,0,0,255]);
        assert_eq!(pixel(86,65),&[0,51,255,255]);
    }
    {
        use ink_web_render::{Action,Screen,View};
        let mut view=View::new(dynamic_view::program(),Screen {width:160,height:120,scale:1.,dark:false})?;
        let bounds = |view:&View| {
            let el=&view.inspect("#bar").unwrap()[0];
            (el.width,el.height)
        };
        let pixel=|x:usize| (160*10+x)*4;
        assert_eq!(bounds(&view),(41.,20.));
        assert_eq!(view.inspect("#state")?[0].width,24.);
        let before=view.paint(true)?;
        assert!((126..=129).contains(&before.rgba[pixel(5)+3]));
        let patch=|x:usize| (160*55+x)*4;
        assert_eq!(&before.rgba[patch(5)..patch(5)+4],&[173,56,37,255]);
        assert_eq!(&before.rgba[patch(95)..patch(95)+4],&[174,24,38,255]);
        assert_eq!(&before.rgba[patch(145)..patch(145)+4],&[191,0,64,255]);
        assert_eq!(view.inspect("#mixed")?[0].width,20.);
        view.dispatch(&Action::Click{selector:"#flip".to_owned()})?;
        assert_eq!(bounds(&view),(85.,42.));
        assert_eq!(view.inspect("#state")?[0].width,40.);
        let after=view.paint(false)?;
        assert_eq!(&after.rgba[pixel(30)..pixel(30)+4],&[19,106,204,255]);
        assert_eq!(&after.rgba[pixel(5)..pixel(5)+4],&[255,255,255,255]);
        assert_eq!(&after.rgba[patch(5)..patch(5)+4],&[19,106,204,255]);
        assert_eq!(&after.rgba[patch(95)..patch(95)+4],&[24,68,160,255]);
        assert_eq!(&after.rgba[patch(145)..patch(145)+4],&[0,191,64,255]);
        assert_eq!(view.inspect("#mixed")?[0].width,42.);
        view.dispatch(&Action::Click{selector:"#flip".to_owned()})?;
        assert_eq!(bounds(&view),(41.,20.));
        assert_eq!(view.inspect("#state")?[0].width,24.);
        assert!(view.paint(true)?.rgba==before.rgba);
    }
    {
        use ink_web_render::Cx;
        let cx=Cx::default();
        let (mut d,_,body)=base();
        let live=add(&mut d,body,"div",&[]);
        let values=dynamic(&cx,64.,0.75,30.,true,"#ff0011");
        assert_eq!(values,dynamic(&cx,64.,0.75,30.,true,"#ff0011"));
        css::inline(&mut d,live,&values)?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,live),(65.,66.));
        assert_eq!(d.resolved_style_value(live,"opacity"),"0.75");
        assert_eq!(d.resolved_style_value(live,"color"),"rgb(170, 68, 34)");
        assert_eq!(d.resolved_style_value(live,"background-color"),"rgb(255, 0, 17)");
        assert_eq!(d.resolved_style_value(live,"margin-left"),"-64px");
        assert_eq!(d.resolved_style_value(live,"z-index"),"64");
        css::inline(&mut d,live,&dynamic(&cx,32.,0.25,-20.,false,"#1122ff"))?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,live),(13.,32.));
        assert_eq!(d.resolved_style_value(live,"opacity"),"0.25");
        assert_eq!(d.resolved_style_value(live,"color"),"rgb(34, 170, 68)");
        assert_eq!(d.resolved_style_value(live,"background-color"),"rgb(17, 34, 255)");
        css::inline(&mut d,live,&dynamic(&cx,-2.5,f64::NAN,5.,false,"#1122ff"))?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,live),(13.,0.));
        assert_eq!(d.resolved_style_value(live,"opacity"),"1");
        assert_eq!(d.resolved_style_value(live,"z-index"),"auto");
    }
    {
        let (mut d,owner,body)=base();
        let layer=add(&mut d,body,"div",&[("id","layer")]);
        let derived=add(&mut d,body,"div",&[("class","override")]);
        let card=add(&mut d,body,"div",&[("class","card")]);
        let child=add(&mut d,card,"div",&[("class","child")]);
        let cycle=add(&mut d,body,"div",&[("id","cycle")]);
        let toggle=add(&mut d,body,"div",&[("id","switch"),("tabindex","0")]);
        let rules=variables();
        css::attach(&mut d,owner,&rules)?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,layer),(80.,40.));
        assert_eq!(size(&d,derived),(34.,33.));
        assert_eq!(size(&d,child),(20.,9.));
        assert_eq!(size(&d,cycle),(43.,23.));
        let check = |doc:&Doc,expected| {
            assert_eq!(size(doc,toggle),(expected,24.));
            let pseudo = doc.get_node(toggle).unwrap().before().unwrap();
            assert_eq!(size(doc,pseudo),(expected,2.));
        };
        check(&d,50.);
        d.mutate().set_attribute(toggle,QualName::new(None,ns!(),"class".into()),"active");
        d.resolve_at_frame_time();
        check(&d,150.);
        assert!(d.set_focus_to(toggle));
        d.resolve_at_frame_time();
        check(&d,170.);
        d.clear_focus();
        d.resolve_at_frame_time();
        check(&d,150.);
        d.set_viewport(Viewport::new(360,200,1.,ColorScheme::Light));
        css::attach(&mut d,owner,&rules)?;
        d.resolve_at_frame_time();
        check(&d,110.);
    }
    {
        let (mut d,owner,body)=base();
        let controls=add(&mut d,body,"div",&[("id","controls")]);
        let rules=preferences();
        css::attach(&mut d,owner,&rules)?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,controls),(50.,25.));
        d.set_media_type(css::MediaType::print());
        css::attach(&mut d,owner,&rules)?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,controls),(110.,1.));
        d.set_media_type(css::MediaType::screen());
        let mut m=css::Media::from_document(&mut d);
        m.reduced_motion=true;
        m.reduced_transparency=true;
        m.contrast=css::Contrast::More;
        m.pointer=css::Pointer::COARSE;
        m.any_pointer=m.pointer|css::Pointer::FINE|css::Pointer::HOVER;
        css::attach_with_media(&mut d,owner,&rules,&m)?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,controls),(80.,32.));
        assert_eq!(d.resolved_style_value(controls,"z-index"),"20");
        assert_eq!(d.resolved_style_value(controls,"margin-left"),"7px");
        assert_eq!(d.resolved_style_value(controls,"margin-right"),"9px");
        m.pointer=css::Pointer::empty();
        m.any_pointer=m.pointer;
        m.forced_colors=true;
        m.contrast=css::Contrast::Custom;
        css::attach_with_media(&mut d,owner,&rules,&m)?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,controls),(80.,48.));
        assert_eq!(d.resolved_style_value(controls,"margin-left"),"0px");
        assert_eq!(d.resolved_style_value(controls,"margin-right"),"15px");
        m.contrast=css::Contrast::Less;
        m.forced_colors=false;
        m.pointer=css::Pointer::FINE|css::Pointer::HOVER;
        m.any_pointer=m.pointer;
        css::attach_with_media(&mut d,owner,&rules,&m)?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,controls),(80.,40.));
        assert_eq!(d.resolved_style_value(controls,"margin-left"),"11px");
        assert_eq!(d.resolved_style_value(controls,"margin-right"),"0px");
    }
    {
        let (mut d,owner,body)=base();
        let responsive=add(&mut d,body,"div",&[("id","responsive")]);
        let rules=media_math();
        for (w,h,dpr,expected) in [(640,200,1.,(120.,10.)), (320,200,1.,(80.,10.)),
                (300,480,1.,(30.,60.)), (1280,400,2.,(120.,60.)),(800,600,1.,(120.,10.)),(1600,900,1.,(80.,10.))] {
            d.set_viewport(Viewport::new(w,h,dpr,ColorScheme::Light));
            css::attach(&mut d,owner,&rules)?;
            d.resolve_at_frame_time();
            assert_eq!(size(&d,responsive),expected);
        }
    }
    {
        let (mut d,owner,body)=base();
        let main=add(&mut d,body,"main",&[]);
        let a=add(&mut d,main,"button",&[("ink-focus-visible","authored")]);
        let b=add(&mut d,main,"button",&[]);
        let input=add(&mut d,main,"input",&[("type","text")]);
        let child=add(&mut d,main,"div",&[("class","child")]);
        let outside=add(&mut d,body,"div",&[("class","child")]);
        let mut ring=css::FocusRing::default();
        css::attach(&mut d,owner,&focus())?;
        assert!(!ring.sync(&mut d));
        d.resolve_at_time_origin();
        assert_eq!(size(&d,main).0,240.);
        assert_eq!(size(&d,child),(11.,16.));
        assert!(d.get_node(child).unwrap().before().is_some());
        assert!(d.get_node(outside).unwrap().before().is_none());
        assert_ne!(size(&d,outside),(11.,16.));
        assert_eq!(size(&d,a),(64.,24.));
        ring.pointer();
        assert!(d.set_focus_to(a));
        assert!(!ring.sync(&mut d)); // A user attribute cannot impersonate the private namespace.
        d.resolve_at_frame_time();
        assert_eq!(size(&d,a).0,90.);
        assert_eq!(size(&d,main).0,300.);
        ring.keyboard();
        assert!(ring.sync(&mut d));
        assert!(!ring.sync(&mut d));
        d.resolve_at_frame_time();
        assert_eq!(size(&d,a).0,130.);
        assert_eq!(d.focus_next_node(),Some(b));
        assert!(ring.sync(&mut d));
        d.resolve_at_frame_time();
        assert_eq!(size(&d,a).0,64.);
        assert_eq!(size(&d,b).0,130.);
        assert_eq!(d.resolved_style_value(a,"margin-left"),"5px");
        assert_eq!(d.resolved_style_value(b,"margin-left"),"0px");
        assert!(d.get_node(a).unwrap().attrs().unwrap().iter().any(|attr|attr.value=="authored"));
        ring.pointer();
        assert!(ring.sync(&mut d));
        d.resolve_at_frame_time();
        assert_eq!(size(&d,b).0,90.);
        assert!(d.set_focus_to(input));
        assert!(ring.sync(&mut d));
        d.resolve_at_frame_time();
        assert_eq!(size(&d,input).0,130.);
        d.clear_focus();
        assert!(ring.sync(&mut d));
        assert!(!ring.sync(&mut d));
        d.resolve_at_frame_time();
        assert_eq!(size(&d,input).0,64.);
        assert_eq!(size(&d,main).0,240.);
    }
    {
        let (mut d,owner,body)=base();
        let calc=add(&mut d,body,"div",&[("id","calc")]);
        let half=add(&mut d,calc,"div",&[("id","half")]);
        let rest=add(&mut d,calc,"div",&[("id","rest")]);
        css::attach(&mut d,owner,&math())?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,calc),(440.,40.));
        assert_eq!(size(&d,half),(210.,44.));
        assert_eq!(size(&d,rest),(230.,10.));
        d.set_viewport(Viewport::new(320,200,1.,ColorScheme::Light));
        d.resolve_at_frame_time();
        assert_eq!(size(&d,calc),(310.,40.));
        assert_eq!(size(&d,half),(145.,44.));
        assert_eq!(size(&d,rest),(165.,10.));
    }
    {
        let (mut d,owner,body)=base();
        let main=add(&mut d,body,"main",&[]);
        let tile=add(&mut d,main,"div",&[("id","tile"),("class","tile")]);
        let chip=add(&mut d,tile,"div",&[("id","chip")]);
        css::attach(&mut d,owner,&cascade())?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,tile),(160.,56.));
        assert_eq!(size(&d,chip),(76.,24.));
        assert_eq!(d.resolved_style_value(tile,"background-color"),"rgb(58, 114, 134)");
        d.mutate().set_attribute(tile,QualName::new(None,ns!(),"class".into()),"other");
        d.resolve_at_frame_time();
        assert_eq!(size(&d,tile),(122.,56.));
    }
    {
        let (mut d,owner,body)=base();
        let meter=add(&mut d,body,"div",&[("id","meter")]);
        let sheet=viewport();
        css::attach(&mut d,owner,&sheet)?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,meter),(296.,40.));
        d.set_viewport(Viewport::new(800,400,2.,ColorScheme::Dark));
        css::attach(&mut d,owner,&sheet)?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,meter),(300.,60.));
        css::inline(&mut d,meter,&inline())?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,meter),(200.,60.));
    }
    {
        let (mut d,owner,body)=base();
        let row=add(&mut d,body,"div",&[("id","row")]);
        let fixed=add(&mut d,row,"div",&[("id","fixed")]);
        let one=add(&mut d,row,"div",&[("id","one")]);
        let two=add(&mut d,row,"div",&[("id","two")]);
        let table=add(&mut d,body,"div",&[("id","table")]);
        let rail=add(&mut d,table,"div",&[("id","rail")]);
        let title=add(&mut d,table,"div",&[("id","title")]);
        let left=add(&mut d,table,"div",&[("id","left")]);
        let right=add(&mut d,table,"div",&[("id","right")]);
        css::attach(&mut d,owner,&tracks())?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,row),(364.,92.));
        assert_eq!(size(&d,fixed),(32.,28.));
        assert_eq!(size(&d,one),(96.,40.));
        assert_eq!(size(&d,two),(192.,64.));
        assert_eq!(size(&d,rail),(56.,72.));
        assert_eq!(size(&d,title),(276.,22.));
        assert_eq!(size(&d,left),(88.,44.));
        assert_eq!(size(&d,right),(176.,44.));
    }
    {
        let (mut d,owner,body)=base();
        let main=add(&mut d,body,"main",&[]);
        let item=add(&mut d,main,"a",&[("role","BUTTON"),("data-test","")]);
        let rules=advanced();
        css::attach(&mut d,owner,&rules)?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,main),(340.,40.));
        assert_eq!(size(&d,item),(100.,40.));
        d.set_viewport(Viewport::new(480,200,1.,ColorScheme::Light));
        css::attach(&mut d,owner,&rules)?;
        d.resolve_at_frame_time();
        assert_eq!(size(&d,item),(107.,40.));
    }
    {
        let (mut d,owner,body)=base();
        let curve=add(&mut d,body,"div",&[("id","curve")]);
        let missing=add(&mut d,body,"div",&[("id","missing")]);
        css::attach(&mut d,owner,&easing())?;
        d.resolve_at_time_origin();
        for node in [curve,missing] {
            d.mutate().set_attribute(node,QualName::new(None,ns!(),"class".into()),"active");
        }
        d.resolve_at_frame_time();
        for (time,width,height,implicit) in [(0,20.,40.,20.),(125,40.,40.,30.),(250,60.,60.,40.),
            (500,60.,80.,60.),(750,60.,100.,120.),(875,120.,100.,150.),(1000,180.,100.,180.)] {
            d.resolve_frame(Timestamp::from_duration(Duration::from_millis(time)));
            assert_eq!(size(&d,curve),(width,height),"easing at {time}ms");
            assert_eq!(size(&d,missing).0,implicit,"omitted point at {time}ms");
            assert_eq!(d.has_active_animations(curve),time<1000);
        }
    }
    {
        let (mut d,owner,body)=base();
        let item=add(&mut d,body,"div",&[("id","item")]);
        let link=add(&mut d,item,"a",&[("class","link")]);
        css::attach(&mut d,owner,&motion())?;
        d.resolve_at_time_origin();
        d.mutate().set_attribute(item,QualName::new(None,ns!(),"class".into()),"wide");
        d.resolve_at_frame_time();
        for (time,width,height) in [(0,60.,10.),(250,85.,30.),(500,110.,50.),(750,135.,70.),(1000,160.,90.)] {
            d.resolve_frame(Timestamp::from_duration(Duration::from_millis(time)));
            assert_eq!(size(&d,item),(width,height));
            assert_eq!(size(&d,link).1,height);
            assert_eq!(d.has_active_animations(item),time<1000);
        }
    }

    {
        let (mut d,owner,body)=base();
        let grid=add(&mut d,body,"div",&[("id","board")]);
        let page=add(&mut d,grid,"div",&[("id","page")]);
        let nav=add(&mut d,grid,"div",&[("id","nav")]);
        let logo=add(&mut d,grid,"div",&[("id","logo")]);
        let title=add(&mut d,grid,"div",&[("id","title")]);
        css::attach(&mut d,owner,&areas())?;
        d.resolve_at_time_origin();
        assert_eq!(size(&d,page),(230.,64.));
        assert_eq!(size(&d,logo),(60.,32.));
        assert_eq!(size(&d,nav),(60.,64.));
        assert_eq!(size(&d,title),(230.,32.));
    }
    {
        use ink_web_render::{Action, Program, Screen, StyleBook, V, View};
        let program = Program {
            title:"CSS probe",
            start:|cx|Ok(cx.component(V::Lit("button"),cx.object(&[("id",V::Lit("swatch"))]))),
            styles:||Ok(StyleBook {sheet:paint_probe(),inline:vec![]}),
        };
        let mut view=View::new(program,Screen {width:100,height:100,scale:1.,dark:false})?;
        let i = (30*100 + 30)*4;
        let frame=view.paint(false)?;
        assert_eq!(&frame.rgba[i..i+4],&[25,90,176,255]);
        view.dispatch(&Action::Move{x:20.,y:20.})?;
        let frame=view.paint(false)?;
        assert_eq!(&frame.rgba[i..i+4],&[3,160,82,255]);
        view.dispatch(&Action::Key{key:"Tab".into()})?;
        let frame=view.paint(false)?;
        assert_eq!(&frame.rgba[i..i+4],&[87,18,189,255]);
        view.dispatch(&Action::ClickAt{x:20.,y:20.})?;
        let frame=view.paint(false)?;
        assert_eq!(&frame.rgba[i..i+4],&[174,66,24,255]);
        view.dispatch(&Action::Key{key:"a".into()})?;
        view.dispatch(&Action::Move{x:90.,y:90.})?;
        let frame=view.paint(false)?;
        assert_eq!(&frame.rgba[i..i+4],&[87,18,189,255]);
        view.dispatch(&Action::Blur)?;
        let frame=view.paint(false)?;
        assert_eq!(&frame.rgba[i..i+4],&[25,90,176,255]);
    }

    println!("CSS probe passed");
    Ok(())
}
`;
