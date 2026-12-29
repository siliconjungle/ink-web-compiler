# Native views

Use `view` to compile a trusted local application into a Cargo project. Run
`node cli.mjs --help` from this checkout or use `ink-web` after installation.
The build host needs Node 22 or later, npm, Git and a recent stable Rust
toolchain with Cargo. Install the platform's native build tools and window
system libraries. The first build downloads the pinned Rust dependencies and
compiles the layout and raster libraries. Subsequent previews share a cache.

## From TSX to an executable

```sh
npm ci --ignore-scripts
node cli.mjs check-view examples/atlas/App.tsx
node cli.mjs rust-source examples/atlas/App.tsx -o /tmp/guide.rs
node cli.mjs build examples/atlas/App.tsx --title Waymark --mode view --target rust -o waymark
cd waymark
cargo build --locked --release
./target/release/ink-view --width 1180 --height 820
```

The output directory must be new. The generated program is in
`src/generated.rs`, alongside the native library, `Cargo.toml`, `Cargo.lock`
and the vendored selector constructor. The `ink-view.json` receipt records
the source and asset hashes, component locations, style counts and the
generated source hash. Distribute the executable for the target OS and CPU
with the appropriate license notices. System fonts affect line breaks and
metrics. The sample keeps saved trails in memory.

For headless builds of the exported project, omit the window feature and
request a capture or inspection.

```sh
cargo build --locked --release --no-default-features
./target/release/ink-view --width 390 --height 844 -o mobile.png --inspect '#trail'
```

The compiler also accepts HTML files with local stylesheets, embedded
`<style>` elements, supported inline styles, images and inline SVG. A CSS
entry creates a document with that author sheet and an empty body. Use
`@import` or `<link rel="stylesheet">` with local files where supported.
Static resources become part of the generated program.

## Preview and replay

From the compiler checkout, run

```sh
node cli.mjs open examples/atlas/App.tsx --width 1180 --height 820
node cli.mjs render examples/atlas/App.tsx -o first.png --width 1180 --height 820 --inspect '#trail'
```

`render` writes the PNG and prints a JSON report. `--scale` controls the
number of device pixels per CSS pixel. `--dark` switches the preferred color
scheme. `--transparent` preserves the background alpha. `--target-dir` or
`CARGO_TARGET_DIR` chooses a writable Cargo cache. `--release` requests an
optimized binary. `--offline` asks Cargo to use already fetched dependencies.

Save an array of input events as `steps.json`.

```json
[
  {"type": "clickAt", "x": 863, "y": 466},
  {"type": "click", "selector": "#save"},
  {"type": "click", "selector": "#mi"}
]
```

```sh
node cli.mjs render examples/atlas/App.tsx -o saved.png --width 1180 --height 820 \
  --actions steps.json --inspect '#trail' --inspect '#save' --inspect '#distance'
```

The report includes “Ember Ridge”, “Saved” and “7.3 mi”. For a compiled
binary use repeated `--action` JSON arguments. Inspection returns text and
viewport rectangles for matching elements. Actions include focus, blur,
key, keyDown, keyUp, paste, move, pointerDown, pointerUp, click, clickAt,
wheel, resize and wait. Headless time advances explicitly with
`{"type":"wait","ms":250}`. See [Action](../native/src/lib.rs) for the
exact event fields and [native tests](../test/native-view.test.mjs) for
examples of keyboard and pointer input.

## Compilation stages

1. The Ink web front ends raise validated source units. TypeScript resolves
   the reachable modules and checks the project using the nearest
   `tsconfig.json` or `--tsconfig FILE`. Add `--check-js` for JavaScript and
   JSX type checks. A TSX error reports the file, line, column and TS code.
2. The [generator](../view/generate.mjs) lowers functions, closures, module
   bindings, control flow, JSX elements and event handlers into Rust. It
   compiles initializers without executing the application in Node. A
   captured HTML document produces native node constructors at build time.
3. [Compiled CSS](compiled-styles.md) produces typed Stylo declarations,
   selectors and conditions. The Rust host evaluates live media conditions,
   variable bindings and supported numeric style expressions. Where a value
   can only be known at runtime, typed declarations can use a CSSOM update
   for that property. Unbounded style objects may need a dynamic style block.
4. Cargo compiles the functions and host together. [Blitz](https://github.com/DioxusLabs/blitz)
   supplies the document, style integration and paint pipeline. Stylo
   computes styles, Taffy lays out boxes, Parley shapes text, and Vello CPU
   via AnyRender paints pixels. The desktop window and the PNG path use the
   same application. No page, JS bundle, browser, Node process or React
   library is loaded by the executable.

The native target is a direct backend of the Ink web compiler. It uses
Rust functions and runtime helpers for dynamic values, closures and state.
The separate `machine` and `scalar` targets still use the Ink CLI and their
own admission rules.

## Source model

Export a default component, export `App` or supply `--entry NAME`. A
supported `createRoot(document.getElementById('app'))` followed by
`root.render(...)` creates one explicit mount. Otherwise rendered children
are placed directly under the body. Project modules may import local CSS,
`.module.css` class names, local images and fonts. JSX text and attributes
use the [JSX grammar](https://github.com/react/jsx/blob/main/spec.emu).
TypeScript [JSX options](https://www.typescriptlang.org/docs/handbook/jsx.html)
apply at build time.

- The default automatic mode maps supported React and Preact helpers to
  Rust. A custom `--jsx-import-source` may provide local `jsx-runtime` and
  `jsx-dev-runtime` modules within the supported source language. Choose
  `--jsx-runtime automatic-dev` for the development helper signature.
- `--jsx-runtime classic` accepts `--jsx-factory h` and
  `--jsx-fragment Fragment`, including qualified names. The selected
  functions are compiled alongside the application.
- Components can use fragments, props, spreads, children, keyed lists,
  destructuring, state, reducer, refs, memo, callback, context and effect
  hooks. The native tests cover class constructors, fields, bound handlers,
  lifecycle updates, effects and timer cleanup, live module bindings,
  exceptions and cancellation.
- Async functions, methods and handlers compile to Rust `async` blocks.
  The first poll runs immediately. Each [await](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#await)
  resumes as a promise reaction on the same per-view FIFO as
  [queueMicrotask](https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#microtask-queuing),
  before the next timer. Replay with `wait` advances the same virtual clock
  used by timers. This includes callbacks that overlap several frames,
  return promises, or suspend inside `try`, `catch` and `finally`.
- [Promise](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-promise-objects)
  supports the constructor, thenable adoption, `then`, `catch`, `finally`,
  `resolve`, `reject`, `all`, `race`, `any`, `allSettled`, `withResolvers` and
  `try`. TypeScript must include the corresponding library declarations.
  `for await…of` accepts the implemented synchronous iterables of values
  or promises. Custom async iterators, generators, top-level await, network
  requests and host unhandled-rejection events are outside this implementation.
- [Children](https://react.dev/reference/react/Children) operations traverse
  nested lists while treating fragments and components as single leaves.
  Mapping and cloning track element identity separately from props. Both
  context consumers and the context hook use the nearest provider.
  [Imperative handles](https://react.dev/reference/react/useImperativeHandle)
  can expose compiled methods through an object or a callback ref. The
  compiler links these helpers directly into Rust. Commit phases are
  synchronous. Insertion effects run before new refs are attached, then
  layout effects and imperative handles are set up in child-first order,
  followed by passive effects. Callback refs can return a cleanup function.
- Native element refs retain identity across renders. Use `focus()` and
  `blur()` to request keyboard focus changes, or read `value`, `checked`,
  `dataset`, `textContent` and `isConnected`. Layout effects can read a
  [bounding rectangle](https://developer.mozilla.org/en-US/docs/Web/API/Element/getBoundingClientRect)
  or rounded border-box dimensions after native layout. Arbitrary changes
  to these objects are not written back to the document.
- Rust implements ordered `Map` and `Set` storage and live iterators.
  For example, a compiled `for…of` or `forEach` sees insertions made before
  its cursor is exhausted. The host uses [SameValueZero for keys](https://tc39.es/ecma262/multipage/keyed-collections.html).
  Collection constructors accept the implemented native iterables. Set
  operations accept native sets and maps. Custom iterable and set-like
  protocols are outside this implementation.
- The built-in component APIs implement a subset of React behavior. There
  is no full React reconciler, concurrent scheduler or browser event loop.
  Application-specific hooks and local components must use supported
  operations. DOM access is limited to the mount and implemented event and
  ref interfaces. Arbitrary browser APIs, runtime module loading, dynamic
  code evaluation, remote asset fetching and active HTML scripts are outside
  this target. A successful type check alone cannot guarantee runtime
  semantics or pixel parity.
- For `<picture>`, `<source>` and `<img>`, static `srcset` or `srcSet`,
  `media` and `sizes` are compiled to embedded image candidates and Rust
  functions. JSX can choose between literal sets in a conditional. The
  renderer chooses the first matching picture source and the lowest
  resolution meeting the screen density, falling back to the highest
  available. It does not use browser cache heuristics. The compiler reads
  intrinsic pixel dimensions when available. An unsized candidate gets a
  density-corrected width hint. Explicit width or height attributes and
  stylesheet width can override that hint. Runtime-generated candidate
  strings and lazy auto-sizing are outside this implementation.
- Compiled HTML uses the Ink HTML front end. SVG presentation attributes and
  embedded image bytes still go through native graphics decoders. The
  supported property set, CSSOM exceptions, cascade and current painter
  limitations are documented in [compiled CSS](compiled-styles.md).
  [CSS Cascade](https://www.w3.org/TR/css-cascade-5/) and the
  [HTML standard](https://html.spec.whatwg.org/) are references for
  compatibility work.

## JavaScript build API

```js
import {compileView, exportRustView, renderView} from '@ink/web-compiler/view';
import {writeFileSync} from 'node:fs';

const app = compileView('examples/atlas/App.tsx', {title: 'Waymark'});
const project = exportRustView(app, 'my-trail-guide');
console.log(project.manifest, app.metadata.rust_sha256);
const {png, report} = renderView(app, {
  width: 1180, height: 820, inspect: ['#trail'],
  actions: [{type: 'click', selector: '#next'}],
});
writeFileSync('next.png', png);
console.log(report.elements['#trail']);
```

`compileView` also accepts a raised unit. `check-view` and `rust-source`
only need build front ends. Cargo is required for a native link. For
regression checks run `npm run test:renderer` and
`INK_WEB_RUST_TEST=1 node --test --test-concurrency=1 test/*.test.mjs`.
See [layout tests](layout-tests.md) for optional Chromium comparisons.
