// These are small, original standards probes. docs/layout-tests.md lists
// the relevant specifications, related WPT cases and browser comparison.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {compileView, renderView} from '../view.mjs';
import {createRequire} from 'node:module';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {inflateSync} from 'node:zlib';

const enabled = process.env.INK_WEB_RUST_TEST === '1' || process.env.INK_WEB_CHROMIUM === '1';
const compare = process.env.INK_WEB_CHROMIUM === '1';
let browser;
before(async () => {
  if (!compare) return;
  // Playwright is optional. An explicit request for Chromium must run it.
  const {chromium} = createRequire(import.meta.url)('playwright');
  browser = await chromium.launch({headless: true});
  console.log('Layout reference · Chromium ' + browser.version());
});
after(async () => browser?.close());

// The two screenshot writers produce 8-bit, non-interlaced RGB(A) PNGs.
// Reconstruct scanlines with Node's inflater so colour checks work even
// on native-only installations without a browser or image dependencies.
function paeth(a, b, c) {
  const x = Math.abs(b - c), y = Math.abs(a - c), z = Math.abs(a + b - 2 * c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}
function samples(png, width, height, scale, points, lines = []) {
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), width * scale, 'backing width');
  assert.equal(png.readUInt32BE(20), height * scale, 'backing height');
  assert.equal(png[24], 8);
  assert.ok(png[25] === 2 || png[25] === 6);
  assert.equal(png[28], 0);
  const channels = png[25] === 6 ? 4 : 3, stride = 1 + width * scale * channels;
  const chunks = [];
  for (let i = 8; i < png.length;) {
    const length = png.readUInt32BE(i);
    if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + length));
    i += 12 + length;
  }
  const size = height * scale * stride;
  const bytes = inflateSync(Buffer.concat(chunks), {maxOutputLength: size});
  assert.equal(bytes.length, size);
  for (let row = 0; row < size; row += stride) {
    const filter = bytes[row];
    assert.ok(filter <= 4);
    if (!filter) continue;
    for (let i = row + 1; i < row + stride; i++) {
      const left = i > row + channels ? bytes[i - channels] : 0;
      const up = row ? bytes[i - stride] : 0;
      const corner = row && i > row + channels ? bytes[i - stride - channels] : 0;
      bytes[i] += filter === 1 ? left : filter === 2 ? up :
        filter === 3 ? (left + up) >>> 1 : paeth(left, up, corner);
    }
  }
  const offset = (x, y) => Math.floor((y + .5) * scale) * stride + 1 + Math.floor((x + .5) * scale) * channels;
  // Require actual ink in each line box without baking a system font or
  // platform-specific antialiasing into the expected frame.
  for (const [start, end] of lines) {
    let darkPixels = 0;
    for (let y = start + 3; y < end - 3; y++) {
      for (let x = 0; x < 120; x++) {
        const pixel = offset(x, y);
        if (bytes[pixel] < 128 && bytes[pixel + 1] < 128 && bytes[pixel + 2] < 128) darkPixels++;
      }
    }
    assert.ok(darkPixels > 10, 'missing text between y=' + start + ' and y=' + end);
  }
  return points.map(([x, y]) => {
    const pixel = offset(x, y);
    if (channels === 4) assert.equal(bytes[pixel + 3], 255, 'transparent sample at ' + [x, y]);
    return [x, y, bytes.toString('hex', pixel, pixel + 3)];
  });
}

const pictureBoxes={'#art':[0,0,80,40],'#sized':[0,40,80,40],'#density':[0,80,80,40]};
// Each row gives an interior CSS pixel, 1×/2× reference colours and the
// maximum error in any one 8-bit channel. See docs/layout-tests.md.
const swatches = [
  ['corner', 26, 16, '82428a', '83428a', 2],
  ['tile', 229, 57, '734897', '734897', 2],
  ['stops', 287, 30, 'db7c13', 'da7d12', 2],
  ['backwards', 439, 37, '9c7755', '9a7757', 2],
  ['outside', 33, 80, '993c78', '983b78', 2],
  ['linear', 180, 90, 'a84ead', 'a84eae', 3],
  ['lab', 300, 90, '956199', '956199', 3],
  ['hue', 404, 86, 'afe61c', 'aee71c', 3],
  ['circle', 73, 151, '714899', '6f499a', 2],
  ['sweep', 175, 144, '8d4082', '8c3f82', 2],
  ['rings', 261, 145, '8a4084', '8d3f82', 2],
  ['stripes', 405, 167, 'da2540', 'db253f', 2],
  ['radial', 15, 205, '51851f', '51851e', 2],
  ['conic', 212, 228, '6e731d', '6e731e', 2],
  ['negative', 285, 210, '1567e7', '1567e7', 0],
  ['positive', 426, 200, 'e52237', 'e52237', 0],
  ['screen', 54, 259, 'af9cdd', 'ae9cdd', 2],
  ['layers', 195, 265, '603f6e', '5f3f6e', 2],
  ['isolated', 281, 258, '9d3a74', '9d3a74', 2],
  ['alpha', 419, 267, '7f6d48', '7f6d48', 2],
  ['hint', 44, 328, 'e29586', 'e29687', 2],
  ['padded', 133, 345, 'e52237', 'e52237', 2],
  ['jump', 258, 312, 'e52237', 'e52237', 0],
  ['collapsed', 415, 324, '1567e7', '1567e7', 0],
];
function checkFrame(frame, reference, spec, label) {
  if (!spec.swatches) return assert.deepEqual(frame, reference, label);
  assert.deepEqual(frame.boxes, reference.boxes, label);
  const errors = [];
  for (const [i, [id, x, y, , , tolerance]] of spec.swatches.entries()) {
    const expected = reference.points[i][2], actual = frame.points[i][2];
    const target = Buffer.from(expected, 'hex');
    const error = Math.max(...Array.from(Buffer.from(actual, 'hex'), (channel, j) => Math.abs(channel - target[j])));
    if (error > tolerance) errors.push({id, x, y, expected, actual, error, tolerance});
  }
  assert.deepEqual(errors, [], label);
}
const cases = [
  ...[1, 2].map(scale => ({
    title: 'gradient geometry and background blending at ' + scale + '×',
    file: 'gradient-blend', width: 480, height: 360, scale, swatches,
    boxes: Object.fromEntries(swatches.map(([id], i) => ['#' + id, [i % 4 * 120, Math.floor(i / 4) * 60, 120, 60]])),
    points: swatches.map(([_, x, y, one, two]) => [x, y, scale === 1 ? one : two]),
  })),
  {
    title:'density-corrected intrinsic sizes yield to author dimensions',file:'intrinsic',
    boxes:{'#dense':[0,0,40,20],'#choice':[0,20,120,60],'#override':[0,80,92,46],'#declared':[0,126,64,32]},
    points:[[10,12,'18599b'],[70,56,'25764b'],[48,112,'25764b'],[46,146,'bd5331']],
  },
  {
    title:'responsive images choose the first matching source and width candidate', file:'picture',
    width:400, boxes:pictureBoxes, points:[[18,20,'25764b'],[36,60,'25764b'],[60,100,'bd5331']],
  },
  {
    title:'responsive images switch source after a live resize', file:'picture',
    width:400,resize:680, selected:{art:'clay.svg',sized:'width-420.svg',density:'clay.svg'},
    boxes:pictureBoxes, points:[[18,20,'bd5331'],[36,60,'bd5331'],[60,100,'bd5331']],
  },
  {
    title:'responsive images select dense candidates for the same CSS box', file:'picture',
    width:400,scale:2,boxes:pictureBoxes,points:[[18,20,'18599b'],[36,60,'bd5331'],[60,100,'18599b']],
  },
  {
    title: 'flex growth, grid gaps and spanning tracks', file: 'tracks',
    boxes: {
      '#row': [0, 0, 364, 92], '#fixed': [14, 32, 32, 28], '#one': [54, 26, 96, 40],
      '#two': [158, 14, 192, 64], '#table': [0, 92, 344, 72], '#rail': [0, 92, 56, 72],
      '#title': [68, 92, 276, 22], '#left': [68, 120, 88, 44], '#right': [168, 120, 176, 44],
    },
    points: [[18, 42, '256f58'], [100, 38, 'f7b425'], [160, 18, 'b94d38'],
      [12, 155, '35515d'], [310, 98, '2f6f76'], [88, 128, '5379e2'], [230, 155, '563a84']],
  },
  {
    title: 'cascade layers, inherited variables and var() fallback', file: 'cascade',
    boxes: {'#tile': [13, 13, 160, 56], '#chip': [17, 17, 76, 24]},
    points: [[15, 20, '92c456'], [22, 21, 'fbda33'], [105, 43, '3a7286']],
  },
  {
    title: 'preserved segment breaks and explicit line height', file: 'lines',
    boxes: {'#verse': [0, 0, 240, 72, 'Ink\nand\nwater'], '#break': [0, 72, 240, 40, 'Line oneLine two'],
      '#rule': [0, 112, 240, 8]},
    lines: [[0, 24], [24, 48], [48, 72], [72, 92], [92, 112]],
    points: [[18, 115, '274179']],
  },
  {
    title: 'overflow clips paint while the SVG viewBox stays centred', file: 'paint',
    boxes: {'#cut': [0, 0, 112, 58], '#spill': [84, 16, 64, 52], '#mark': [0, 58, 180, 80]},
    points: [[10, 10, '30796d'], [95, 36, 'ee592b'], [110, 33, '182744'], [120, 36, 'f1efe1'],
      [44, 98, '6a3981'], [56, 64, '08a378'], [125, 131, '08a378'], [138, 98, '6a3981']],
  },
  {
    title: 'wide light viewport', file: 'viewport', width: 640,
    boxes: {'#meter': [12, 12, 296, 40]}, points: [[40, 40, '2f7634'], [42, 60, 'ffffff']],
  },
  {
    title: 'live resize reaches the inclusive max-width breakpoint', file: 'viewport', width: 640, resize: 400,
    boxes: {'#meter': [12, 12, 300, 40]}, points: [[310, 40, '2f7634'], [318, 40, 'ffffff']],
  },
  {
    title: 'dark colour preference changes the rule and fill', file: 'viewport', width: 640, dark: true,
    boxes: {'#meter': [12, 12, 296, 60]}, points: [[40, 60, '4c79f5']],
  },
  {
    title: 'device scaling keeps layout and media dimensions in CSS pixels', file: 'viewport',
    width: 400, dark: true, scale: 2,
    boxes: {'#meter': [12, 12, 300, 60]}, points: [[310, 65, '4c79f5'], [320, 65, 'ffffff']],
  },
];

async function chromiumFrame(filename, selectors, {width, height, resize, scale, dark, selected}) {
  const page = await browser.newPage({viewport: {width, height}, deviceScaleFactor: scale,
    colorScheme: dark ? 'dark' : 'light'});
  try {
    await page.goto(pathToFileURL(filename).href);
    if (resize) await page.setViewportSize({width: resize, height});
    // decode() can resolve against the old source while the viewport
    // change still awaits responsive-image selection in Chromium.
    if (selected) await page.waitForFunction(expected=>Object.entries(expected).every(([id,name])=>{
      const img=document.getElementById(id);
      return img.complete && img.currentSrc.endsWith('/'+name);
    }),selected,{timeout:10_000});
    const elements = await page.evaluate(async names => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(img=>img.decode()));
      return Object.fromEntries(names.map(name => [name, Array.from(document.querySelectorAll(name), node => {
        const {x, y, width, height} = node.getBoundingClientRect();
        return {x, y, width, height, text: node.textContent};
      })]));
    }, selectors);
    return {elements, png: await page.screenshot()};
  } finally {
    await page.close();
  }
}

for (const spec of cases) {
  test('native layout · ' + spec.title, {skip: !enabled && 'Set INK_WEB_RUST_TEST=1 to compile and run these fixtures'}, async () => {
    const screen = {width: 420, height: 200, scale: 1, dark: false, ...spec};
    const {width, height, scale, dark, resize, file, boxes, points} = screen;
    const finalWidth = resize ?? width;
    const filename = fileURLToPath(new URL('./layout-fixtures/' + file + '.html', import.meta.url));
    const selectors = Object.keys(boxes);
    const {report, png} = renderView(compileView(filename), {
      width, height, scale, dark, inspect: selectors,
      actions: resize ? [{type: 'resize', width: resize, height}] : [],
    });
    assert.equal(report.format, 'ink-web-frame-v1');
    assert.equal(report.width, finalWidth * scale);
    assert.equal(report.height, height * scale);
    assert.deepEqual(report.viewport, {width: finalWidth, height, scale, dark});
    function measure({elements, png}) {
      const rects = {};
      for (const selector of selectors) {
        assert.equal(elements[selector]?.length, 1, 'exactly one ' + selector);
        const [{x, y, width, height, text}] = elements[selector];
        rects[selector] = [x, y, width, height];
        if (boxes[selector].length === 5) rects[selector].push(text);
      }
      return {boxes: rects, points: samples(png, finalWidth, height, scale, points, spec.lines)};
    }
    const native = measure({elements: report.elements, png});
    checkFrame(native, {boxes, points}, spec, 'native vs expected layout and colours');
    if (browser) {
      const chromium = measure(await chromiumFrame(filename, selectors, screen));
      checkFrame(native, chromium, spec, 'native vs Chromium layout and colours');
    }
  });
}

// The two rotations cancel for the inner box. Transforming the enclosing
// rectangle after each ancestor would make that box artificially larger.
test('native client geometry · transformed fragments, nested scrolling and pointer hits',
  {skip: !enabled && 'Set INK_WEB_RUST_TEST=1 to compile and run these fixtures'}, async () => {
    const source = `<!doctype html>
      <style>
        body { margin:0; background:#fff; height:420px }
        div { position:absolute; width:40px; height:20px; background:#1866aa }
        #plain { left:10px; top:10px }
        #shift { left:10px; top:40px; translate:120px 20px }
        #pivot { left:80px; top:10px; transform-origin:0 0; transform:rotate(90deg) }
        #outer { left:220px; top:50px; width:70px; height:50px; transform-origin:0 0; transform:rotate(45deg) }
        #inner { left:10px; top:10px; transform-origin:0 0; transform:rotate(-45deg) }
        #inner:hover { background:#d03827 }
        #mirror { left:20px; top:115px; width:48px; transform-origin:0 0; transform:translateX(72px) scale(-1.5,1.25) }
        #content { left:126px; top:120px; width:40.5px; height:20.25px; border:4px solid #222; padding:6.25px; transform-box:content-box;
                   transform:translateX(50%) scaleX(1.5); transform-origin:0 0 }
        #fraction { left:246.5px; top:130px; width:45.5px; height:20.25px; transform:translate(50%,25%) }
        #scale { left:255.5px; top:155.25px; width:47.5px; height:17.5px; transform:scale(1.6,1.5) }
        #writing { left:272px; top:120px; width:90px; height:60px; writing-mode:vertical-rl }
        #physical { left:8px; top:6px; width:40.5px; height:20.25px; padding:2.25px 7px 4px 6.25px;
                    border:1px solid black; transform-origin:0 0; transform-box:content-box; transform:translateX(50%) scale(.75) }
        #collapsed { left:28px; top:50px; transform-origin:0 0; transform:scale(0,1) }
        #hidden { display:none; transform:translateX(45px) }
        #contents { display:contents; transform:translateY(62px) }
        #scroller { left:292px; top:12px; width:90px; height:80px; overflow:auto; background:#ddd }
        #track { left:0; top:0; height:200px; width:72px; background:#eee }
        #target { left:10px; top:66px; transform:translate(5px,10px) }
        #target:hover { background:#18aa66 }
        #fixed { position:fixed; left:30px; top:180px; transform:translateX(24px) }
      </style>
      <div id="plain"></div><div id="shift"></div><div id="pivot"></div>
      <div id="outer"><div id="inner"></div></div>
      <div id="mirror"></div><div id="content"></div>
      <div id="fraction"></div><div id="scale"></div>
      <div id="writing"><div id="physical"></div></div>
      <div id="collapsed"></div><div id="hidden"></div><div id="contents"></div>
      <div id="scroller"><div id="track"><div id="target"></div></div></div>
      <div id="fixed"></div>`;
    const boxes = {
      plain: [10, 10, 40, 20],
      shift: [130, 60, 40, 20],
      pivot: [60, 10, 20, 40],
      outer: [220 - 25 * Math.SQRT2, 50, 60 * Math.SQRT2, 60 * Math.SQRT2],
      inner: [220, 50 + 10 * Math.SQRT2, 40, 20],
      mirror: [20, 115, 72, 25],
      content: [141.125, 120, 91.5, 40.75],
      fraction: [269.25, 135.0625, 45.5, 20.25],
      scale: [241.25, 150.875, 76, 26.25],
      physical: [302.0625, 126.8125, 41.8125, 21.375],
      collapsed: [28, 50, 0, 20],
      hidden: [0, 0, 0, 0],
      contents: [0, 0, 0, 0],
      scroller: [292, 12, 90, 80],
      track: [292, 12, 72, 200],
      target: [307, 88, 40, 20],
      fixed: [54, 180, 40, 20],
    };
    const view = compileView('geometry.html', {source});
    const viewport = {width: 400, height: 230};
    const inspect = Object.keys(boxes).map(id => '#' + id);
    const steps = [
      {x: 246, y: 74, wheel: 0, inner: 0, top: 0, hit: 'inner', color: 'd03827'},
      {x: 320, y: 56, wheel: 40, inner: 40, top: 0, hit: 'target', color: '18aa66'},
      {x: 74, y: 187, wheel: 36, inner: 40, top: 36, hit: 'fixed', color: '1866aa'},
    ];
    // Chromium stores its client rectangles as floats. Allow 0.001 CSS px
    // of trigonometric and float rounding, including after composing matrices.
    function check(actual, expected, name) {
      for (const [i, key] of ['x', 'y', 'width', 'height'].entries()) {
        assert.ok(Math.abs(actual[key] - expected[i]) < .001,
          name + '.' + key + ' expected ' + expected[i] + ', got ' + actual[key]);
      }
    }
    for (const scale of [1, 2]) {
      const page = await browser?.newPage({viewport, deviceScaleFactor: scale});
      try {
        await page?.setContent(source);
        const actions = [];
        for (const step of steps) {
          const {x, y, wheel, hit, color, inner, top} = step;
          if (wheel) actions.push({type: 'wheel', x, y, dx: 0, dy: wheel});
          actions.push({type: 'move', x, y});
          const {report, png} = renderView(view, {...viewport, scale, actions, inspect});
          const point = [[x, y, color]];
          assert.deepEqual(samples(png, viewport.width, viewport.height, scale, point), point, hit);
          for (const [id, [left, y0, width, height]] of Object.entries(boxes)) {
            const stationary = id === 'fixed' || id === 'hidden' || id === 'contents';
            const dy = (stationary ? 0 : top) + (id === 'target' || id === 'track' ? inner : 0);
            check(report.elements['#' + id][0], [left, y0 - dy, width, height], id);
          }
          if (!page) continue;
          await page.evaluate(({inner, top}) => {
            document.getElementById('scroller').scrollTop = inner;
            window.scrollTo(0, top);
          }, step);
          await page.mouse.move(x, y);
          const expected = await page.evaluate(({x, y, inspect}) => ({
            hit: document.elementFromPoint(x, y)?.id,
            rects: inspect.map(selector => {
              const r = document.querySelector(selector).getBoundingClientRect();
              return [r.x, r.y, r.width, r.height];
            }),
          }), {x, y, inspect});
          assert.equal(expected.hit, hit);
          assert.deepEqual(samples(await page.screenshot(), viewport.width, viewport.height, scale, point), point, hit);
          inspect.forEach((selector, i) => check(report.elements[selector][0], expected.rects[i], selector));
        }
      } finally {
        await page?.close();
      }
    }
  });
