import test from 'node:test';
import assert from 'node:assert/strict';
import {compileView, renderView} from '../view.mjs';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {emitProjectInk} from '../index.mjs';
import {capture, build} from '../examples/linked-ui/build.mjs';

test('the card links both automatic helpers, its page function and its stylesheet', () => {
  const graph = capture();
  const ink = emitProjectInk(graph, {entries: ['render']});
  const entry = ink.intermediates.find(m => m.filename === graph.entry);
  assert.match(entry.source, /jsx as _jsx, jsxs as _jsxs.*["']\.\/runtime\/jsx-runtime["']/);
  assert.match(entry.source, /import \{ page \} from ['"]\.\/runtime\/jsx-runtime['"]/);
  assert.equal(ink.linkage.modules.length, 3);
  assert.equal(ink.linkage.imports.length, 4);
  assert.equal(ink.exports[0].source, 'render');
  assert.equal(ink.frontend.input_project, graph.identity);
});

// This example is a build-time handoff between two compilers. No
// template or script is passed as input to the resulting executable.
function paint(html, width, height, title) {
  const selectors = ['#card', '#title', '#link', '#moon', '#x'];
  const view = compileView('card.html', {source: html});
  const {report: frame, png} = renderView(view, {width, height, inspect: selectors});
  assert.equal(frame.format, 'ink-web-frame-v1');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), width);
  assert.equal(png.readUInt32BE(20), height);
  assert.deepEqual(frame.elements['#x'], []);
  const [card, heading, link, moon] = selectors.slice(0, 4).map(selector => {
    const matches = frame.elements[selector];
    assert.equal(matches.length, 1, selector);
    const box = matches[0];
    assert.ok(box.width > 0 && box.height > 0, selector);
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, selector);
    return box;
  });
  assert.equal(heading.text, title);
  assert.match(link.text, /^Find the meadow\s+→$/);
  assert.ok(heading.y + heading.height <= link.y);
  assert.ok(card.y + card.height >= link.y + link.height);
  return {card, heading, link, moon};
}

test('checked Ink escapes dynamic inputs before the HTML compiler emits native constructors',
  {skip: process.env.INK_WEB_RUST_TEST !== '1', timeout: 840_000}, t => {
    const dir = mkdtempSync(join(tmpdir(), 'ink-linked-ui-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const render = build(dir);
    const title = 'Dusk & fireflies';
    const html = render(title);
    assert.ok(html.startsWith('<!doctype html>') && html.endsWith('</html>'));
    assert.ok(html.includes('<h1 id="title">Dusk &amp; fireflies</h1>'));
    assert.ok(html.includes('href="#meadow"'));
    assert.doesNotMatch(html, /<script\b/i);
    const wide = paint(html, 880, 520, title);
    assert.ok(wide.heading.x + wide.heading.width < wide.moon.x);
    const narrow = paint(html, 390, 720, title);
    assert.ok(narrow.link.y + narrow.link.height < narrow.moon.y);
    assert.ok(narrow.card.width < wide.card.width);

    // Use the same compiled entry point with fresh UTF-16 arguments.
    const raw = `<em id="x">&'🎨</em>`;
    const encoded = '&lt;em id=&quot;x&quot;&gt;&amp;&#39;🎨&lt;/em&gt;';
    const escaped = render(raw);
    assert.ok(escaped.includes('<h1 id="title">' + encoded + '</h1>'));
    assert.ok(escaped.includes('title="' + encoded + '"'));
    assert.ok(!escaped.includes(raw));
    paint(escaped, 880, 520, raw);
    assert.throws(() => render(title, 'https://example.invalid/'), /Project threw Expected a local link/);
  });
