import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync, spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {basename, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {raise as jsx} from '@ink/raising-jsx';
import {raise as tsx} from '@ink/raising-tsx';
import {raise as html} from '@ink/raising-html';
import {raise as css} from '@ink/raising-css';
import {compileView, buildView, exportRustView, renderView} from '../view.mjs';

const native={skip:process.env.INK_WEB_RUST_TEST!=='1' && 'Set INK_WEB_RUST_TEST=1 to invoke Cargo'};
const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
const atlas=fileURLToPath(new URL('../examples/atlas/App.tsx',import.meta.url));
const temp=t=>{
  const p=mkdtempSync(join(tmpdir(),'ink-view-tests-'));
  t.after(()=>rmSync(p,{recursive:true,force:true}));
  return p;
};
const click=selector=>({type:'click',selector});
const focus=selector=>({type:'focus',selector});
const key=key=>({type:'key',key});
const wait=ms=>({type:'wait',ms});
const text=(frame,key)=>frame.elements[key].map(m=>m.text).join('|');

// Run the linked binary with no view sources, JS runtime, Cargo, assets,
// stylesheet, network access provider or reference renderer in its directory.
function isolate(t,view) {
  const build=buildView(view);
  const cwd=temp(t);
  const app=join(cwd,basename(build.binary));
  copyFileSync(build.binary,app);
  const options={cwd,encoding:'utf8',timeout:30_000,env:{...process.env,PATH:cwd}};
  const run=(actions,selectors,extra=[])=>JSON.parse(execFileSync(app,[
    '--width','800','--height','520',
    ...actions.flatMap(a=>['--action',JSON.stringify(a)]),
    ...selectors.flatMap(s=>['--inspect',s]),...extra,
  ],options));
  return {app,options,run,cwd};
}

test('source IR lowers directly to Rust entry points and typed styling',()=>{
  const card=compileView(jsx('export default function Card(){return <button onClick={()=>42}>A &amp; B</button>}'));
  assert.equal(card.format,'ink-web-native-v1');
  assert.match(card.rust,/fn ink_Card[_\d]+\(cx:&Cx/);
  assert.match(card.rust,/cx\.component\(/);
  assert.match(card.rust,/"A & B"/);
  assert.equal(card.metadata.functions.length,2);
  const unit=tsx('type P={title?:string}; export default ({title="OK"}:P)=><h2>{title}</h2>');
  const typed=compileView(unit);
  assert.equal(typed.metadata.inputs[0].dialect,'tsx');
  assert.equal(typed.metadata.inputs[0].sha256,createHash('sha256').update(unit.source).digest('hex'));
  const markup=compileView(html('<!doctype html><style>.n {margin: 20px}</style><main class="n" style="color:red">Text</main>'));
  const sheet=compileView(css('.n { margin: 20px }'));
  assert.equal(markup.metadata.styles.inline,1);
  for (const view of [sheet,markup]) {
    assert.equal(view.metadata.styles.rules,1);
    assert.ok(view.metadata.styles.declarations>=1);
    assert.doesNotMatch(view.rust,/<main|<style|margin:\s*20px|color:red/);
  }
  for (const view of [card,typed,sheet,markup]) {
    assert.equal(view.metadata.rust_sha256,createHash('sha256').update(view.rust).digest('hex'));
    assert.doesNotMatch(view.rust,/jsx-runtime|<button|eval\(|include_str!|parse_document|parse_fragment|parse_stylesheet|useState\(/);
  }
});

test('compile and export fail before executing unsupported source or replacing a project',t=>{
  const dir=temp(t);
  const unsupported=[['a.tsx','const a:number="no"; export default ()=><p>{a}</p>',/TS2322/],
    ['a.jsx','export default ()=><script src="x"/>',/cannot execute/],
    ['a.jsx','export default ()=><main dangerouslySetInnerHTML={{__html:"x"}}/>',/Unsupported property/],
    ['a.jsx','export default ()=><img src="https://example.invalid/photo.jpg"/>',/local compiled resource/],
    ['a.html','<!doctype html><p onclick="alert(1)">test</p>',/Event source/],
    ['a.html','<script type="module">test();</script>',/Unsupported <script>/],
    ['a.jsx','export default function Widget(){ return eval("1+2") }',/Unresolved native binding/],
    ['a.jsx','export default function Widget(){ return <i/> }',/requested 'Missing'/,{entry:'Missing'}]];
  for(const [name,source,pattern,opts] of unsupported)
    assert.throws(()=>compileView(join(dir,name),{source,...opts}),pattern);
  const view=compileView(html('<p>Static</p>'));
  assert.throws(()=>exportRustView({...view,rust:view.rust+' '},join(dir,'bad')),/unmodified/);
  assert.throws(()=>exportRustView(view,dir),/Refusing to replace/);
  assert.throws(()=>renderView(view,{width:0}),/Invalid width/);
  assert.throws(()=>renderView(view,{inspect:[null]}),/selectors/);
  assert.throws(()=>renderView(view,{actions:'invalid'}),/action array/);
  assert.equal(existsSync(join(dir,'bad')),false);
});

test('compile a relocatable real project, css modules, local resources and associated receipt',t=>{
  const dir=temp(t);
  function project(name) {
    const folder=join(dir,name);
    mkdirSync(folder);
    writeFileSync(join(folder,'entry.tsx'),`import card,{name} from './card.module.css';
      import type {P} from './data';
      import {title} from './data';
      import {Graphic} from './mark.jsx';
      export default function App({text=title}:P) {return <section className={card.name}><Graphic/><b className={name}>{text}</b></section>}`);
    writeFileSync(join(folder,'data.ts'),'export type P={text?:string}; export const title="Nesting"');
    writeFileSync(join(folder,'mark.jsx'),'export function Graphic(){ return <img src="./icon.svg"/> }');
    writeFileSync(join(folder,'icon.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15"><circle cx="6" cy="6" r="6"/></svg>');
    writeFileSync(join(folder,'base.css'),'body{margin:0}');
    writeFileSync(join(folder,'card.module.css'),'@import "./base.css"; .name { color: #163b35; background-image:url(./icon.svg) }');
    return compileView(join(folder,'entry.tsx'));
  }
  const a=project('first'),b=project('second');
  assert.equal(a.rust,b.rust);
  assert.deepEqual(a.metadata.inputs.map(i=>i.file).sort(),['base.css','card.module.css','data.ts','entry.tsx','icon.svg','mark.jsx']);
  assert.ok(a.rust.includes('data:image/svg+xml;base64,'));
  assert.match(a.rust,/ink_[0-9a-f]{9}_name/);
  assert.ok(!a.rust.includes(dir));
  const {directory,source,receipt,manifest}=exportRustView(a,join(dir,'rust'));
  assert.equal(readFileSync(source,'utf8'),a.rust);
  assert.deepEqual(JSON.parse(readFileSync(receipt)),JSON.parse(JSON.stringify(a.metadata)));
  assert.match(readFileSync(manifest,'utf8'),/name = "ink-view"/);
  const lock=readFileSync(join(directory,'Cargo.lock'),'utf8');
  assert.doesNotMatch(lock,/name = "(?:boa_engine|v8|rquickjs|mozjs|tauri|wry|html5ever|web-view|webkit2gtk)"/);
  assert.ok(existsSync(join(directory,'vendor','selectors','NOTICE')));
  assert.ok(!existsSync(join(directory,'target')));
});

test('CLI emits a Cargo project and Rust source without needing Cargo at compile time',t=>{
  const dir=temp(t);
  const src=join(dir,'one.html');
  writeFileSync(src,'<!doctype html><title>One</title><main>First</main>');
  const opts={encoding:'utf8',env:{...process.env,CARGO:join(dir,'no-cargo')}};
  const run=(...args)=>execFileSync(process.execPath,[cli,...args],opts);
  const checked=JSON.parse(run('check-view',src));
  const standalone=JSON.parse(run('build',src,'--mode','view','--target','rust','-o',join(dir,'app')));
  const raw=run('rust-source',src);
  assert.equal(checked.title,'One');
  assert.equal(standalone.rust_sha256,checked.rust_sha256);
  assert.equal(raw,readFileSync(standalone.source,'utf8'));
  assert.equal(spawnSync(process.execPath,[cli,'rust-source',src,'-o',src],opts).status,1);
  assert.match(readFileSync(src,'utf8'),/^<!doctype html>/);
});

test('view CLI forwards classic factories, fragment and automatic runtime settings',t=>{
  const dir=temp(t);
  const file=join(dir,'screen.jsx');
  const source='import {createElement as h, Fragment as F} from "react"; export default ()=><><span>Test</span></>';
  writeFileSync(file,source);
  const opts={encoding:'utf8',env:{...process.env,CARGO:join(dir,'no-cargo')}};
  const read=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'check-view',file,...args],opts));
  const byApi=compileView(file,{jsxRuntime:'classic',jsxFactory:'h',jsxFragmentFactory:'F'});
  const byCli=read('--jsx-runtime','classic','--jsx-factory','h','--jsx-fragment','F');
  assert.equal(byCli.rust_sha256,byApi.metadata.rust_sha256);
  const dev=read('--jsx-runtime','automatic-dev','--jsx-import-source','react');
  assert.equal(dev.rust_sha256,compileView(file,{jsxRuntime:'automatic-dev',jsxImportSource:'react'}).metadata.rust_sha256);
  assert.notEqual(dev.rust_sha256,byCli.rust_sha256);
  const bad=spawnSync(process.execPath,[cli,'check-view',file,'--jsx-runtime','automatic','--jsx-factory','h'],opts);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/factories require the classic runtime/);
});

const interactive=`import { StrictMode, useState, useReducer } from 'react';
import {createRoot} from 'react-dom/client';
const root = createRoot(document.getElementById('app')!);
function Probe() {
  const [n,set] = useState(0);
  const [log, record] = useReducer((prev:string,t:string)=>prev+t,'');
  const [checked,check]=useState(false);
  const [title,edit]=useState('');
  return <article onClickCapture={e=>record('C')} onClick={e=>record('B')}>
    <button id="fire" onKeyDown={e=>{if(e.shiftKey)e.preventDefault();record(e.code)}} onClick={e=>{record(e.currentTarget.id);set(n=>n+1);e.stopPropagation()}}>Count {n}</button>
    <button id="off" disabled onClick={()=>set(80)}>Disabled</button>
    <input id="check" type="checkbox" checked={checked} onChange={e=>check(e.currentTarget.checked)} />
    <input id="edit" value={title} onChange={e=>{record(e.type);edit(e.currentTarget.value)}} />
    <span id="log">{log}:{checked?'yes':'no'}:{title}</span>
  </article>
}
root.render(<StrictMode><Probe/></StrictMode>);`;

test('compiled root, event order, cancellation, text editing and keyboard activation',native,t=>{
  const view=compileView('probe.tsx',{source:interactive});
  const {run,app,options}=isolate(t,view);
  function state(actions,count,log){
    const frame=run(actions,['#app #fire','#log']);
    assert.equal(text(frame,'#app #fire'),'Count '+count);
    assert.equal(text(frame,'#log'),log);
  }
  state([focus('#fire'),key('Enter')],1,'EnterCfire:no:');
  state([focus('#fire'),{type:'keyDown',key:'Enter',shiftKey:true},{type:'keyUp',key:'Enter'}],0,'Enter:no:');
  state([focus('#fire'),{type:'keyDown',key:' '}],0,'Space:no:');
  state([key('Tab'),key(' ')],1,'SpaceCfire:no:');
  state([click('#off')],0,':no:');
  state([click('#check')],0,'CB:yes:');
  state([click('#check'),click('#check')],0,'CBCB:no:');
  state([focus('#edit'),key('a'),key('b'),{type:'blur'}],0,'changechange:no:ab');
  state([focus('#edit'),{type:'paste',text:'One!'}],0,'change:no:One!');
  const empty=run([click('#fire')],[]);
  assert.equal(empty.format,'ink-web-frame-v1');
  const bad=spawnSync(app,['--action','{"type":"eval","code":"()=>1"}'],options);
  assert.notEqual(bad.status,0);
  assert.match(bad.stderr,/unknown variant/);
  assert.notEqual(spawnSync(app,['page.html'],options).status,0);
});

test('keyed components preserve local hook state and captured values under reordering',native,t=>{
  const source=`import React, {createContext, useContext, useMemo, useCallback, useRef, useState} from 'react';
    const Prefix=createContext('fallback');
    function Item({value, ...rest}) {
      const [n,change]=useState(()=>value.length);
      const tag=useContext(Prefix);
      const ref=useRef(0);
      const label=useMemo(()=>tag+value,[tag,value]);
      const increment=useCallback(()=>{ref.current++; change(x=>x+1);change(x=>x+1)},[]);
      return <button {...rest} onClick={increment}>{label} {n}/{ref.current}</button>;
    }
    const items=["one","two","three"];
    const NS={Item};
    export default () => {
      const [order,update]=useState(items);
      return <><button id="flip" onClick={()=>update(a=>[...a].reverse())}>Flip</button>
        <button id="remove" onClick={()=>update(a=>a.filter(x=>x!=="two"))}>Remove</button>
        <Prefix.Provider value="row:">
          {order.map((item,index)=><NS.Item className="item" id={item} key={item} value={item}/>)}
        </Prefix.Provider></>;
    };`;
  const {run}=isolate(t,compileView('rows.jsx',{source}));
  assert.equal(text(run([click('#two'),click('#flip'),click('#two')],['.item']),'.item'),
    'row:three 5/0|row:two 7/2|row:one 3/0');
  assert.equal(text(run([click('#two'),click('#remove'),click('#flip')],['.item']),'.item'),
    'row:three 5/0|row:one 3/0');
});

test('effects schedule and clean up real Rust callbacks in virtual time',native,t=>{
  const source=`import {useEffect,useState} from 'react';
    function Ticker({onTick}) {
      useEffect(()=>{
        const interval=setInterval(()=>onTick(n=>n+1),20);
        return ()=>{clearInterval(interval);onTick(n=>n+100)};
      },[onTick]);
      return <b>Mounted</b>;
    }
    export default function App(){
      const [n,tick]=useState(0);
      const [active,show]=useState(true);
      const [when,frame]=useState(-1);
      useEffect(()=>{requestAnimationFrame(t=>frame(t))},[]);
      return <><button id="hide" onClick={()=>show(false)}>Hide</button>
        {active && <Ticker onTick={tick}/>}<output>{n}/{when}</output></>;
    }`;
  const {run}=isolate(t,compileView('timers.jsx',{source}));
  const state=actions=>text(run(actions,['output']),'output');
  assert.equal(state([]),'0/-1');
  assert.equal(state([wait(19)]),'0/16');
  assert.equal(state([wait(59)]),'2/16');
  assert.equal(state([wait(60),click('#hide'),wait(400)]),'103/16');
});

test('the Waymark executable has native image, SVG, input and responsive output',native,t=>{
  const view=compileView(atlas,{title:'Waymark'});
  const {run,cwd}=isolate(t,view);
  const report=actions=>run(actions,['#trail','#distance','#climb','#save','#routes .route','#note','.chart','#save[aria-pressed="true"]']);
  const start=report([]);
  assert.equal(text(start,'#trail'),'Mirror Lake');
  assert.equal(start.elements['#routes .route'].length,3);
  assert.equal(start.elements['.chart'].length,1);
  const changed=report([click('#pick-ridge'),click('#save'),click('#mi'),click('#notes')]);
  assert.equal(text(changed,'#trail'),'Ember Ridge');
  assert.equal(text(changed,'#distance'),'7.3 mi');
  assert.equal(text(changed,'#climb'),'2920 ft');
  assert.equal(changed.elements['#save[aria-pressed="true"]'].length,1);
  assert.ok(text(changed,'#note').length>45);
  assert.equal(changed.elements['.chart'].length,0);
  const filtered=report([click('#pick-ridge'),click('#save'),click('#saved'),click('#save')]);
  assert.equal(filtered.elements['#routes .route'].length,1);
  assert.equal(text(filtered,'#trail'),'Cedar Falls');
  const mobile=run([{type:'resize',width:390,height:1224}],['.scenery','#routes','#save','#trail'],['-o',join(cwd,'frame.png')]);
  assert.ok(mobile.elements['#save'][0].x>=mobile.elements['#trail'][0].x+mobile.elements['#trail'][0].width);
  assert.equal(mobile.elements['.scenery'][0].width,351);
  assert.ok(mobile.elements['#routes'][0].y>mobile.elements['#save'][0].y);
  assert.ok(readFileSync(join(cwd,'frame.png')).length>14000);
});

test('class components compile constructors, fields, context, bound handlers, refs and lifecycle updates',native,t=>{
  const source=`import React, {Component,createContext, useState, useRef} from 'react';
    const Kind=createContext("none");
    let events:string[]=[];
    type Props={start?:number};
    type State={count:number,ready:boolean};
    class Counter extends Component<Props,State> {
      static defaultProps={start:4};
      static contextType=Kind;
      declare context:string;
      constructor(props:Props) {
        super(props);
        this.state={count:props.start!,ready:false};
        this.add=this.add.bind(this);
      }
      componentDidMount(){this.setState({ready:true})}
      getSnapshotBeforeUpdate(_p:Props,old:State){ return old.count; }
      componentDidUpdate(_p:Props,_s:State,snapshot:number){events.push("was"+snapshot)}
      componentWillUnmount(){events.push("done")}
      add(){
        this.setState(s=>({count:s.count+1}));
        this.setState(s=>({count:s.count+1}),()=>events.push("now"+this.state.count));
      }
      show=()=>this.context+this.state.count;
      render(){return <button id="add" onClick={this.add}>{this.state.ready?this.show():"loading"}</button>}
    }
    const Log=class extends React.PureComponent<{events:string}>{
      render(){return <div id="log">{this.props.events}</div>}
    };
    export default function Screen(){
      const [shown,set]=useState(true);
      const [log,report]=useState("");
      const ref=useRef<Counter>(null);
      return <Kind.Provider value="n">
        {shown && <Counter ref={ref}/>}
        <button id="handle" onClick={()=>ref.current?.add()}>Call</button>
        <button id="hide" onClick={()=>set(false)}>Hide</button>
        <button id="print" onClick={()=>report(events.join(",")+" "+(ref.current?"alive":"gone"))}>Print</button>
        <Log events={log}/>
      </Kind.Provider>;
    }`;
  const view=compileView('screen.tsx',{source});
  assert.match(view.rust,/cx\.class_component\("Counter"/);
  const {run}=isolate(t,view);
  assert.equal(text(run([],['#add']),'#add'),'n4');
  const twice=[click('#add'),click('#handle')];
  assert.equal(text(run(twice,['#add']),'#add'),'n8');
  const output=run([...twice,click('#hide'),click('#print')],['#log']);
  assert.equal(text(output,'#log'),'was4,was4,now6,was6,now8,done gone');
});


test('ES module aliases and namespaces observe live bindings through a barrel',native,t=>{
  const dir=temp(t);
  writeFileSync(join(dir,'counter.ts'),`export let value=3;
    export default value;
    export function bump(){value+=2}`);
  writeFileSync(join(dir,'barrel.ts'),`export {bump, value as total} from './counter';
    export * as numbers from './counter'`);
  const source=`import {useState} from 'react';
    import frozen, * as moduleRef from './counter';
    import {numbers,total as live,bump} from './barrel';
    export default function Screen(){
      const [n,set]=useState(0);
      return <button id="inc" onClick={()=>{bump();set(n+1)}}>
        {frozen}/{live}/{moduleRef.value}/{numbers.value}/{String(numbers===moduleRef)}
      </button>;
    }`;
  const {run}=isolate(t,compileView(join(dir,'screen.tsx'),{source}));
  assert.equal(text(run([click('#inc'),click('#inc')],['#inc']),'#inc'),'3/7/7/7/true');
});


test('classic JSX calls the selected factory and fragment with the declared receiver',native,t=>{
  const source=`/** @jsxRuntime classic */
    /** @jsx ui.h */
    /** @jsxFrag ui.F */
    import {createElement} from 'react';
    const ui={
      prefix:"classic-",
      F:"section",
      h(type, props, ...children){
        return createElement(type,{...props,id:this.prefix+type},...children);
      }
    };
    export default ()=><><p>one</p><b>two</b></>`;
  const {run}=isolate(t,compileView('classic.jsx',{source}));
  const frame=run([],['#classic-section','#classic-p','#classic-b']);
  assert.equal(frame.elements['#classic-section'].length,1);
  assert.equal(text(frame,'#classic-p'),'one');
  assert.equal(text(frame,'#classic-b'),'two');
});

test('automatic and development runtimes can be source modules compiled with the application',native,t=>{
  const dir=temp(t);
  mkdirSync(join(dir,'kit'));
  writeFileSync(join(dir,'kit','jsx-runtime.js'),`import {createElement} from 'react';
    export const Fragment='span';
    export function jsx(tag,props,key){return createElement(tag,{...props,id:"one"+key})}
    export function jsxs(tag,props){return createElement(tag,{...props,id:"many"})}`);
  writeFileSync(join(dir,'kit','jsx-dev-runtime.js'),`import {createElement} from 'react';
    export function jsxDEV(tag,props,key,plural,location){
      return createElement(tag,{...props,id:"dev"},location.fileName,":",location.lineNumber,"/",String(plural),"/",key);
    }`);
  const source=`export default ()=><><b key="a">bold</b><i key="b">italic</i></>`;
  const {run}=isolate(t,compileView(join(dir,'list.jsx'),{source,jsxImportSource:'./kit'}));
  const frame=run([],['#onea','#oneb','#many']);
  assert.equal(text(frame,'#onea'),'bold');
  assert.equal(text(frame,'#oneb'),'italic');
  assert.equal(frame.elements['#many'].length,1);
  const dev=isolate(t,compileView(join(dir,'dev.jsx'),{jsxRuntime:'automatic-dev',jsxImportSource:'./kit',
    source:'export default function Screen(){\n  return <div key="d">one<span>two</span></div>\n}'}));
  assert.equal(text(dev.run([],['#dev']),'#dev'),'dev.jsx:2/true/d');
});


test('try, catch and finally preserve thrown objects, nested returns and labelled exits in Rust',native,t=>{
  const source=`let log=[];
    let token={reason:"lost"};
    function fail(x){
      if (x==="object") throw token;
      if (x==="error") throw new RangeError("bounds");
      return "ok";
    }
    function read(x){
      try {
        try {return fail(x)}
        catch(e){
          if (e===token) throw e;
          if (e instanceof Error && e instanceof RangeError) return e.name+"="+e.message;
          return "wrong";
        } finally {log.push("a")}
      } catch({reason}) {return reason}
      finally {log.push("b"); if(x==="override")return "overridden"}
    }
    export default function View(){
      const out=["ok","object","error","override"].map(read);
      let count=0;
      scan: for(let x=0;x<7;x++) {
        try {
          for (const n of [1,2,3]) {
            try {
              if (x===1) continue scan;
              if (x===3) break scan;
              if (n===2) break;
              count+=1;
            } finally { count+=10 }
          }
        } finally { count+=100 }
      }
      return <div id="log">{out.join("|")}/{log.join("")}/{count}</div>
    }`;
  const {run}=isolate(t,compileView('control.jsx',{source}));
  assert.equal(text(run([],['#log']),'#log'),'ok|lost|RangeError=bounds|overridden/abababab/462');
});


test('implicit mounts preserve the body child list for type selectors and grid tracks',native,t=>{
  const source=`export default function Page(){return <>
    <style>{'body{margin:0;display:grid;grid-template-columns:1fr 160px}body>main{height:90px}div{width:10px}'}</style>
    <main id="wide"><div>narrow</div></main><aside id="rail">right column</aside>
  </>}`;
  const {run}=isolate(t,compileView('body.jsx',{source}));
  const {elements:el}=run([],['#wide','#rail','div']);
  assert.equal(el.div.length,1);
  assert.equal(el.div[0].width,10);
  assert.equal(el['#wide'][0].width,640);
  assert.equal(el['#wide'][0].height,90);
  assert.equal(el['#rail'][0].x,640);
});

test('Map and Set compile to ordered Rust collections with live cursors across renders',native,t=>{
  const source=`import {useState} from 'react';
  const retained={};
  const directory=new Map([[retained,"first"],[NaN,"n"],[-0,"zero"]]);
  const items=directory.entries();
  const selected=new Set(["B","A","B"]);
  function read(){
    const [k,v]=items.next().value??["end",""];
    return [k===retained?"object":String(k),v].join("/");
  }
  export default function List(){
    const [value,setValue]=useState(read);
    const [count,refresh]=useState(0);
    const mark=()=>{
      const map=new Map(directory);
      map.set(retained,"changed").set("x",0);
      if(map.has(retained) && map.get(retained)==="changed" && directory.get(retained)==="first"){
        selected.delete("B");
        selected.add("C").add("B");
      }
      refresh(n=>n+1);
      setValue(read());
    };
    return <section>
      <button id="next" onClick={mark}>Next</button>
      <output id="cursor">{value}</output>
      <div id="items">{Array.from(selected,key=><b key={key}>{key}</b>)}</div>
      <span id="status">{String(directory instanceof Map)}:{String(selected instanceof Set)}:{directory.size}:{directory.get(NaN)}:{directory.get(+0)}:{count}</span>
    </section>
  }`;
  const view=compileView('set.jsx',{source});
  assert.match(view.rust,/cx\.new_collection\("Map"/);
  const {run}=isolate(t,view);
  for (const [n,cursor] of ['object/first','NaN/n','0/zero','end/'].entries()){
    const frame=run(Array(n).fill(click('#next')),['#cursor','#items','#status']);
    assert.equal(text(frame,'#cursor'),cursor);
    assert.equal(text(frame,'#items'),['BA','ACB','ACB','ACB'][n]);
    assert.equal(text(frame,'#status'),'true:true:3:n:zero:'+n);
  }
});

test('collection mutation, grouping and set composition obey insertion order',native,t=>{
  const source=`export default function Grouped(){
    const map=new Map([["a","1"],["b","2"]]);
    const trace=[];
    for (const [key,value] of map) {
      trace.push(key+value);
      if(key==="a") {map.set("b","3"); map.set("c","4");}
    }
    const log=[];
    map.forEach((value,key,owner)=>{
      log.push(key+value);
      if(key==="a"){owner.delete("b");owner.set("d","5")}
    });
    const [one,,...end]=new Set("xyyxz");
    const available=new Set(["A","B","C"]);
    const tags=new Set(["D","C","A"]);
    const ops=[available.union(tags),available.difference(tags),available.intersection(tags),
      tags.intersection(available),available.symmetricDifference(tags)].map(s=>[...s].join("")).join("/");
    const groups=Map.groupBy([1,3,4,7],n=>n%2);
    const byName=Object.groupBy(["Cat","Cup","Hat"],item=>item[0]);
    const last=groups.getOrInsertComputed(5, k=>[k*2]);
    const seq=map.keys();
    const entry=seq.next();
    map.clear();
    map.set("z","9");
    const next=seq.next();
    return <article>
      <span id="map">{trace.join(",")}/{log.join(",")}/{entry.value}{next.value}</span>
      <span id="set">{one}{end.join("")}/{ops}</span>
      <span id="group">{groups.get(1).join(",")}/{byName.C.join(",")}/{last[0]}</span>
      <span id="iter">{new Set(["A","A","X","E"])}</span>
    </article>;
  }`;
  const {run}=isolate(t,compileView('groups.jsx',{source}));
  const frame=run([],['#map','#set','#group','#iter']);
  assert.equal(text(frame,'#map'),'a1,b3,c4/a1,c4,d5/az');
  assert.equal(text(frame,'#set'),'xz/ABCD/B/AC/CA/BD');
  assert.equal(text(frame,'#group'),'1,3,7/Cat,Cup/10');
  assert.equal(text(frame,'#iter'),'AXE');
});

test('collection callbacks retain thrown values and invalidate exhausted iterators',native,t=>{
  const source=`export default function View(){
    let trace="";
    const reason={reason:"test"};
    const set=new Set(["a","b"]);
    const it=set.values();
    const [first]=it;
    set.delete("b");
    if(it.next().done)trace+="1";
    set.add("c");
    if(it.next().done)trace+="2";
    const log=[];
    set.forEach((k,v,s)=>{
      if(k==="a"){s.delete("a");s.add("d")}
      log.push(k+v);
    });
    try {new Map([null]);}catch(e){if(e instanceof TypeError) trace+="3"}
    try {new Set(42);}catch(e){if(e instanceof TypeError) trace+="4"}
    try {new Map().getOrInsertComputed(5,()=>{throw reason})}catch(e){if(e===reason) trace+="5"}
    const seq=[1,2];
    for(const [i,value] of seq.entries()){if(i===0)seq.push(3);trace+=String(value);}
    return <output>{first}/{log.join(",")}/{trace}</output>
  }`;
  const {run}=isolate(t,compileView('edge.jsx',{source}));
  assert.equal(text(run([],['output']),'output'),'a/aa,cc,dd/12345123');
});

test('Children traversal treats fragments as opaque and composes element keys',native,t=>{
  const source=`import * as React from 'react';
    import {Children,createElement,cloneElement} from 'react';
    const raw={key:4, label:"number"};
    function Heading(props) {
      return <span id="props">{String(props.key)}:{props.label}</span>;
    }
    const title=<Heading {...raw}/>;
    const other=cloneElement(title,{key:undefined,label:"clone"});
    const changed=cloneElement(other,{key:null,label:"changed"});
    const pack=[null,[false, undefined, "S", <i key="a=:b">a</i>],0,<><b>1</b><b>2</b></>,title];
    const trace=[];
    const visitor={mark:"x"};
    React.Children.forEach(pack, function(child, i) {
      if (child===null) trace.push(this.mark+i);
    }, visitor);
    const flat=Children.toArray(pack);
    const result=Children.map([title],child=>[child,<em key="m">text</em>]);
    function reject(child) {
      try { Children.only(child); return false; } catch(e) { return true; }
    }
    export default function Test(){
      return <main>
        <p id="counts">{[Children.count(pack),Children.count(null),Children.count(true),Children.count(new Set(["S",0])),
          flat.length,trace.join(""),Children.map(null,()=>1)===null,Children.only(title)===title,reject([title]),reject("abc")].join("/")}</p>
        <p id="keys">{[flat[1].key,flat[3].key,flat[4].key,result[0].key,result[1].key].join("|")}</p>
        <p id="raw">{[typeof title.key,title.key,raw.key,other.key,typeof changed.key,changed.key,createElement("b",{}).key===null].join("/")}</p>
        {other}
      </main>
    }`;
  const {run}=isolate(t,compileView('children.jsx',{source}));
  const frame=run([],['#counts','#keys','#raw','#props']);
  assert.equal(text(frame,'#counts'),'8/0/1/2/5/x0x1x2/true/true/true/true');
  assert.equal(text(frame,'#keys'),'.1:$a=0=2b|.3|.$4|.$4/.$4|.$4/.$m');
  assert.equal(text(frame,'#raw'),'string/4/4/4/string/null/true');
  assert.equal(text(frame,'#props'),'undefined:clone');
});

test('Children.map keeps independent keyed state across wrappers, clones and moves',native,t=>{
  const source=`import {Children,cloneElement,useState} from 'react';
    function Row({id,extra}) {
      const [n,change]=useState(0);
      return <button id={id} onClick={()=>change(x=>x+1)}>{id}{n}{extra}</button>
    }
    function Stack({children}) {
      return Children.map(children,(child,i)=><section key="wrapper">{cloneElement(child,{extra:i})}</section>);
    }
    export default function App(){
      const [flipped,flip]=useState(false);
      const pair=[<Row key="A" id="first"/>,<Row key="B" id="second"/>];
      return <main>
        <button id="flip" onClick={()=>flip(true)}>Flip</button>
        <Stack>{flipped?pair.reverse():pair}</Stack>
      </main>
    }`;
  const {run}=isolate(t,compileView('stack.jsx',{source}));
  const frame=run([click('#second'),click('#flip'),click('#second')],['section button']);
  assert.equal(text(frame,'section button'),'second20|first01');
});

test('imperative handles update for dependencies, release refs and observe the nearest Consumer',native,t=>{
  const source=`import {createContext, createRef, useState, useImperativeHandle, forwardRef} from 'react';
    const Label=createContext("root");
    type Handle={read():string; add():void};
    const ref=createRef<Handle>();
    const log:string[]=[];
    const register=(value:{read():string}|null)=>{if(value) log.push(value.read()); return ()=>{log.push("cleanup")}};
    const Counter=forwardRef<Handle,{caption:string}>(function Counter({caption},r) {
      const [n,set]=useState(0);
      useImperativeHandle(r,()=>({add(){set(x=>x+1)},read:()=>caption+n}),[caption,n]);
      useImperativeHandle(register,()=>({read:()=>caption+n}),[caption,n]);
      return <em>{n}</em>;
    });
    export default function App() {
      const [live,show]=useState(true);
      const [caption,setCaption]=useState("in");
      const [message,report]=useState("-");
      return <>
        <Label.Provider value={caption}><Label.Consumer>{label=>live && <Counter ref={ref} caption={label}/>}</Label.Consumer></Label.Provider>
        <button id="add" onClick={()=>ref.current?.add()}>Add</button>
        <button id="label" onClick={()=>setCaption("out")}>Label</button>
        <button id="hide" onClick={()=>show(false)}>Hide</button>
        <button id="print" onClick={()=>report((ref.current?.read()??"none")+" "+log.join("/"))}>Print</button>
        <Label.Consumer>{label=><p id="info">{label} {message}</p>}</Label.Consumer>
      </>;
    }`;
  const {run}=isolate(t,compileView('handles.tsx',{source}));
  const seq=[click('#add'),click('#label')];
  assert.equal(text(run([...seq,click('#print')],['#info']),'#info'),'root out1 in0/cleanup/in1/cleanup/out1');
  assert.equal(text(run([...seq,click('#hide'),click('#print')],['#info']),'#info'),'root none in0/cleanup/in1/cleanup/out1/cleanup');
});

test('native commits expose child refs before parent layout effects and release callbacks exactly once',native,t=>{
  const source=`import {createRef,useState,useEffect,useLayoutEffect,useInsertionEffect,useImperativeHandle} from 'react';
    const log=[];
    const ref=createRef();
    const track=node=>{
      if(!node) {log.push("unexpected-null");return;}
      log.push("attach-"+node.id);
      return ()=>{log.push("detach-"+node.id)};
    };
    function Child({id,handle}) {
      useImperativeHandle(handle,()=>({label:id}),[id]);
      useLayoutEffect(()=>{log.push("child-"+id)},[id]);
      useEffect(()=>{log.push("passive-"+id)},[id]);
      return <button ref={track} id={id} key={id}>{id}</button>
    }
    export default function Form(){
      const [id,choose]=useState("first");
      const [report,show]=useState("-");
      useEffect(()=>{log.push("parent-"+id)},[id]);
      useInsertionEffect(()=>{log.push("insert-"+id)},[id]);
      useLayoutEffect(()=>{log.push("layout-"+(ref.current?.label??"gone"))},[id]);
      return <main>
        {id && <Child id={id} handle={ref}/>}
        <button id="choose" onClick={()=>choose("next")}>Choose</button>
        <button id="hide" onClick={()=>choose("")}>Hide</button>
        <button id="log" onClick={()=>show(log.join(","))}>Log</button>
        <output>{report}</output>
      </main>
    }`;
  const {run}=isolate(t,compileView('phases.jsx',{source}));
  const frame=run([click('#choose'),click('#hide'),click('#log')],['output']);
  assert.equal(text(frame,'output'),[
    'insert-first','attach-first','child-first','layout-first','passive-first','parent-first',
    'detach-first','insert-next','attach-next','child-next','layout-next','passive-next','parent-next',
    'detach-next','insert-','layout-gone','parent-'
  ].join(','));
});

test('live native refs expose measured layout, edited values, focus and retained node identity',native,t=>{
  const source=`import {useRef,useLayoutEffect,useState} from 'react';
    let held;
    let before;
    export default function App() {
      const input=useRef(null);
      const landmark=useRef(null);
      const [live,show]=useState(true);
      const [echo,report]=useState("-");
      const [wide,set]=useState(false);
      useLayoutEffect(()=>{
        held=landmark.current;
        before=held.getBoundingClientRect();
        input.current.focus();
      },[]);
      function read(){
        const a=held.getBoundingClientRect();
        report([input.current.value,held===landmark.current,held.isConnected,held.textContent,before.width,a.width,a.height,
          a.right-a.left,a.bottom-a.top,held.offsetWidth,held.dataset.label].join("/"));
      }
      return <main>
        <input id="name" ref={input} onInput={e=>report(e.currentTarget===input.current?"same":"bad")}/>
        <button id="blur" onClick={()=>input.current.blur()}>Blur</button>
        <button id="focus" onClick={()=>input.current.focus()}>Focus</button>
        <button id="wide" onClick={()=>set(true)}>Widen</button>
        <button id="hide" onClick={()=>show(false)}>Hide</button>
        <button id="read" onClick={read}>Read</button>
        {live && <div id="land" ref={landmark} data-label={wide?"B":"A"} style={{width:wide?"50vw":"25vw",height:35}}>{wide?"wide":"base"}</div>}
        <output>{echo}</output>
      </main>
    }`;
  const {run}=isolate(t,compileView('targets.jsx',{source}));
  const go=actions=>text(run(actions,['output']),'output');
  assert.equal(go([key('a')]),'same');
  const seq=[key('a'),click('#blur'),key('x'),click('#focus'),key('b'),click('#wide')];
  assert.equal(go([...seq,click('#read')]),'ab/true/true/wide/200/400/35/400/35/400/B');
  assert.equal(go([...seq,{type:'resize',width:460,height:460},click('#read')]),'ab/true/true/wide/200/230/35/230/35/230/B');
  assert.equal(go([...seq,click('#hide'),click('#read')]),'ab/false/false/wide/200/0/0/0/0/0/B');
});

test('TSX picture embeds candidates, switches source on state or viewport changes and skips unsupported codecs',native,t=>{
  const project=temp(t);
  const entry=join(project,'select.tsx');
  const art=fill=>'<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="100%" height="100%" fill="'+fill+'"/></svg>';
  const colors=['red','orange','blue','green'];
  for (const color of colors) writeFileSync(join(project,color+'.svg'),art(color));
  writeFileSync(entry,`import {useRef,useState} from 'react';
    export default function Selector() {
      const [alt,toggle]=useState(false);
      const [src,show]=useState("");
      const image=useRef<HTMLImageElement>(null);
      return <main>
        <picture>
          <source type="image/no-decoder" srcSet="skip.svg"/>
          <source media="(width &lt; 500px)" srcSet={alt?'red.svg 1x, orange.svg 2x':'orange.svg 1x, red.svg 2x'}/>
          <img ref={image} alt="icon" src={'blue.svg'} srcSet="nonexistent.svg 1x 2x, green.svg 2x" width={48} height={48}/>
        </picture>
        <button id="alt" onClick={()=>toggle(true)}>Toggle</button>
        <button id="show" onClick={()=>show(image.current?.currentSrc??"")}>Read</button>
        <output>{src}</output>
      </main>
    }`);
  const view=compileView(entry);
  assert.match(view.rust,/cx\.image_candidates/);
  assert.match(view.rust,/cx\.image_media/);
  const {run}=isolate(t,view);
  rmSync(project,{recursive:true,force:true});
  const current=(steps,scale=1)=>text(run([...steps,click('#show')],['output'],['--scale',String(scale)]),'output');
  const data=color=>'data:image/svg+xml;base64,'+Buffer.from(art(color)).toString('base64');
  const small={type:'resize',width:420,height:480};
  assert.equal(current([]),data('blue'));
  assert.equal(current([],2),data('green'));
  assert.equal(current([small]),data('orange'));
  assert.equal(current([small,click('#alt')]),data('red'));
  assert.equal(current([small,click('#alt')],2),data('orange'));
});

test('responsive candidates handle commas inside URLs and reject unbundled remote sources',async()=>{
  const {candidates}=await import('../view/images.mjs');
  assert.deepEqual(candidates(' ,a.png, data:image/png;base64,YWJj 1.5x, x 2x 3x,b 82w 40h, bad 0w, z 3x'),[
    {ref:'a.png',width:0,scale:1},{ref:'data:image/png;base64,YWJj',width:0,scale:1.5},
    {ref:'b',width:82,scale:1},{ref:'z',width:0,scale:3}
  ]);
  assert.throws(()=>compileView('remote.html',{source:'<img srcset="https://example.org/bad.png 2x">'}),/local compiled resource/);
});

test('density corrections and measured dimensions stay separate on source changes',native,t=>{
  const source=`import {useRef,useState} from 'react';
    export default function Card() {
      const image=useRef(null);
      const [small,set]=useState(false);
      const [result,report]=useState('');
      function measure() {
        const node=image.current;
        report([node.naturalWidth,node.naturalHeight,node.offsetWidth,node.offsetHeight].join('/'));
      }
      return <>
        <img width={64} ref={image} srcSet={small?'clay.svg 2x':'sea.svg 1x'} alt="Sample"/>
        <button id="toggle" onClick={()=>set(true)}>Change</button>
        <button id="read" onClick={measure}>Measure</button>
        <output>{result}</output>
      </>;
    }`;
  const {run}=isolate(t,compileView(fileURLToPath(new URL('./layout-fixtures/images.jsx',import.meta.url)),{source}));
  assert.equal(text(run([click('#read')],['output']),'output'),'80/40/64/32');
  assert.equal(text(run([click('#toggle'),click('#read')],['output']),'output'),'40/20/64/32');
});

test('native promises share FIFO microtasks, adopt thenables and suspend across timers',native,t=>{
  const view=compileView('promises.jsx',{source:`
    import {useState} from 'react';
    export default function Ledger(){
      const [log,set]=useState([]);
      const add=x=>set(previous=>[...previous,x]);
      function order(){
        setTimeout(()=>{add("timer");queueMicrotask(()=>add("nested"))},0);
        const p=new Promise((resolve,reject)=>{add("start");resolve(3);reject(42);throw 0});
        const q=p.then(n=>{add(n);return n+1}).then(add);
        window.queueMicrotask(()=>{add("middle");queueMicrotask(()=>add("tail"))});
        p.then(()=>add("same"));
        add(Promise.resolve(p)===p && p instanceof Promise && window.Promise===Promise);
        setTimeout(()=>add("last"),0);
      }
      function chaining(){
        const {promise,resolve,reject}=Promise.withResolvers();
        promise.then(v=>{throw new TypeError(v)}).catch(e=>{add(e.name);return e.message})
          .finally(()=>new Promise(f=>setTimeout(()=>{add("release");f()},4))).then(add);
        resolve({label:"slow",then(ok){setTimeout(()=>ok(this.label),5)}});
        reject("late");
        Promise.reject("kept").finally(()=>1).catch(add);
        Promise.resolve("discarded").finally(()=>Promise.reject("replaced")).catch(add);
        let cycle=Promise.resolve().then(()=>cycle);
        cycle.catch(e=>add(e instanceof TypeError));
      }
      return <main>
        <button id="order" onClick={order}>Run</button>
        <button id="chain" onClick={chaining}>Chain</button>
        <p id="log">{log.join("/")}</p>
      </main>
    }`});
  assert.match(view.rust,/cx\.new_promise\(/);
  const {run}=isolate(t,view);
  function log(id,ms=0){return text(run([click(id),wait(ms)],['#log']),'#log')}
  assert.equal(log('#order'),'start/true/3/middle/same/4/tail/timer/nested/last');
  assert.equal(log('#chain',3),'true/kept/replaced');
  assert.equal(log('#chain',7),'true/kept/replaced/TypeError');
  assert.equal(log('#chain',9),'true/kept/replaced/TypeError/release/slow');
});


test('native promises preserve iterable order, rejection values and first resolution',native,t=>{
  const view=compileView('batches.tsx',{source:`
    /// <reference lib="esnext" />
    import {useState} from 'react';
    export default function Reports(){
      const [status,set]=useState<Record<string,string>>({});
      const put=(key:string,value:unknown)=>set(x=>({...x,[key]:String(value)}));
      const batch=()=>{
        const a=new Promise(r=>setTimeout(()=>r("A"),8)), b=Promise.resolve("B");
        const slow=new Promise((_,r)=>setTimeout(()=>r("X"),4)), fast=Promise.reject("Y");
        Promise.all(new Set([a,b,b])).then(v=>put("order",v));
        Promise.all([slow,fast]).catch(e=>put("first",e));
        Promise.race([a,b]).then(v=>put("race",v));
        Promise.any([slow,a,fast]).then(v=>put("any",v));
        Promise.any([slow,fast]).catch(e=>put("errors",[e instanceof Error,e instanceof AggregateError,e.errors]));
        Promise.allSettled([a,slow,b]).then(items=>put("report",
          items.map(item=>item.status==='fulfilled'?item.value:item.reason)));
        Promise.all([]).then(v=>put("empty",v.length));
        Promise.any([]).catch(e=>put("none",e.errors.length));
        Promise.race([]).then(()=>put("never","bad"));
        Promise.try((n:number)=>{throw {n}},7).catch(e=>put("caught",e.n));
        Promise.resolve({then(ok:(value:string)=>void){ok("once");ok("twice");throw "late"}}).then(v=>put("lock",v));
        new Promise(()=>{throw "original"}).catch(e=>put("original",e));
      };
      return <main><button id="run" onClick={batch}>Run</button>
        <p id="out">{[status.order,status.first,status.race,status.any,status.errors,status.report,status.empty,
          status.none,status.never,status.caught,status.lock,status.original].join('|')}</p></main>;
    }`});
  const {run}=isolate(t,view);
  const state=ms=>text(run([click('#run'),wait(ms)],['#out']),'#out');
  assert.equal(state(0),'|Y|B||||0|0||7|once|original');
  assert.equal(state(4),'|Y|B||true,true,X,Y||0|0||7|once|original');
  assert.equal(state(8),'A,B|Y|B|A|true,true,X,Y|A,X,B|0|0||7|once|original');
});

test('async TSX handlers compile to Rust futures and resume in microtask order',native,t=>{
  const view=compileView('future.tsx',{source:`
  import {useState} from "react";
  type Row={label:string};
  const delay=<T,>(value:T,ms:number)=>new Promise<T>(ok=>setTimeout(()=>ok(value),ms));
  export default function Panel(){
    const [log,set]=useState<string[]>([]);
    const record=(x:string)=>set(v=>[...v,x]);
    const task=async function step(n:number):Promise<Row>{
      if(n>0)return step(n-1);
      return await delay({label:"done"},5)
    };
    async function enter(){
      record("start");
      try {
        const early=await "early";
        record(early);
        const {label}=await task(2);
        record(label);
        await Promise.reject({status:"closed"});
      } catch (error){
        const fault=error as {status:string};
        record((await delay(fault,3)).status);
        return "result";
      } finally {
        record(await delay("cleanup",2));
      }
    }
    return <button id="go" onClick={()=>{
      const p=enter();
      queueMicrotask(()=>record("queued"));
      setTimeout(()=>record("timer"),0);
      p.then(x=>record(x||"missing"));
      record(p instanceof Promise?"promise":"bad")
    }}>{log.join(",")}</button>
  }`});
  assert.match(view.rust,/cx\.start_async\(/);
  assert.match(view.rust,/async move/);
  assert.match(view.rust,/\.await\?/);
  const {run}=isolate(t,view);
  const at=ms=>text(run([click('#go'),wait(ms)],['#go']),'#go');
  const before='start,promise,early,queued,timer';
  assert.equal(at(0),before);
  assert.equal(at(5),before+',done');
  assert.equal(at(8),before+',done,closed');
  assert.equal(at(10),before+',done,closed,cleanup,result');
});


test('async JSX retains displaced operands, thrown objects and iteration state across collections',native,t=>{
  const view=compileView('frames.jsx',{source:`
    import {useState} from "react";
    const pause=(n=1)=>new Promise(ok=>setTimeout(()=>ok(n),n));
    async function guarded(throwing){
      try{
        const item={tag:throwing?"throw":"return"};
        if(throwing)throw item;
        return item;
      }finally{
        await pause()
      }
    }
    const make=label=>({label,async read(other){await pause();return this.label+other}});
    export default function Form(){
      const [out,set]=useState([]);
      const put=x=>set(a=>[...a,x]);
      async function change(){
        const items=[make("was")];
        const more=[{label:"first"}];
        const use=(v,x)=>v.label+x;
        setTimeout(()=>{items[0]=make("now");more.length=0;set(a=>a.slice())},0);
        const reading=items[0].read(await pause(2));
        put(await reading);
        const v=await guarded(false);put(v.tag);
        try {await guarded(true)}catch(reason){put(reason.tag)}
        const pending=[{label:"old"}];
        setTimeout(()=>{pending[0]={label:"new"};set(a=>a.slice())},0);
        put(use(...pending,await pause(3)));
        for await(const x of [Promise.resolve(1),pause(2),3]){
          try{
            if(x===2)continue;
            put(x);
          }finally{put(await pause(1)+10)}
        }
        const results=await Promise.all(["a","b","c"].map(async (label,i)=>{
          await pause(3-i);return label.toUpperCase()
        }));
        put(results.join(""));
      }
      return <button id="go" onClick={change}>{out.join("|")}</button>
    }`});
  const {run}=isolate(t,view);
  assert.equal(text(run([click('#go'),wait(40)],['#go']),'#go'),'was2|return|throw|old3|1|11|11|3|11|ABC');
});

test('async TSX cleanup cancels obsolete responses and separates overlapping calls',native,t=>{
  const view=compileView('search.tsx',{source:`
    import {useState,useEffect} from "react";
    type Match={term:string};
    async function query(term:string):Promise<Match>{
      return new Promise(done=>setTimeout(()=>done({term}),term==='first'?20:4));
    }
    export default function Search(){
      const [term,choose]=useState("first");
      const [answer,replace]=useState("working");
      useEffect(()=>{
        let live=true;
        const read=async ()=>{
          const response=await query(term);
          if(live)replace(response.term);
        };
        void read();
        return ()=>{live=false};
      },[term]);
      return <button id="switch" onClick={()=>choose("second")}>{answer}</button>
    }`});
  const {run}=isolate(t,view);
  const at=actions=>text(run(actions,['#switch']),'#switch');
  assert.equal(at([wait(20)]),'first');
  assert.equal(at([wait(2),click('#switch'),wait(3)]),'working');
  assert.equal(at([wait(2),click('#switch'),wait(4)]),'second');
  assert.equal(at([wait(2),click('#switch'),wait(30)]),'second');
});
