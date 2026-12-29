import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {digest} from '@ink/web-ir';
import {ts} from '@ink/web-syntax';
import {loadProject, emitProjectInk, checkProjectInk, compileInk} from '../index.mjs';

const automatic = {jsxRuntime: 'automatic', jsxImportSource: './runtime'};
const panel = [
  'export function render() {',
  '  const n:number = 15;',
  '  return <><box amount={n}/><box amount={20}/></>;',
  '}',
].join('\n');
const runtime = [
  'export const Fragment = 5;',
  'export function jsx(tag: string, props: {amount:number}) { return props.amount + 1; }',
  'export function jsxs(tag: number, props: {children: number[]}) {',
  '  return tag + props.children[0] + props.children[1];',
  '}',
].join('\n');
const dev = 'export const Fragment=5;export function jsxDEV(tag,props,key,multi,site,self){return site.lineNumber;}';

function fixture(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ink-linked-jsx-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  function write(name, source) {
    const file = join(dir, name);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, source);
    return file;
  }
  for (const [name, source] of Object.entries(files)) write(name, source);
  return {dir, write, load: (options, file = 'panel.tsx') => loadProject(join(dir, file), options)};
}
const entry = graph => graph.modules.find(m => m.filename === graph.entry);
const fails = (code, message) => e => e.code === code && (!message || message.test(e.message));

test('capture follows emitted helpers, retains original source and reproduces the map without files', t => {
  const source = 'import type {Missing} from "./types";\n' + panel;
  const {dir, load, write} = fixture(t, {'panel.tsx': source, 'runtime/jsx-runtime.ts': runtime});
  const graph = load(automatic);
  assert.equal(graph.identity, load(automatic).identity);
  assert.equal(entry(graph).unit.source, source);
  assert.equal(graph.source_bytes, Buffer.byteLength(source + runtime));
  assert.deepEqual(entry(graph).imports, [{specifier: './runtime/jsx-runtime',
    filename: join(dir, 'runtime/jsx-runtime.ts'), cyclic: false}]);
  assert.equal(graph.resolution.jsx.typescript_version, ts.version);
  assert.equal(graph.modules.length, 2);
  assert.ok(!graph.resolution.probes.some(p => p.filename.includes('/types.')));
  write('runtime/jsx-runtime.ts', runtime.replace('+ 1;', '+ 2;'));
  assert.notEqual(graph.identity, load(automatic).identity);
  rmSync(dir, {recursive: true});
  const emitted = emitProjectInk(JSON.parse(JSON.stringify(graph)));
  const js = emitted.intermediates.find(i => i.filename === graph.entry);
  assert.equal(js.unit_identity, entry(graph).transformation.unit_identity);
  assert.equal(createHash('sha256').update(js.source_map).digest('hex'), entry(graph).transformation.source_map_sha256);
  const map = JSON.parse(js.source_map);
  assert.deepEqual(map.sources, ['panel.tsx']);
  assert.deepEqual(map.sourcesContent, [source]);
  assert.ok(map.mappings.length);
  assert.match(js.source, /jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs/);
  assert.equal(js.transform.typecheck.status, 'not-performed');
  assert.equal(emitted.linkage.imports.length, 3);
  assert.equal(emitted.linkage.modules.length, 2);
  assert.equal(emitted.frontend.input_project, graph.identity);
  assert.equal(emitted.exports[0].source, 'render');
});

test('developer emit uses the source import base, real filename and line numbers', t => {
  const source = '/** @jsxRuntime automatic */\n/** @jsxImportSource ./alt */\n' + panel;
  const {load} = fixture(t, {'panel.tsx': source, 'alt/jsx-dev-runtime.js': dev, 'alt/jsx-runtime.ts': runtime});
  const production = load({jsxRuntime: 'automatic'});
  const graph = load({jsxRuntime: 'automatic-dev', jsxImportSource: './unused'});
  assert.notEqual(graph.identity, production.identity);
  assert.equal(entry(graph).imports[0].specifier, './alt/jsx-dev-runtime');
  const emitted = emitProjectInk(graph);
  const js = emitted.intermediates.find(i => i.filename === graph.entry);
  assert.equal(js.transform.jsx.effective_import_source, './alt');
  assert.equal(js.transform.jsx.requested_import_source, './unused');
  assert.equal(js.transform.compiler_options.jsx, ts.JsxEmit.ReactJSXDev);
  assert.ok(js.source.includes(JSON.stringify(graph.entry)));
  assert.match(js.source, /jsxDEV as _jsxDEV/);
  assert.match(js.source, /lineNumber: 5/);
  assert.equal(emitted.linkage.imports.length, 2);
  assert.equal(emitProjectInk(production).linkage.imports.length, 3);
});

test('classic JSX stays explicit and honors qualified factory and fragment directives', t => {
  const code = 'import * as UI from "./classic.js";export function render(){return <><box/></>}';
  const {load, write} = fixture(t, {'panel.jsx': code, 'classic.js': 'export const Seq=5;export function make(tag,props){return tag;}'});
  const classic = {jsxFactory: 'UI.make', jsxFragmentFactory: 'UI.Seq'};
  const old = load({}, 'panel.jsx');
  assert.throws(() => emitProjectInk(old), fails('jsx-configuration'));
  assert.throws(() => emitProjectInk(old, automatic), fails('jsx-configuration'));
  assert.match(emitProjectInk(old, classic).intermediates[0].source, /UI.make\(UI.Seq/);
  assert.match(emitProjectInk(load(classic, 'panel.jsx')).intermediates[0].source, /UI.make\(UI.Seq/);
  write('panel.jsx', '/** @jsxRuntime classic */\n/** @jsx UI.make */\n/** @jsxFrag UI.Seq */\n' + code);
  const graph = load(automatic, 'panel.jsx');
  assert.deepEqual(entry(graph).imports.map(q => q.specifier), ['./classic.js']);
  assert.match(emitProjectInk(graph).intermediates[0].source, /UI.make\(UI.Seq/);
});

test('JSX settings cannot silently fall back to an ambient package or change after capture', t => {
  const {load, write} = fixture(t, {'panel.tsx': panel, 'runtime/jsx-runtime.ts': runtime});
  for (const config of [{jsxRuntime: 'automatic'}, {jsxRuntime: 'unspecified'}, {jsxRuntime: null},
    {...automatic, jsxImportSource: ''}, {...automatic, jsxFactory: 'a.b'}, {jsxFactory: 'a()'},
    {...automatic, jsxRuntime: 'classic'}])
    assert.throws(() => load(config), fails('jsx-configuration'));
  const graph = load(automatic);
  for (const options of [{jsxImportSource:'./other'}, {jsxRuntime:'automatic-dev'}, {jsxFactory:'a.b'}])
    assert.throws(() => emitProjectInk(graph, options), fails('jsx-configuration'));
  entry(graph).transformation.source_map_sha256 = '0'.repeat(64);
  assert.throws(() => emitProjectInk(graph), fails('module-identity'));
  const {identity, ...payload} = graph;
  assert.throws(() => emitProjectInk({...payload, identity: digest(payload)}), fails('module-identity'));
  for (const pre of ['/** @jsxRuntime odd */', '/** @jsx h */',
    '/** @jsxImportSource ./a */\n/** @jsxImportSource ./b */',
    '/** @jsxRuntime automatic */\n/** @jsxRuntime classic */']) {
    write('panel.tsx', pre + '\n' + panel);
    assert.throws(() => load(automatic), fails('jsx-configuration'));
  }
  write('panel.tsx', 'const note="@jsxImportSource ./runtime";\n' + panel);
  assert.throws(() => load({jsxRuntime: 'automatic'}), fails('jsx-configuration'));
});

test('generated requests obey package conditions and include TypeScript’s fallback factory', t => {
  const {dir, load} = fixture(t, {
    'panel.tsx': 'export function render(){const p={n:1};return <><a/><b {...p} key="chosen"/></>;}',
    'node_modules/widget/package.json': JSON.stringify({type:'module',exports:{
      '.':'./main.js', './jsx-runtime':{browser:'./browser.js', default:'./server.js'},
    }}),
    'node_modules/widget/main.js': 'export function createElement(tag,p){return p.n;}',
    'node_modules/widget/browser.js': 'export const Fragment=0; export function jsx(){return 2;} export function jsxs(){return 3;}',
    'node_modules/widget/server.js': 'throw "do not run me";',
  });
  const options = {jsxImportSource:'widget', conditions:['import','browser']};
  const graph = load(options);
  assert.deepEqual(entry(graph).imports.map(x => x.specifier).sort(), ['widget','widget/jsx-runtime']);
  assert.ok(graph.modules.some(m => m.filename === join(dir, 'node_modules/widget/browser.js')));
  assert.ok(graph.resolution.metadata.some(m => m.filename === join(dir, 'node_modules/widget/package.json')));
  assert.match(emitProjectInk(graph).intermediates[0].source, /createElement as _createElement/);
  const other = load({...options, conditions:['import']});
  assert.notEqual(graph.identity, other.identity);
  assert.ok(other.modules.some(m => m.filename.endsWith('server.js')));
  assert.throws(() => emitProjectInk(other), fails('module-export', /Missing/));
});

test('ordinary and generated imports share one module, with captured cycles and no source execution', t => {
  const {load} = fixture(t, {
    'panel.tsx': 'import {bonus} from "./runtime/jsx-runtime"; export function helper(){return 4;} export function render(){return <x/>+bonus;}',
    'runtime/jsx-runtime.js': 'import {helper} from "../panel.tsx";export const bonus=1;export function jsx(){return helper();}',
  });
  const graph = load(automatic);
  assert.equal(graph.modules.length,2);
  assert.ok(graph.modules.find(m => m.unit.dialect === 'javascript').imports[0].cyclic);
  const output = emitProjectInk(graph);
  assert.equal(output.linkage.modules.length,2);
  assert.equal(output.linkage.imports.length,3);
});

test('missing files and missing or ambiguous runtime exports fail instead of synthesizing bindings', t => {
  const {load,write} = fixture(t, {'panel.tsx': 'export function render(){return <x/>;}'});
  assert.throws(() => load(automatic), fails('project-resolution'));
  write('runtime/jsx-runtime.js', 'export const other=0;');
  assert.throws(() => emitProjectInk(load(automatic)), fails('module-export', /Missing exported binding: jsx/));
  write('runtime/a.js', 'export function jsx(){return 1;}');
  write('runtime/b.js', 'export function jsx(){return 2;}');
  write('runtime/jsx-runtime.js', 'export * from "./a.js";export * from "./b.js";');
  assert.throws(() => emitProjectInk(load(automatic)), fails('module-export', /Ambiguous exported binding: jsx/));
  write('runtime/jsx-runtime.js', 'module.exports = {};');
  assert.throws(() => load(automatic), fails('project-commonjs'));
});

test('generated runtime imports respect traversal budgets and isolated TypeScript exclusions', t => {
  const {load,write} = fixture(t, {'panel.tsx':panel,'runtime/jsx-runtime.ts':runtime});
  for (const caps of [{maxModules:1},{maxBytes:Buffer.byteLength(panel)}])
    assert.throws(() => load({...automatic,...caps}), fails('project-budget'));
  assert.throws(() => load({...automatic,maxResolutionSteps:1}), fails('project-resolution-budget'));
  for (const pre of ['declare const enum NeedTypes { A }','import x = require("./other");','export = 1;']) {
    write('panel.tsx', pre + '\n' + panel);
    assert.throws(() => load(automatic), fails('typescript-context'));
  }
  write('panel.tsx','export function plain(){return 1;}');
  assert.equal(load(automatic).modules.length, 1);
});

// The real compiler produces large ABI files. Opt in on machines with the
// pinned Ink toolchain and Cargo available, independently of the fast suite.
test('a local TSX runtime computes a fragment result in the compiled Rust machine',
  {skip: process.env.INK_WEB_RUST_TEST !== '1', timeout: 360_000}, t => {
    const compiler = process.env.INK_COMPILER ?? process.env.INK;
    assert.ok(compiler, 'set INK_COMPILER to the Ink compiler executable');
    const {dir,load} = fixture(t, {'panel.tsx':panel,'runtime/jsx-runtime.ts':runtime});
    const graph = load(automatic);
    const checked = checkProjectInk(graph, {
      compiler, output: join(dir,'checked'), entries:['render'], timeoutMs:120_000,
    });
    assert.equal(checked.receipt.input_project,graph.identity);
    assert.equal(checked.receipt.module_linkage.imports.length,3);
    const intermediate = checked.receipt.intermediates.find(i =>
      i.unit_identity === entry(graph).transformation.unit_identity);
    const map = JSON.parse(readFileSync(join(checked.output,intermediate.path),'utf8')).source_map;
    assert.deepEqual(JSON.parse(map).sourcesContent,[panel]);
    const rust = compileInk(checked,{target:'rust', timeoutMs:120_000});
    const target = join(dir,'target');
    execFileSync('cargo',['build','--jobs','1','--bin','compiled-state','--message-format=short'],{
      cwd: rust.destination, timeout:180_000, stdio:'pipe', maxBuffer:16_000_000,
      env:{...process.env,CARGO_TARGET_DIR:target,CARGO_PROFILE_DEV_DEBUG:'0',CARGO_INCREMENTAL:'0'},
    });
    const binary = join(target,'debug',process.platform === 'win32' ? 'compiled-state.exe' : 'compiled-state');
    const script = join(dir,'invoke.json');
    function run(pure,...args) {
      writeFileSync(script,JSON.stringify([{pure,args}]));
      const [value] = JSON.parse(execFileSync(binary,[script],{encoding:'utf8',timeout:20_000,maxBuffer:8_000_000}));
      assert.equal(value.host_error,undefined);
      return value;
    }
    const ready = run('web_advance',run('web_start'),25_000);
    assert.equal(run('web_observe',ready).status,1);
    const method = checked.receipt.exports.find(row=>row.source==='render');
    const invoked = run('web_invoke',ready,method.key,[]);
    const observation = run('web_observe',run('web_advance',invoked,25_000));
    assert.equal(observation.status,1);
    assert.equal(observation.failure,0);
    assert.equal(observation.value.kind,3);
    // Fragment is 5 and jsx adds one to each of the two supplied amounts.
    assert.equal(observation.value.number,42);
  });
