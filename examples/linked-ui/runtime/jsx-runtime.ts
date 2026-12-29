// A tiny, application-owned JSX vocabulary. Children are text or markup
// produced by these helpers. The application supplies its own trusted CSS.
type Markup = { html: string };
type Child = string | Markup;
type Attributes = { id?: string; href?: string; title?: string };

function escape(value: string) {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '&') result += '&amp;';
    else if (c === '<') result += '&lt;';
    else if (c === '>') result += '&gt;';
    else if (c === '"') result += '&quot;';
    else if (c === "'") result += '&#39;';
    else result += c;
  }
  return result;
}

function child(value: Child | undefined) {
  if (value === undefined) return '';
  return typeof value === 'string' ? escape(value) : value.html;
}

function element(tag: string, props: Attributes, body: string): Markup {
  if (tag !== 'main' && tag !== 'section' && tag !== 'p' && tag !== 'h1' &&
      tag !== 'span' && tag !== 'a') throw 'Unsupported tag';
  let attrs = '';
  if (props.id !== undefined) attrs += ' id="' + escape(props.id) + '"';
  if (props.title !== undefined) attrs += ' title="' + escape(props.title) + '"';
  if (props.href !== undefined) {
    if (tag !== 'a' || props.href[0] !== '#') throw 'Expected a local link';
    attrs += ' href="' + escape(props.href) + '"';
  }
  return {html: '<' + tag + attrs + '>' + body + '</' + tag + '>'};
}

export function jsx(tag: string, props: Attributes & {children?: Child}) {
  return element(tag, props, child(props.children));
}

export function jsxs(tag: string, props: Attributes & {children: Child[]}) {
  let body = '';
  for (let i = 0; i < props.children.length; i++) body += child(props.children[i]);
  return element(tag, props, body);
}

export function page(node: Markup, styles: string) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<title>Field notes</title><style>' + styles + '</style></head><body>' +
    node.html + '</body></html>';
}
