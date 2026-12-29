# Compiled CSS

`view/styles.mjs` converts raised CSS into Rust expressions for the native view host. The compiler uses `@ink/raising-css` for source locations and identity, then checks declaration grammars with CSS Tree. Generated expressions construct Stylo specified values and selector components. The source stylesheet, selector strings and declaration strings stay out of the generated view.

## Compiler entry points

```js
import {compileStyles, compileInline} from './view/styles.mjs';

const sheet = compileStyles(
  ':root { --unit: 8px } .row { display: flex; gap: var(--unit) }',
  {filename: 'row.css'}
);
const inline = compileInline('width: 50vw; color: #123456', {filename: 'row style'});
```

Each result provides `rust`, `identity`, `source_sha256`, `rules`, `selectors`, `declarations` and `conditions`. The counts include generated variants of conditional values. A view imports `ink_web_render::styles as css` and constructs a `css::Sheet` and a vector of `css::Declarations` at initialization. Compile stylesheet imports together in cascade order to make custom properties visible across files. Compile static inline attributes separately.

`css::attach(&mut doc, owner, &sheet)` builds the author rules under the document's shared style lock. Blitz creates an empty sheet to supply the owner, origin and URL. The compiler's typed rules populate that sheet, then Blitz registers it through `add_stylesheet_for_node`. The owner must be an element without a separate media attribute. A matching media condition belongs in the compiled sheet. Reattaching with the same owner replaces its previous sheet. Use `css::inline(&mut doc, id, &decls)` to install a typed style block with inline precedence.

Applications should reattach conditional sheets when media-query inputs change. Media conditions compile to Rust predicates over the current viewport and Stylo device. The default size for media-query `em` and `rem` units is 16 CSS pixels. Stylo handles live selector matching, cascading, transitions, keyframes and ordinary property units.

The default Blitz device supplies the configured screen or print mode, viewport, color scheme and target-specific pointer capabilities. It reports no preference for motion, transparency and contrast, with forced colors off. An embedding shell that tracks additional settings can take a snapshot with `let mut media = css::Media::from_document(&mut doc);`, update fields such as `media.reduced_motion`, then call `css::attach_with_media(&mut doc, owner, &sheet, &media)`. Set `pointer` to the primary device's capabilities and `any_pointer` to the union for all pointing devices. These inputs select authored rules. They do not read OS settings or force a system palette.

## Local stylesheet imports

The view graph expands local `@import` statements in source order before lowering CSS. An import may specify an anonymous `layer`, a named `layer(theme.widgets)`, a `supports()` declaration or condition, and a media query list, in that order. A false feature query skips the file read and its layer. Media conditions stay live, including those on enclosing HTML style and link elements. The graph keeps the original syntax nodes and source locations for each file through lowering.

Relative URLs resolve against the stylesheet containing the declaration that uses the value. For example, if `theme/tokens.css` defines `--icon:url(mark.png)` and `pages/card.css` consumes it with `background:var(--icon)`, the compiler reads `pages/mark.png`. An unused definition, an unselected fallback and the URL in a feature test require no asset reads.

Repeated imports contribute at each cascade position. Cycles skip the edge back to the currently expanding sheet. Expansion is bounded to 64 files on one path and 4096 import edges per entry. Remote URLs and misplaced imports fail with a diagnostic. The standalone `compileStyles()` API requires an already expanded sheet and performs no file I/O.

## Responsive background and mask images

`image-set()` and `-webkit-image-set()` accept local string paths, URLs and gradients. Densities accept `x`, `dppx`, `dpi` and `dpcm`, with 1x as the default. The graph drops unsupported `type()` hints and later duplicate densities before reading files. Enabled MIME types are PNG, JPEG, GIF, WebP and SVG. An empty candidate set produces a transparent image.

The compiler emits typed image options. At attachment the host chooses the lowest density at least as high as the screen scale, or the highest available. This happens before loading and painting because the pinned Blitz painter skips unresolved image sets. Inline choices also refresh on scale changes. Use an explicit background or mask size for high-density raster assets. With `auto`, Blitz uses the raster’s pixel dimensions as CSS dimensions.

## Gradients and background layers

The [pinned painter](../native/vendor/blitz-paint/NOTICE) resolves gradient
geometry in each tile's CSS pixel coordinates and scales the brush once.
Stylo supplies the interpolation space and hue direction. The native brush
handles corner directions, implicit and backwards stops, stops outside the
tile, colour hints, off-centre radii, angular stops and repeating phase.
Background blend modes cycle over image layers. An isolated group keeps
them from blending with the page behind the element.

The CPU renderer uses sampled ramps for non-sRGB interpolation and a finite
set of intermediate stops for hints. Combining polar hue paths with a hint
or a negative radial stop can change the chosen arc when a segment is
subdivided. This path targets an 8-bit sRGB frame. It does not provide
wide-gamut output. See the [browser comparison and channel tolerances](layout-tests.md#colour-tolerances).

A repeating gradient whose first and last stops coincide uses the
[CSS Images 3 average](https://www.w3.org/TR/css-images-3/#repeating-gradients).
The painter distributes the stops evenly and averages premultiplied sRGBA.
Chromium 151.0.7922.34 produced the final stop in the two-colour example.
The native probe checks the specified result independently, including a
transparent middle stop, and checks `screen` and `multiply` after TSX state
updates and resizes.

Run `node native/vendor/blitz-paint/regenerate.mjs --check` to verify the
source, patches and licenses. The preview and standalone Cargo projects
use the same checked-in source.

## Container size queries

The compiler turns each `@container` condition into a Rust predicate. Queries accept an optional case-sensitive container name, `width`, `height`, `inline-size`, `block-size`, `aspect-ratio`, `orientation`, min/max prefixes on range features, chained comparisons and boolean groups. Absolute lengths, `em` against the container font, `rem` against the root font, physical viewport units and length calculations work in comparisons.

The native host measures content boxes in CSS pixels. For each subject it takes the closest ancestor of the requested name whose type and writing mode support **all** the axes in the condition. A failed comparison stops there. Each nested query chooses its own ancestor. A `::before` or `::after` pseudo-element can also query its originating element. A private, zero-specificity selector carries the result to Stylo. Rules keep their authored position, layer, specificity and importance.

Stylo resolves `cqw`, `cqh`, `cqi`, `cqb`, `cqmin` and `cqmax` in ordinary property values, including calculations and typed inline styles. The two axes may come from different containers. A missing axis falls back to the corresponding small viewport dimension. The host invalidates lengths when a container changes size, type or writing mode, even when the stylesheet has no boolean breakpoint.

These units also work inside a size condition. For example, `@container card (width >= 70cqw)` compares the card’s width with 70% of the width available from the card’s own nearest width container. The name `card` selects the box to test. It does not filter that box’s ancestors when resolving the length.

The generated host settles affected layouts at the same frame time, including on resize, state updates and mounts. After 32 unstable passes it returns an error. Views without compiled container conditions or units skip this work. TypeScript value branches and numeric interpolations request measurement at compile time. An opaque string first supplied through the CSSOM at runtime cannot independently opt in to this pass.

Standalone embedders should construct `let mut queries = css::container::Queries::new(&sheet);` for the combined author sheet and call `queries.settle(&mut doc)?` after DOM or viewport changes and on animation frames, before measuring or painting. When only an inline result has `containerUnits: true`, call `sheet.with_container_units()` before constructing the query state. The normal view compiler does this automatically.

The pinned [Blitz DOM package](../native/vendor/blitz-dom/NOTICE) exposes the measured physical content box to both Stylo and the Rust predicates. Run `node native/vendor/blitz-dom/regenerate.mjs --check` to verify the installed source and both patches offline. The build and the standalone export include this package directly.

Custom properties can be defined and consumed on the same selector. A declaration inside the same query may use a local definition directly. For a consumer outside that query, give the selector a default first.

```css
.price { --amount: 16px; font-size: var(--amount) }
@container card (width >= 25rem) {
  .price { --amount: 24px }
}
```

An unmatched descendant might inherit a value from an ancestor with a different query result. A `var()` fallback alone cannot rule that out. The compiler diagnoses unproven inheritance, cross-selector uses of conditional definitions and inherited or reverted conditional variables. The current host handles size conditions on boxes produced by Blitz. Style queries, scroll-state queries and conditional global definitions such as `@keyframes` report a diagnostic.

## Reactive JSX styles

The JSX emitter uses `compileDynamic` in `view/styles/dynamic.mjs` for supported object literals. For example, the following style turns the number `width`, the interpolation `x` and the color choice into typed declarations.

```tsx
<div style={{
  width,
  opacity: active ? 1 : 0.5,
  backgroundColor: active ? "#136acc" : "#ad3825",
  transform: `translateX(${x}px)`
}} />
```

The compiler joins the validated source expression to its TypeScript project by source text, node kind and offsets. It accepts conditional branches, finite string literal types and numeric inputs, including complete numeric tokens embedded in supported template literals. Fields evaluate once in source order. The numeric inputs are bound by source position and never inserted into a CSS string. Invalid numbers drop their entire declaration, including any shorthand resets. Repeated values compare by declaration content.

Custom properties declared and consumed inside the same style object can supply numbers to `calc()` and other supported values. This path does not propagate script-defined variable bindings into arbitrary external rules.

The compiler chooses the following paths for JSX style objects.

| Input | Runtime behavior |
| --- | --- |
| Literal declarations, conditional arms, finite string props such as `"red" \| "blue"`, supported numeric expressions | Use typed declarations. Select only the active branch. |
| One open-ended string longhand with independent typed siblings, such as `{color: props.textColor, width: size}` where `textColor` is `string` | Bind the known properties directly. Apply only the string longhand with the host's CSSOM property setter, because its syntax is unknown until the program runs. |
| Object spreads, computed keys, multiple open-ended strings or opaque shorthands | Use the host's existing dynamic property-object path. The compiler cannot establish the exact keys, values or safe CSSOM update order. |
| Potential overlap between a string longhand and a typed declaration, including aliases, physical and logical counterparts, or local custom property bindings | Keep the property object together. Moving the string after a typed shorthand or clearing it on a later render can change the cascade. An unknown string could also reference a local custom property. |

The compiler bounds combinations of branches for one declaration to 128, including reachable local variable alternatives. Larger products and holes that splice fragments of tokens use the property-object path. Syntax errors in supported authored declarations still raise a source diagnostic. The native test uses real TSX components with exact union props and open-ended strings, checks state changes in layout and pixels, then confirms a second click restores the original RGBA frame.

## Supported forms

- Selector lists, type, universal, ID, class and attribute selectors, descendants, children, adjacent and general siblings, common state and structural pseudo-classes, `:is()`, `:not()`, `:where()`, `:has()`, `:nth-child()`, `::before` and `::after`. Nested rules use the parent's selector list inside `:is()`. Explicit `&`, compound selectors, leading combinators, implicit descendants and nesting inside selector functions are supported.
- `:is()` and `:where()` ignore invalid branches. Lists with no valid items match nothing. Top-level selectors, `:not()`, `:has()`, `:nth-child(… of …)` and selector feature tests stay strict. Type and attribute selectors accept wildcard and empty namespaces. Named namespace bindings are unsupported. Blitz reports HTML document mode for its selector matching, which limits case-sensitive matching of foreign element names.
- `@scope` compiles to native `ScopeRule` records. Selector-list roots, lower boundaries, nested scopes, leading combinators, `:scope`, `&` and direct declarations participate in Stylo’s proximity cascade. A rootless external scope starts at the document element. A scope nested inside a style rule needs an explicit root. Scoped declarations can use statically resolved root variables. Defining custom properties inside `@scope` is rejected because the substitution pass cannot reproduce scope proximity.
- Layer order and blocks, importance, CSS-wide keywords, keyframes and screen and print media queries over width, height, aspect ratio, resolution, orientation, color scheme, reduced motion and transparency, contrast, forced colors, pointer, hover, any-pointer and any-hover. Media lengths accept absolute units, initial font sizes, viewport units and mathematical functions.
- Common block, inline and multi-keyword display, flex, positioning, logical borders, tables, overflow, touch action and text properties. Grid tracks support lengths, percentages, fractions, `repeat()`, `minmax()`, `fit-content()` and named lines. Named areas are checked for equal row widths and rectangular coverage before compilation. Box shorthands expand into longhands. Shorthands such as background, font, list style, vertical alignment and transition reset omitted longhands through Stylo.
- OpenType features and variations, font synthesis, optical sizing, size adjustment, font variants, bidi isolation, wrapping, decoration, indentation, tabs, hyphenation, emphasis and line clamping. Number expressions can set OpenType axis and feature values. Parley implements font variations, optical sizing and common line-breaking rules. Other specified values, such as emphasis marks, font synthesis restrictions, automatic hyphenation and line clamping, may have no visible effect in this host.
- List markers support literal strings, the host’s named styles (including the `lower-latin` and `upper-latin` aliases) and `symbols(cyclic "a" "b")`. The compiler includes the standard single-space suffix in each anonymous marker because Blitz paints those symbols literally. Other counter systems, generated counter functions and custom `@counter-style` definitions remain unsupported. Unrecognized style names display the host’s placeholder marker.
- Multi-column layout accepts counts, widths, gaps and the `columns` shorthand. Adding a spanner with `column-span:all` causes Blitz to fall back to a single column, so the matching feature query returns false. CSS calculations in integer positions resolve before rounding to the nearest integer, with ties toward positive infinity.
- Absolute, font-relative, viewport and container units and length percentages. The compiler type-checks CSS math before generating Stylo calculation trees. Supported forms include `calc()`, `min()`, `max()`, `clamp()`, `round()`, `mod()`, `rem()`, `hypot()`, `abs()`, `sign()` and scalar math in supported dimensions. Border widths and outline offsets accept absolute units and calculations in those units. Border-width keywords use 1, 3 and 5 CSS pixels.
- Zoom, scrollbar thumb and track colors, and text clipped to backgrounds with `-webkit-text-fill-color`. Layout and paint containment can establish a containing block for fixed descendants. Container names and types lower to longhands and drive [container size queries](#container-size-queries).
- Hex, named, RGB, HSL, HWB, Lab, LCH, OKLab and OKLCH colors. `color()` accepts predefined RGB and XYZ spaces. Named colors use CSS Parser's fixed keyword table. Missing channels, `currentColor`, `light-dark()` and `color-mix(in …)` stay in Stylo for resolution. Relative color syntax and user-defined profiles are unsupported.
- Positioned and blended background layers, bundled data images, [linear, radial and conic gradients](#gradients-and-background-layers), box and text shadows, SVG paint and stroke properties, common filters, transitions and animation timing.
- Clipping with reference boxes, circles, ellipses, polygons, `inset()`, `rect()`, `xywh()` and `path()`. CSS `d: path(...)` and clipping paths are converted into SVG commands, including relative coordinates, curves and arcs, during compilation. SVG presentation attributes on markup still follow Blitz's normal DOM attribute handling. The painter treats margin boxes as border boxes, resolves circular percentages against width and does not distinguish even-odd winding. External clip URLs are unsupported.
- Alpha masks share the image, size, edge offsets and repetition logic of backgrounds. Layer defaults use mask-specific border boxes, source matching and additive composition. The compiler accepts `add`, `subtract`, `intersect` and `exclude`. The CPU painter treats luminance as alpha. SVG reference boxes and `no-clip` are unavailable on this Stylo backend.
- Image rendering hints, caret color and mix blending. The CPU renderer uses the first filter node only, with support for blur and drop shadow. It ignores color matrix effects and backdrop filters. The compiler retains these specified values but returns false for known unsupported filter combinations in `@supports`.
- Individual `translate`, `rotate` and `scale` properties, transform functions, transform origin and reference box. Three-dimensional matrices and perspective values have typed constructors. Blitz paints affine two-dimensional results. Do not rely on perspective or out-of-plane geometry being rendered.
- Typed times and delays, time math, named easing functions, `cubic-bezier()`, `steps()` and piecewise `linear()`. A stop with two input percentages creates a flat segment. Stylo computes omitted inputs and prevents the input positions from moving backwards. Unknown transition names retain their list positions. Listing a custom property as a transition target does not register it or turn it into a live CSS variable.
- `@font-face` family names, bundled font sources with format hints, weight, width and style ranges, display, size adjustment, metrics and Unicode ranges. The view graph reads local assets into data URIs at compile time. Pass a data URI directly when invoking these APIs outside the graph. Blitz needs a bundled source even if the source list starts with `local()`.
- Custom properties with compile-time token substitution, including chained references, fallbacks, root media alternatives, nested layers, simple selector scopes and inherited values along provable child or descendant chains. Guards for competing same-element values use `:where()` to preserve specificity. Class changes, focus and media changes can switch among those typed alternatives at runtime.

The compiler reports unsupported syntax through `WebDiagnostic` with a source filename and location. Examples include `@starting-style` (entry transitions are Gecko-only in the pinned Stylo release), unbundled imports, network URLs, complex overlapping custom property scopes and unresolved references or cycles without a fallback. The custom property pass is a static analysis. It does not create live CSSOM variables that scripts can read or reassign later. Budgets bound nested references, alternative expansion and generated selector size.

## Standards checks

The following checks exercise specific parts of the W3C specifications. They do not certify the entire specifications or every renderer feature.

| Specification | Native test |
| --- | --- |
| [Media Queries 4](https://www.w3.org/TR/mediaqueries-4/) | Test both endpoints of a chained aspect ratio, reject reversed chains, change resolution and evaluate parenthesized conditions at six viewport settings. |
| [Media Queries 5](https://www.w3.org/TR/mediaqueries-5/) | Switch screen and print modes, then verify compiled preference rules against explicit reduced motion and transparency, contrast, forced colors, a touchscreen plus mouse, no pointer and a mouse alone. |
| [CSS Values 4](https://www.w3.org/TR/css-values-4/) | Check arithmetic dimensions, initial font-relative media lengths, percentage calculations, rounding, modular arithmetic and reflow. |
| [CSS Nesting](https://www.w3.org/TR/css-nesting-1/) | Exercise implicit child and descendant selectors, explicit parent references inside functional selectors, and a nested media rule. |
| [CSS Conditional 3](https://www.w3.org/TR/css-conditional-3/) and [CSS Conditional 4](https://www.w3.org/TR/css-conditional-4/) | Probe declaration values and selector support, combine tests with parentheses, and keep the losing branch out of the cascade. |
| [CSS Conditional 5 draft](https://drafts.csswg.org/css-conditional-5/#container-size-queries) | Check content-box breakpoints at two device scales, nested containers, vertical writing, pseudo-element backgrounds, transitions, specificity and remounted JSX children. Verify all six relative units, including a nested vertical parent, changing JSX lengths and fallback after removing a container type. |
| [CSS Basic UI 4](https://www.w3.org/TR/css-ui-4/#cursor) | Hit-test all 36 predefined cursor keywords. The window shell receives the native icon or hides it for `none`. Platforms choose the cursor artwork. Custom cursor images are unsupported. |
| [Selectors 4](https://www.w3.org/TR/selectors-4/) | Verify specificity after invalid list items, preserve commas inside strings, compare `i` and `s` attributes, and update both `:nth-child()` and `:nth-last-child()` after siblings enter and leave a filtered list. |
| [CSS Variables 1](https://www.w3.org/TR/css-variables-1/) | Verify cross-file URL resolution at the use site. Resolve values before inheritance, detect same-scope cycles through fallback tokens, and change a generated pseudo-element as the originating element's class, focus and media conditions change. |
| [CSS Cascade 6 draft](https://drafts.csswg.org/css-cascade-6/#scope-atrule) | Compare explicit and implicit root specificity, nearest nested scopes and direct declarations. Remove a lower boundary and verify the newly included subtree on the next frame. |
| [CSS Cascade 5](https://www.w3.org/TR/css-cascade-5/) | Resize an HTML example with nested and repeated local imports, named layers, feature tests and link and style media attributes. Compare named and nested layers, reverse priority for important custom properties and roll back a layer with `revert-layer`. |
| [CSS Transforms 2](https://www.w3.org/TR/css-transforms-2/) | Sample pixels on either side of the expected boundaries after individual translation, rotation, scaling and a transform list. Include degree and turn angles, percentages and trigonometric expressions. |
| [CSS Easing 2](https://www.w3.org/TR/css-easing-2/), [CSS Transitions 2](https://www.w3.org/TR/css-transitions-2/) and [CSS Animations 1](https://www.w3.org/TR/css-animations-1/) | Inspect seven frames of stepped and piecewise linear transitions with a negative delay, mixed-unit duration and omitted inputs, plus five frames with simultaneous keyframes. |
| [CSS Images 4 candidate selection](https://www.w3.org/TR/css-images-4/#image-set-notation) | Verify a generated HTML page at 1×, 1.5×, 2×, 4× and back at 1×. Sample a local PNG, gradients, inline and stylesheet choices, a switching alpha mask and a mask without a supported source. |
| [CSS Backgrounds 3](https://www.w3.org/TR/css-backgrounds-3/) and [CSS Images 4](https://www.w3.org/TR/css-images-4/) | Verify separate inset and outer shadow colors, an unobscured interior and both sides of a hard gradient stop. |
| [CSS Color 4](https://www.w3.org/TR/css-color-4/) and [CSS Color 5](https://www.w3.org/TR/css-color-5/) | Sample the light and dark output of ten colors. Cover calculated and wrapped hues, a missing RGB channel, inherited color, percentage normalization, transparent zero-total mixes and the alpha reduction for partial mixes. |
| [CSS Masking 1](https://www.w3.org/TR/css-masking-1/), [CSS Shapes 1](https://www.w3.org/TR/css-shapes-1/) and [SVG paths](https://www.w3.org/TR/SVG2/paths.html) | Sample pixels inside and outside eight clipping shapes, including rounded corners, a content-box clip and an SVG path with two subpaths. Reject malformed coordinates, arc flags and separators. |
| [Mask composition](https://www.w3.org/TR/css-masking-1/#the-mask-composite) | Compare three pixels across overlapping and non-overlapping mask regions under all four composition operators, plus size, alignment, alpha and content clipping. |
| [Compositing 1](https://www.w3.org/TR/compositing-1/) and [Filter Effects 1](https://www.w3.org/TR/filter-effects-1/) | Check a multiply blend of cyan over red and a Gaussian blur across a black and white edge. |
| [CSS Counter Styles 3](https://www.w3.org/TR/css-counter-styles-3/) | Read the layout markers for twelve list items, checking wraparound, alphabetic aliases and the spacing difference between anonymous styles and literal string markers. |
| [CSS Multi-column 1](https://www.w3.org/TR/css-multicol-1/) | Check all six item positions, widths and heights when a class switches a balanced two-column layout to three columns. |
| [CSS Containment 2](https://www.w3.org/TR/css-contain-2/) and [CSS Scrollbars 1](https://www.w3.org/TR/css-scrollbars-1/) | Measure the bounds of a fixed child and inspect thumb and track colors resolved by the host, including `currentColor`. |
| [CSS Text 3](https://www.w3.org/TR/css-text-3/), [CSS Text 4](https://www.w3.org/TR/css-text-4/) and [CSS Fonts 4](https://www.w3.org/TR/css-fonts-4/) | Measure line heights under forced wrapping, nowrap and preserved newlines. Verify a four-letter run gains 12 CSS pixels from 3px letter spacing, and inspect resolved font-synthesis longhands. |

## Nested syntax and focus

`@supports` conditions run at compile time. The compiler checks declaration and selector construction, rejects known unavailable 3D enhancements and unmatched state selectors, and treats unrecognized feature functions as false. This is a test of the supported lowering paths with known host exclusions. It cannot guarantee full visual fidelity for every declaration that Stylo accepts. Resource discovery and import checks still run on the source graph.

When embedding Blitz directly, call `css::invalidate_relatives(&mut doc, &sheet)` after a batch of DOM or input-state mutations and before resolving styles. The pinned host needs this step for ancestor and sibling rules that depend on `:has()`. Sheets without relative selectors are skipped.

`raiseStyles(source, options)` uses the same input and return shape as `@ink/raising-css`. It preserves the original source unit for ordinary rules. When css-tree 3.2 treats an implicit nested selector as a declaration, the compiler uses an extended style block grammar and regenerates the unit identity over that tree. Graph discovery and final lowering can therefore use the same source positions for nested imports, selectors and URLs.

The pinned Blitz version matches `:focus` and `:focus-within` directly. It does not yet match `:focus-visible`. The compiler keeps the native pseudo-class and adds a fallback of equal specificity with `:focus` and a zero-specificity, namespaced attribute test. The attribute lives in a private namespace, so an HTML attribute with the same name has no effect. Keyboard focus shows the ring, a pointer press suppresses it for buttons, and text controls keep the ring with either input method. A pointer move leaves the input method unchanged. The standard application handles these events. A direct Blitz embedding should own a `css::FocusRing::default()` per document, call `keyboard()` or `pointer()` for the relevant presses, and call `sync(&mut doc)` after focus changes and before resolving styles. Synchronizing twice without any changes is a no-op.

## Reproducible native builds

The pinned Servo selector crate has one additional safe constructor. It feeds prevalidated selector components to the existing builder, which computes matching order, specificity and flags. The crate, upstream revision, SHA-256, license and regeneration command are in [native/vendor/selectors/NOTICE](../native/vendor/selectors/NOTICE). A consuming Cargo workspace must use the same selector patch at its root. The view exporter already includes it.

Run the compiler checks with Node. Enable the Rust probe to build a small temporary binary against the actual native host and its lockfile.

```sh
node --test test/compiled-styles.test.mjs
INK_WEB_RUST_TEST=1 node --test test/compiled-styles.test.mjs
```

The probe compiles every layout fixture's stylesheet and the linked UI palette. It checks flex and grid geometry, arithmetic during viewport changes, class changes affecting layered variables, media and inline styles at two device scales, relative selectors, generated pseudo-elements, and measured transition and keyframe values at 250 ms intervals. A paint check samples actual button pixels during hover, keyboard navigation, pointer activation and blur.
