# Ink web compiler integration

Independent HTML, CSS, JavaScript, TypeScript, JSX and TSX source packages,
HTML/CSS/JSX/TSX source emitters, and checked Ink admission and compilation.
This is a developing stack. Source capture and source-format output do not imply
that arbitrary web applications execute. CSS cascade/layout/painting, complete
browser APIs and unmodified React/Three.js applications remain unfinished.

Supply an Ink compiler executable explicitly:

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
TypeScript/JSX/TSX use captured isolated transformations; full project type
checking and automatic JSX runtimes remain open. Existing generic Ink lowerings
emit JavaScript or Rust. Wasm acceptance is separately validated through
Rust-generated Wasm; this API does not supply a browser or native window host.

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
expansion and computed-value resolution remain separate unfinished stages.
These modes supply ordinary Ink data/functions for embeddings, not a UI host.

`raise(source, {dialect: 'css', context: 'componentValues'})` captures lexical
component data for `mode: 'component-values'`. `mode: 'custom-properties'` takes
a stylesheet, `stylesheetNamespaces`, `stylesheetBudget` and optional
`inlineStyle` captured with `context: 'declarationList'`. It emits ordinary
unregistered custom-property resolution over an owned tree and already computed
parent values, with explicit current/legacy profiles and limits. The CLI uses
the same mode names; `--inline-style PATH` supplies its separate declaration
list. These functions require an Ink embedding to supply the tree/environment.
Registered properties, complete CSS grammar/recovery, general longhand/shorthand grammar,
ordinary computed styles and layout/painting remain open.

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

Install this development library from `git+https://github.com/siliconjungle/ink-web-compiler.git`. Internal dependencies use full Git commit pins. An npm registry release and complete web-platform support are not implied.
