import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {WebDiagnostic} from '@ink/web-ir';
import {ts} from '@ink/web-syntax';
import {checkViewTypes, resolveViewSettings} from '../view/typecheck.mjs';

// Deliberately outside this package. Source resolution must not depend on
// a checkout's node_modules being an ancestor of the application.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ink-view-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = name => join(root, name);
  function write(name, body) {
    const file = path(name);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
    return file;
  }
  return {root, path, write};
}

function rejects(entry, options, pattern, code) {
  assert.throws(() => checkViewTypes(entry, options), err => {
    assert.ok(err instanceof WebDiagnostic, String(err));
    assert.equal(err.code, 'view-typecheck');
    assert.match(err.message, pattern);
    if (code !== undefined) assert.ok(err.location.diagnostics.some(d => d.tsCode === code), err.message);
    return true;
  });
}

test('external TSX checks React hooks, DOM, ReactDOM and imported TypeScript without writing', t => {
  const {write, root, path} = fixture(t);
  write('model.ts', 'export const initial: number = 1;');
  const file = write('main.tsx', [
    "import {useState} from 'react';",
    "import {createRoot} from 'react-dom/client';",
    "import {initial} from './model';",
    'function Counter() { const [n,set] = useState(initial);',
    '  return <button onClick={() => set(n + 1)}>{n}</button>; }',
    "createRoot(document.getElementById('app')!).render(<Counter/>);",
  ].join('\n'));
  const result = checkViewTypes(file);
  assert.equal(result.typescript, ts.version);
  assert.equal(result.files, 2);
  assert.equal(result.jsxRuntime, 'automatic');
  assert.equal(result.jsxImportSource, 'react');
  assert.equal(result.tsconfig, undefined);
  assert.deepEqual(readdirSync(root).sort(), ['main.tsx', 'model.ts']);
  assert.ok(!existsSync(path('node_modules')));
  write('model.ts', '\nexport const initial: number = "oops";');
  assert.throws(() => checkViewTypes(file), err => {
    assert.ok(err instanceof WebDiagnostic);
    assert.match(err.message, /model\.ts:2:14 TS2322/);
    assert.equal(err.location.filename, path('model.ts'));
    assert.equal(err.location.tsCode, 2322);
    assert.equal(err.location.line, 2);
    assert.equal(err.location.column, 14);
    return true;
  });
});

test('tsconfig extends, path mappings, declared globals and include/exclude use a real project', t => {
  const {write, path, root} = fixture(t);
  write('base.json', {compilerOptions: {
    strict: true, jsx: 'react-jsxdev', types: ['react', 'react-dom'],
    paths: {'@ui/*': ['./src/*']}, incremental: true, noCheck: true,
  }});
  write('tsconfig.json', {extends: './base.json', include: ['src'], exclude: ['src/excluded.ts']});
  write('src/environment.d.ts', 'declare const appLabel: string;');
  write('src/button.tsx', 'export const Button = ({label}: {label: string}) => <button>{label}</button>;');
  write('src/excluded.ts', 'const ignored: number = false;');
  const entry = write('src/main.tsx', "import {Button} from '@ui/button'; export const screen = <Button label={appLabel}/>;");
  const before = readdirSync(root, {recursive: true}).sort();
  const result = checkViewTypes(entry);
  assert.equal(result.jsxRuntime, 'automatic-dev');
  assert.equal(result.tsconfig, path('tsconfig.json'));
  assert.equal(result.files, 3);
  assert.deepEqual(readdirSync(root, {recursive: true}).sort(), before);
  write('src/also.ts', 'const neverImported: number = false;');
  rejects(entry, {}, /also\.ts:1:\d+ TS2322/, 2322);
});

test('solution references load source without prebuilding declarations or emitting files', t => {
  const {write, path, root} = fixture(t);
  write('tsconfig.json', {files: [], references: [{path: './ui'}, {path: './lib'}]});
  write('ui/tsconfig.json', {compilerOptions: {jsx: 'react-jsx', composite: true}, references: [{path: '../lib'}]});
  write('lib/tsconfig.json', {compilerOptions: {composite: true, rootDir: 'src', outDir: 'build'}});
  write('lib/src/count.ts', 'export const count = 4;');
  const entry = write('ui/index.tsx', "import {count} from '../lib/src/count'; export const view = <input size={count}/>;");
  const before = readdirSync(root, {recursive: true}).sort();
  const result = checkViewTypes(entry, {tsconfig: root});
  assert.equal(result.tsconfig, path('ui/tsconfig.json'));
  assert.deepEqual(readdirSync(root, {recursive: true}).sort(), before);
  write('lib/src/count.ts', 'export const count = "four";');
  rejects(entry, {tsconfig: root}, /index\.tsx:1:\d+ TS2322/, 2322);
});

test('runtime and factory selection is identical with and without type checking', t => {
  const {write} = fixture(t);
  const tsconfig = write('custom.json', {compilerOptions: {
    jsx: 'react', jsxFactory: 'R.createElement', jsxFragmentFactory: 'R.Fragment',
  }});
  const file = write('entry.tsx', "import * as R from 'react'; export const x = <><div/></>;");
  const settings = resolveViewSettings(file, {tsconfig});
  assert.equal(settings.jsxRuntime, 'classic');
  assert.equal(settings.jsxFactory, 'R.createElement');
  assert.equal(settings.jsxFragmentFactory, 'R.Fragment');
  assert.equal(settings.jsxImportSource, undefined);
  const {typescript, files, ...effective} = checkViewTypes(file, {tsconfig});
  assert.deepEqual(effective, settings);
  const automatic = checkViewTypes(file, {tsconfig, jsxRuntime: 'automatic-dev'});
  assert.equal(automatic.jsxFactory, undefined);
  assert.equal(automatic.jsxRuntime, 'automatic-dev');
  write('entry.tsx', 'export const invalid: string = 2;');
  assert.deepEqual(resolveViewSettings(file, {tsconfig}), settings);
  rejects(file, {tsconfig}, /TS2322/, 2322);
});

test('JSX can opt into JSDoc checking and the option can override a project default', t => {
  const {write} = fixture(t);
  const entry = write('main.jsx', '/** @type {number} */\nconst n = "bad";\nexport const screen = <b>{n}</b>;');
  assert.equal(checkViewTypes(entry).checkJs, false);
  rejects(entry, {checkJs: true}, /main\.jsx:2:\d+ TS2322/, 2322);
  write('tsconfig.json', {compilerOptions: {checkJs: true}, include: ['*.jsx']});
  rejects(entry, {}, /TS2322/, 2322);
  assert.equal(checkViewTypes(entry, {checkJs: false}).checkJs, false);
});

test('Preact resolves from the caller and checks props with the selected runtime', t => {
  const {write, path} = fixture(t);
  const file = write('main.tsx', "import {useState} from 'preact/hooks'; export const App = () => <div>{useState(2)[0]}</div>;");
  const options = {jsxImportSource: 'preact'};
  rejects(file, options, /preact/);
  mkdirSync(path('node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/preact', import.meta.url)), path('node_modules/preact'), 'junction');
  assert.equal(checkViewTypes(file, options).jsxImportSource, 'preact');
  write('main.tsx', "import {h, Fragment} from 'preact'; export const App = <><button/></>;");
  assert.equal(checkViewTypes(file, {jsxRuntime: 'classic', jsxFactory: 'h', jsxFragmentFactory: 'Fragment'}).jsxRuntime, 'classic');
  write('main.tsx', 'const App = (p: {count: number}) => <div>{p.count}</div>; export const ui = <App count="bad"/>;');
  rejects(file, options, /TS2322/, 2322);
});

test('project-local JSX declarations win over host React types', t => {
  const {write} = fixture(t);
  write('node_modules/react/package.json', {name: 'react', version: '1.0.0',
    exports: {'./jsx-runtime': {types: './jsx-runtime.d.ts'}}});
  write('node_modules/react/jsx-runtime.d.ts', 'export namespace JSX { interface Element {} interface IntrinsicElements { panel: { rows: number } } }');
  const file = write('ui.tsx', 'export const ui = <panel rows={3}/>;');
  checkViewTypes(file);
  write('ui.tsx', 'export const ui = <panel rows="wrong"/>;');
  rejects(file, {}, /TS2322/, 2322);
});

test('CSS side effects, CSS module exports, data URLs and JSON have distinct types', t => {
  const {write} = fixture(t);
  write('tsconfig.json', {compilerOptions: {strict: true, paths: {'@theme/*': ['./theme/*']}}});
  write('base.css', 'body { margin: 0 }');
  write('theme/app.module.css', '.button:hover, .active { color: green } .small-label { padding: 2px }');
  write('data.json', {size: 3});
  const extensions = ['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'woff', 'woff2', 'ttf', 'otf'];
  const urls = extensions.map(ext => {
    write('icon.' + ext, '');
    return `import url_${ext} from './icon.${ext}'; const asset_${ext}: string = url_${ext};`;
  });
  const body = [...urls, "import './base.css';", "import classes, {button} from '@theme/app.module.css';",
    "import * as theme from '@theme/app.module.css';", "import info from './data.json';",
    "const names: string[] = [classes.button, button, theme.active, classes['small-label']];",
    'export const ui = <input size={info.size} className={names.join(" ")}/>;'].join('\n');
  const file = write('ui.tsx', body);
  checkViewTypes(file);
  write('ui.tsx', body + '\nconst bad: number = url_svg; const nope: number = theme.button;');
  rejects(file, {}, /Type 'string' is not assignable to type 'number'/, 2322);
  write('ui.tsx', "import info from './data.json'; export const size = info.unknown;");
  rejects(file, {}, /Property 'unknown'/, 2339);
});

test('missing side effects, styles, assets and imports are never covered by virtual wildcards', t => {
  const {write} = fixture(t);
  write('tsconfig.json', {include: ['src']});
  write('src/local.d.ts', "declare module '*.svg' { const value: string; export default value; }");
  const file = write('src/file.tsx', "import './absent.css';\nimport image from './absent.svg';\nimport {bad} from './absent';");
  assert.throws(() => checkViewTypes(file), error => {
    assert.ok(error instanceof WebDiagnostic);
    for (const name of ['absent.css', 'absent.svg', "'./absent'"]) assert.ok(error.message.includes(name), error.message);
    return true;
  });
  const js = write('empty.jsx', "import './no-style.module.css'; export const ui = <b/>;");
  rejects(js, {}, /no-style\.module\.css/);
});

test('invalid configuration, syntax and missing entries produce source diagnostics', t => {
  const {write, path} = fixture(t);
  const entry = write('main.tsx', 'export const ui = <span>;');
  rejects(entry, {}, /main\.tsx:1:\d+ TS/);
  rejects(entry, {tsconfig: path('absent.json')}, /absent.json.*TS5083/, 5083);
  write('tsconfig.json', '{ "compilerOptions": { "strict": } }');
  rejects(entry, {}, /tsconfig\.json:1:\d+ TS/);
  write('tsconfig.json', {compilerOptions: {jsx: 'invalid'}});
  rejects(entry, {}, /TS6046/, 6046);
  write('tsconfig.json', {});
  write('main.tsx', 'export const ui = <span/>;');
  rejects(path('absent.tsx'), {}, /absent\.tsx/, 6053);
});

test('an unsaved entry participates in include globs and overrides just its own file', t => {
  const {write, path} = fixture(t);
  const entry = path('src/new.tsx');
  write('tsconfig.json', {include: ['src/**/*.tsx'], compilerOptions: {jsx: 'react-jsxdev'}});
  write('src/greeting.ts', "export const greeting = 'Ciao';");
  const source = "import {greeting} from './greeting'; export const title = <h1>{greeting}</h1>;";
  assert.equal(resolveViewSettings(entry, {source}).jsxRuntime, 'automatic-dev');
  assert.equal(checkViewTypes(entry, {source}).files, 2);
  assert.ok(!existsSync(entry));
  rejects(entry, {source: 'const s: string = 1;'}, /new\.tsx:1:7 TS2322/, 2322);
  write('src/new.tsx', 'const bad: boolean = 1;');
  checkViewTypes(entry, {source});
  checkViewTypes(entry, {source: ''});
  rejects(entry, {}, /new\.tsx:1:7 TS2322/, 2322);
});

test('older path configurations resolve and explicit conflicting runtime options fail early', t => {
  const {write} = fixture(t);
  write('tsconfig.json', {compilerOptions: {
    baseUrl: '.', paths: {'app/*': ['src/*']}, moduleResolution: 'node', jsx: 'react-jsx',
  }});
  write('src/heading.ts', "export const heading = 'Welcome';");
  const file = write('src/title.tsx', "import {heading} from 'app/heading'; export const title = <h2>{heading}</h2>;");
  assert.equal(checkViewTypes(file).files, 2);
  for (const options of [
    {jsxRuntime: 'unknown'}, {jsxRuntime: 'classic', jsxImportSource: 'react'},
    {jsxRuntime: 'automatic', jsxFactory: 'create'}, {jsxFactory: 'not a name'},
    {checkJs: 'false'}, {tsconfig: {}}, {source: Buffer.from('hi')},
  ]) assert.throws(() => resolveViewSettings(file, options), WebDiagnostic);
});
