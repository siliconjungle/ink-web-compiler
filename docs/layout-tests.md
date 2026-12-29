# Native layout and paint checks

Run the checks from the compiler package directory with Cargo on your path.

```sh
INK_WEB_RUST_TEST=1 node --test test/view-layout.test.mjs
```

The compiler reads each fixture once, generates a Rust project and links a
native executable. The test launches it with explicit viewport settings,
then inspects the resulting boxes and PNG. Set `CARGO_TARGET_DIR` to reuse a
cache outside the checkout. Compilation failures and unreadable frames fail
the run.

For a second rendering of each fixture, use an environment where Node can
resolve Playwright and its Chromium browser is installed.

```sh
INK_WEB_CHROMIUM=1 node --test test/view-layout.test.mjs
```

This mode also checks Chromium's `getBoundingClientRect()`, text and screenshot
against native output at the same viewport, scale and colour preference. It
prints the browser version and fails if Chromium is requested but unavailable.
Both modes use local files and remove temporary screenshots. Chromium runs
only in the reference comparison.

## Coverage

[Fifteen cases](../test/view-layout.test.mjs) use eight original HTML files
and one inline transform and scroll fixture.
Expected coordinates come from the dimensions below. The linked Web Platform
Tests (WPT) cover related behaviours and provide examples for further testing.
This suite runs its own fixtures independently of the upstream WPT harness.

* [Gradient and blend swatches](../test/layout-fixtures/gradient-blend.html)
  cover [gradient geometry and stop positions](https://www.w3.org/TR/css-images-3/#gradients),
  [colour interpolation](https://www.w3.org/TR/css-color-4/#interpolation),
  [conic gradients](https://www.w3.org/TR/css-images-4/#conic-gradients)
  and [background isolation and blending](https://www.w3.org/TR/compositing-1/#background-blend-mode).
  The 480 × 360 CSS viewport holds 24 swatches, each 120 × 60 CSS pixels.
  Both densities use the same CSS boxes. A second tile, an off-centre circle
  and sweep, a repeating ring and a hard edge exercise the brush transforms.
* [Intrinsic sizing](../test/layout-fixtures/intrinsic.html) measures
  [density-corrected dimensions](https://html.spec.whatwg.org/multipage/images.html#density-corrected-intrinsic-width)
  of a 2× source and a width-selected source. An explicit width attribute
  and an author CSS rule take priority in two further examples.
* [Picture](../test/layout-fixtures/picture.html) tests [source selection](https://html.spec.whatwg.org/multipage/images.html#updating-the-source-set)
  using separate local resources for art direction, width descriptors and
  density descriptors. It checks a 400 px viewport at 1× and 2×, then
  the effect of resizing to 680 px. A format the renderer cannot decode
  must be skipped before reading the missing file.
* [Tracks](../test/layout-fixtures/tracks.html) checks [flex growth](https://www.w3.org/TR/css-flexbox-1/#resolve-flexible-lengths)
  and [flexible grid tracks](https://www.w3.org/TR/css-grid-1/#algo-find-fr-size).
  Borders, padding, gaps and a fixed item leave 288 px for flex growth in a
  1∶2 ratio, giving 96 and 192 px. Grid gaps and a 56 px rail leave 264 px for
  tracks of 88 and 176 px. The spanning title includes the 12 px gap. See
  [WPT flex growth][wpt-grow] and [grid free space][wpt-grid].
* [Cascade](../test/layout-fixtures/cascade.html) exercises
  [layer order](https://www.w3.org/TR/css-cascade-5/#layer-order) and [custom properties](https://www.w3.org/TR/css-variables-1/#using-variables).
  The later normal layer supplies 148 px even with lower specificity. An
  inherited 12 px adds to it. A missing variable falls back to 56 px. The
  earliest important layer wins for fill and border, leaving a 152 px content
  box whose half-width child is 76 px. See [WPT important layers][wpt-layers]
  and [variable inheritance][wpt-variables].
* [Lines](../test/layout-fixtures/lines.html) checks
  [preserved whitespace](https://www.w3.org/TR/css-text-3/#valdef-white-space-pre) and [line boxes](https://www.w3.org/TR/CSS22/visudet.html#line-height).
  Three 24 px lines and two 20 px lines place the final rule at y = 112.
  The test checks text content and visible dark pixels inside each line,
  allowing differences in font outlines. See [WPT preserved spaces][wpt-pre]
  and [line breaks][wpt-br].
* [Paint](../test/layout-fixtures/paint.html) checks [overflow clipping](https://www.w3.org/TR/css-overflow-3/#valdef-overflow-hidden)
  and [SVG alignment](https://www.w3.org/TR/SVG2/coords.html#PreserveAspectRatioAttribute).
  An absolutely positioned box reaches x = 148, but its paint stops at the
  padding edge at x = 108. The 40 × 40 SVG viewBox fits in a 180 × 80
  viewport as a centred 80 × 80 square with two 50 px margins. See
  [WPT clipped absolute positioning][wpt-clipping] and [SVG meet sizing][wpt-svg].
* [Viewport](../test/layout-fixtures/viewport.html) checks [viewport units](https://www.w3.org/TR/css-values-4/#viewport-relative-lengths),
  [width queries](https://www.w3.org/TR/mediaqueries-4/#width) and [colour preference](https://www.w3.org/TR/mediaqueries-5/#prefers-color-scheme).
  A 640 × 200 viewport gives a 296 × 40 box. Resizing to exactly 400 px
  activates the inclusive breakpoint and changes the width to 300 px. Dark
  mode changes the fill and sets the height to 60 px. At device scale 2 a
  400 × 200 CSS viewport produces an 800 × 400 PNG. See [WPT resizing][wpt-resize]
  and [colour scheme queries][wpt-preference].

## Transformed geometry and input

The inline fixture checks [client rectangles](https://www.w3.org/TR/cssom-view-1/#dom-element-getboundingclientrect)
and [transform composition](https://www.w3.org/TR/css-transforms-1/#transform-rendering).
It measures 17 elements before scrolling, after scrolling a nested box, and
after scrolling the page, at both 1× and 2×. It checks translated, rotated,
mirrored, collapsed, hidden and fixed elements. Percentage translations and
transform origins use fractional CSS dimensions, including a content box in
vertical writing mode. Opposing rotations verify that the matrices compose
before the final rectangle is measured.

The 102 measurements allow less than 0.001 CSS px error in each coordinate
and dimension for floating-point matrix operations. Hover samples are
exact. Browser mode checks the reference hit with `elementFromPoint()`.
The [native CSS probe](../test/compiled-styles.test.mjs) clicks a transformed
TSX element and a plain button. Its 60.5 × 20.5 layout box has
[`offsetWidth` and `offsetHeight`](https://www.w3.org/TR/cssom-view-1/#dom-htmlelement-offsetwidth)
of 61 × 21. The corresponding ref's client rectangle changes from
90.75 × 41 to 121 × 30.75 on a state update.

## Colour tolerances

The gradient checks compare native samples with fixed reference values
from Chromium 151.0.7922.34. Browser mode also compares each sample directly
with the current Chromium frame. The sample at CSS coordinate `x` uses backing
pixel `floor((x + 0.5) × scale)`, likewise for `y`. At 2× this chooses the
lower-right subpixel. Each density has its own reference colour. A failure
reports the swatch, position, both colours and worst channel error.

| Swatches | Maximum error per 8-bit RGB channel | Reason |
| --- | ---: | --- |
| `negative`, `positive`, `jump`, `collapsed` | 0 | Flat regions beyond the stops or beside a hard edge |
| `corner`, `tile`, `stops`, `backwards`, `outside`, `circle`, `sweep`, `rings`, `stripes`, `radial`, `conic` | 2 | Brush sampling, rounding and dithering |
| `screen`, `layers`, `isolated`, `alpha`, `hint` | 2 | Premultiplication, compositing and output rounding |
| `padded` | 2 | HSL conversion at the solid end of the gradient |
| `linear`, `lab`, `hue` | 3 | Conversion from linear sRGB, OKLab or HSL through a sampled colour ramp |

## Limits

The eight file fixtures check 82 rectangles exactly and 87 opaque colour samples.
All 39 non-gradient samples, four flat swatches per density and every
sample's alpha are exact. The other samples use the limits above.
The suite also checks text values and ink in five line boxes. A rotated
multi-line span is checked against the union of its own transformed lines.
Blitz measures inline text using line-box extents. Chromium's font metrics
can give different bounds. For example, an Arial sample at 16 px with a
30° rotation differed by 0.87 CSS px vertically. Individual glyph positions,
perspective transforms and whole-frame similarity are outside these checks.
During comparison with Chromium 151.0.7922.34 an unstyled canvas in dark mode
was white in the native renderer and `#121212` in Chromium. The viewport fixture
sets a white canvas explicitly to isolate authored media rules from browser
defaults.

[wpt-grow]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/css-flexbox/flex-grow-001.xht
[wpt-grid]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/css-grid/grid-flexible-track-free-space-distribution.html
[wpt-layers]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/css-cascade/layer-important.html
[wpt-variables]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/css-variables/variable-reference-01.html
[wpt-br]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/css-inline/br-line-height.html
[wpt-pre]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/css-text/white-space/white-space-pre-051.html
[wpt-clipping]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/CSS2/positioning/abspos-overflow-004.xht
[wpt-svg]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/svg/embedded/image-preserveaspectratio-meet-svg-viewbox-only.html
[wpt-resize]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/mediaqueries/media-query-matches-in-iframe.html
[wpt-preference]: https://github.com/web-platform-tests/wpt/blob/9aa0ce30538b3ceae3d8a9e85ed319fcfc159f7b/css/mediaqueries/prefers-color-scheme.html
