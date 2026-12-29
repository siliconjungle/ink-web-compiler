# Ink web compiler

Compile a JSX, TSX or HTML view and its CSS to a standalone Rust application.
The build emits Rust functions for components, state updates and input handlers,
native node constructors for markup, and typed Stylo rules for styles. The
executable draws a desktop window or a PNG. It runs without Node, a JavaScript
engine, a browser or a WebView.

## Run the trail guide

Install Node 22 or newer, Git and Rust with Cargo. In this checkout run

```sh
npm ci --ignore-scripts
node cli.mjs check-view examples/atlas/App.tsx
node cli.mjs open examples/atlas/App.tsx --title Waymark --width 1180 --height 820
```

To keep an independent Cargo project, use a fresh output directory.

```sh
node cli.mjs build examples/atlas/App.tsx --title Waymark --mode view --target rust -o waymark
cd waymark
cargo build --locked --release
./target/release/ink-view --width 1180 --height 820 -o guide.png --inspect '#trail'
```

See [native views](docs/native-views.md) for JSX configuration, the Rust
output, HTML, input replay, API examples and current limits. See
[compiled CSS](docs/compiled-styles.md) for the supported grammar and paint
behavior. The native target implements a growing subset of the web platform.
Build and run trusted source projects only.

## Other Ink targets

The package also captures and re-emits source and supports the scalar, typed
and machine code paths through an external Ink executable. Pass its path to
`checkInk` explicitly.

```js
import {raise, checkInk, compileInk} from '@ink/web-compiler';

const unit = raise('export function answer(){return 6 * 7}', {
  dialect: 'javascript',
});
const admitted = checkInk(unit, {
  compiler: '/absolute/path/to/ink',
  output: '/absolute/path/to/fresh-output',
  mode: 'scalar',
});
const result = compileInk(admitted, {target: 'javascript'});
```

`scalar` is a closed numeric/Boolean subset. The default `machine` mode uses
ordinary Ink libraries for a larger strict synchronous JavaScript subset.
`loadProject` and `checkProjectInk` handle supported static module graphs.
The machine path supports [linked JSX runtimes](docs/linked-jsx.md). Use
`compileView` for project type checking and native UI code generation.
Generic Ink lowerings emit JavaScript or Rust. Wasm acceptance has a separate
validation path through Rust-generated Wasm.

Explicit `libraryCalls: true` or `libraryGlobals: ['name']` options enable a
resumable ordinary-library call protocol for machine/project admission. These
options provide configuration, not an implementation of the named function.
An ordinary Ink embedding registers functions, exposes configured globals and
handles requests/replies/callbacks while retaining one shared mutable state.
Application library names have no special compiler semantics.

CSS selector units use `context: 'selectorList'` and `mode: 'selector'`.
`selectorNamespaces` maps explicit prefixes to URIs; `selectorBudget` controls
the ordinary matcher admission estimate. Full stylesheet units use
`mode: 'stylesheet-candidates'`, with `stylesheetNamespaces` and
`stylesheetBudget`. The CLI accepts the same mode names. Stylesheet candidates
preserve raw declarations and layer metadata; property validity, shorthand
expansion and computed-value resolution are outside the candidate mode.
These functions supply ordinary Ink data for embeddings. The native view
target has its own CSS lowering and rendering path.

`raise(source, {dialect: 'css', context: 'componentValues'})` captures lexical
component data for `mode: 'component-values'`. `mode: 'custom-properties'` takes
a stylesheet, `stylesheetNamespaces`, `stylesheetBudget` and optional
`inlineStyle` captured with `context: 'declarationList'`. It emits ordinary
unregistered custom-property resolution over an owned tree and already computed
parent values, with explicit current/legacy profiles and limits. The CLI uses
the same mode names; `--inline-style PATH` supplies its separate declaration
list. These functions require an Ink embedding to supply the tree/environment.
Registered properties, complete CSS grammar/recovery, general longhand/shorthand grammar,
ordinary computed styles and painting are outside this embedding mode.

The same operations are available directly as `raiseComponentValues`,
`emitComponentValuesInk` and `emitCustomPropertiesInk`. `lower(unit, 'css')`
preserves a component capture's original text, including comments and escapes;
`lowerComponentValues(tokens, options)` separately emits computed semantic token
streams, preserving token boundaries through the shared ordinary CSS kernel.
Component capture supports `profile: 'current'` or `legacy-characters`; these
character profiles are separate from the runtime variable-substitution profiles.
Canonical property-specific CSSOM formatting, comment preservation and full
grammar/recovery remain open.

Compilation is synchronous. The process timeout defaults to 60 seconds;
`timeoutMs` explicitly controls it for larger builds. The CLI equivalent is
`--timeout-ms MILLISECONDS` on `check-ink` or `build`. Small JavaScript outputs
remain single modules. Oversized supported ABI-v2 outputs are automatically
packaged into `program.mjs` and an adjacent content-addressed JSON metadata file.
Distribute both files. `result.javascript_artifacts` records their hashes and
the checked inverse reconstruction of the original emitted bytes. Each file
must fit the JavaScript engine's size limit; unsupported metadata is rejected.
The admission's retention policy records required outputs and completed derived
plans that may be retired separately.

Admission receipts bind source/compiler/core identities and structural/type/
effect checks. They do not establish source equivalence. Selected cross-target
execution checks and proof/database laws have separate acceptance gates.

CSS `math` mode emits typed ordinary calculation-tree programs. Capture with
`raiseMath(source, {percentageBasis: 'length'})`, then pass the unit to
`checkInk` with `mode: 'math'`. The CLI accepts `--percentage-basis length`
when the host declares that context.
The emitted `data` export contains signed-magnitude dimension exponents and
percentage hints. This mode captures syntax/types; numeric evaluation and
production computed-value integration remain open.

## JavaScript functions with arguments

A typed entry compiles a synchronous JavaScript function and its statically
resolved helpers into ordinary Ink. Primitive, dense homogeneous list, record
and lexical input types form a call contract. A separate discovery API suggests
possible signatures. Review them before replacing application functions.

```js
import {raise, emitTypedInk, discoverTypedInk, checkInk, compileInk} from '@ink/web-compiler';
import {bindTypedInk} from '@ink/web-compiler/typed';
import {pathToFileURL} from 'node:url';

const unit = raise('export function scale(point,k=2){return point.map(x=>x*k)}');
const entries = [{source:'scale', types:['number[]','number']}];
const raised = emitTypedInk(unit,{entries});
const admitted = checkInk(unit,{mode:'typed',entries,
  compiler:process.env.INK,output:'fresh-output'});
const built = compileInk(admitted,{target:'javascript'});
const module = await import(pathToFileURL(built.destination));
const api = bindTypedInk(module.functions, admitted.receipt.exports);
console.log(api.scale([1,2])); // [2,4]
```

Use `--mode typed --signatures entries.json` with the existing ink-source,
check-ink or build commands. The JSON file contains the entries array above.
Use `start` to disambiguate nested functions and `environment` to name captured
inputs. The bridge takes these values as its third argument and samples them on
each call. Optional primitive arguments use a distinct presence flag.
Record spellings preserve key order, for example `{x:number,y:number}`.
Use `number[3]` for a fixed width and `number[]` for a variable length.
This interface is for plain value data. Identity-sensitive application code,
getters, missing fields and implicit user conversions require other semantics.

`discoverTypedInk(unit)` reports per-function candidates and diagnostics.
`node typed/coverage.mjs REPOSITORY REVISION [DIRECTORY] --whole` audits an
immutable source tree one file at a time without executing the project.
Candidate emission, admission, execution and equivalence are separate checks.

## Standalone JavaScript input

Pass the same Ink compiler to the input driver and to the output build.

```sh
node javascript-input.mjs source.js --compiler "$INK" --target ink -o build/source.ink
"$INK" build build/source.ink --target javascript -o build/compiled.mjs
node javascript-input.mjs source.js --compiler "$INK" --target javascript -o build/api.mjs
```

The first two commands produce the normal Ink JavaScript module. The last
command combines input and output in one step and adds named ESM exports for
typed functions. Move the output and its sibling `ink-deps-*` directory
together. The compiler checks the generated Ink before publication. No
application JavaScript executes during source conversion.

Automatic mode infers restricted domains for function-only modules. Numeric
arguments are the default. The JSON result reports domains, inferred status,
mode and exported names. Keep the output inside those domains, or select
`--mode machine` for supported strict JavaScript module semantics and the
resumable state interface. The automatic path falls back to that interface
for dynamic initialization. Target callers must check the selected mode.
Use `--mode typed` to require a typed result or `--signatures entries.json`
to specify exact typed functions. JavaScript object identity, prototypes and
unrestricted built-ins remain outside the typed value domain. The full language,
host APIs and general source equivalence remain open.

Install this development library from `git+https://github.com/siliconjungle/ink-web-compiler.git`. Internal dependencies use full Git commit pins. An npm registry release and complete web-platform support are not implied.
