# Linking a JSX runtime into an Ink project

Supply the runtime when calling `loadProject`. TypeScript chooses the helper
imports for each JSX or TSX file. The project resolver locates those helpers
using the same relative paths, package exports, conditions and budgets as the
other imports. Every reachable runtime module goes through the ordinary
JavaScript linker and Ink machine.

## Try a local runtime

Place these files beside each other in a project with `@ink/web-compiler`
installed. The tiny runtime demonstrates a numerical interpretation of
elements and fragments. It has no renderer or host dependencies.

**panel.tsx**

```tsx
export function render() {
  const n: number = 15;
  return <><box amount={n}/><box amount={20}/></>;
}
```

**runtime/jsx-runtime.ts**

```ts
export const Fragment = 5;

export function jsx(tag: string, props: { amount: number }) {
  return props.amount + 1;
}

export function jsxs(tag: number, props: { children: number[] }) {
  return tag + props.children[0] + props.children[1];
}
```

**build.mjs**

```js
import {loadProject, checkProjectInk, compileInk} from '@ink/web-compiler';

const project = loadProject('./panel.tsx', {
  jsxRuntime: 'automatic',
  jsxImportSource: './runtime',
});

const admitted = checkProjectInk(project, {
  compiler: process.env.INK_COMPILER,
  output: './checked-panel',
  entries: ['render'],
});

const rust = compileInk(admitted, {target: 'rust'});
console.log(rust.destination);
```

Set `INK_COMPILER` to the Ink executable and run `node build.mjs` from the
project directory. Each admission needs a fresh output directory. The Rust
project exposes a resumable module machine. Its `render` export returns 42
after the two children and parent have called the local helpers.

## Render a card through generated Rust

[Field notes](../examples/linked-ui/panel.tsx) is a complete, self-contained
page. The TSX file selects a [local runtime](../examples/linked-ui/runtime/jsx-runtime.ts)
with `@jsxImportSource ./runtime`. TypeScript emits `jsx` for individual
elements and `jsxs` for groups of children. The page wrapper and stylesheet
are explicit imports. All four bindings are part of the checked Ink graph.

From the repository root, set `INK_COMPILER` to the Ink executable and put
Cargo on your path.

```sh
node examples/linked-ui/build.mjs 'Dusk & fireflies' > card.html
node cli.mjs render card.html \
  --width 880 --height 520 --inspect '#title' --inspect '#link' -o card.png
```

The [build script](../examples/linked-ui/build.mjs) checks the project,
generates Rust and builds the `compiled-state` executable in a temporary
directory. It starts the module machine, passes the title and fragment link
to `render` as UTF-16 text arguments and writes the returned HTML to stdout.
The second build compiles that document to Rust constructors and links the
native renderer. The resulting program needs no HTML input. You can rebuild
`card.html` at `--width 390 --height 720` to see the stacked layout.

The example runtime accepts a small set of HTML tags, string children and
its own markup objects. It escapes text and attribute values and rejects
links outside the current document. The stylesheet and component source
must be trusted. This example produces a static page and uses neither a
browser script nor a framework runtime.

## Select the runtime at capture time

| Option | Effect |
| --- | --- |
| `jsxRuntime: 'automatic'` | TypeScript emits production imports such as `jsx`, `jsxs` and `Fragment`. |
| `jsxRuntime: 'automatic-dev'` | TypeScript emits development helpers from `jsx-dev-runtime`. The generated source includes the original filename and source positions. |
| `jsxImportSource` | Supplies the runtime module base. Specifying it alone selects automatic production emit. Relative bases resolve from each importing file. |
| `jsxRuntime: 'classic'` | Uses the existing explicit factory path. `jsxFactory` and `jsxFragmentFactory` accept qualified names such as `UI.make` and `UI.Fragment`. |

Automatic projects require an explicit base for files containing JSX. A
leading TypeScript `@jsxImportSource` directive overrides the configured base.
A file can instead select `@jsxRuntime classic` and provide `@jsx` and
`@jsxFrag` directives. A file with `@jsxRuntime automatic` uses the
project's production or development mode. Conflicting and repeated
directives fail with a diagnostic.

An unconfigured project retains the previous classic behavior. It requires
explicit factories at emission or source directives for classic JSX.
Automatic linking must be enabled during capture so admission can run
without searching the filesystem for additional modules.

## Inspect the result

- `project.resolution.jsx` records the selected settings, compiler version
  and implementation fingerprint.
- Each captured module retains its original source unit. For transformed
  files, `imports` follows the emitted JavaScript, including the fallback
  factory TypeScript can request for a key after a spread. Erased
  type-only imports require no executable module.
- `module.transformation` records output and source map fingerprints.
  `emitProjectInk(project).intermediates` and the admission files contain
  the emitted JavaScript and source maps with inline source text.
- Missing runtime exports and ambiguous re-exports fail during linking.
  Project linking does not type-check the application or implement
  CommonJS and arbitrary framework runtimes. A separate host can render
  documents produced by the compiled application.

## Verify

Run `node --test test/project-jsx.test.mjs` for capture and linking checks.
For the native check, set `INK_COMPILER`, put Cargo on the path and run
`INK_WEB_RUST_TEST=1 node --test test/project-jsx.test.mjs`. This also
builds the Rust project in a temporary directory with one Cargo job. The
test invokes the generated binary and checks the numerical result and
machine status. The compiler can use several gigabytes of memory during
Rust generation.

To verify the visible example, set `INK_COMPILER` and run the test with Cargo available.

```sh
INK_WEB_RUST_TEST=1 node --test test/linked-ui.test.mjs
```

This check runs the compiled project with several inputs. It checks the
PNG dimensions and text positions at both viewport sizes, verifies that
markup in the title remains literal text and checks that an external link
throws inside the compiled project. Without `INK_WEB_RUST_TEST`, the file
runs just the linking check. Run the native tests sequentially if memory
is limited.
