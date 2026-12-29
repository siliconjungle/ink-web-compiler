// Imported assets have already been read by the enclosing view graph.
// The CSS compiler never opens paths, follows URLs or touches the network.
import {raise} from '@ink/raising-css';
import {ident, lexer} from 'css-tree';
import {comma, float, id, isFunc, location, positive, quote, split, variants, vector} from './common.mjs';

const imageTypes = new Set('image/png image/jpeg image/gif image/webp image/svg+xml image/avif image/x-icon'.split(' '));
const fontTypes = new Map([
  ['font/woff2','woff2'],['font/woff','woff'],['font/ttf','truetype'],['font/otf','opentype'],
  ['application/font-woff','woff'],['application/font-woff2','woff2'],['application/x-font-ttf','truetype'],
]);
const formats = variants('woff woff2 truetype opentype collection');
const displays = variants('auto block swap fallback optional');
const widths = variants('normal condensed ultra-condensed extra-condensed semi-condensed semi-expanded expanded extra-expanded ultra-expanded');

function resource(c,node,font) {
  c.check(node?.type === 'Url',node,'Expected a bundled URL');
  // Variable substitutions retain their own definition locations for
  // diagnostics. Resolve URL tokens relative to the consuming declaration.
  const base=c.current?.loc?.source ?? node.loc?.source ?? c.unit.filename;
  const value = c.resource ? c.resource(node.value,base) : node.value;
  if (!/^data:/i.test(value)) c.error(node,'Expected a bundled data URI','css-native-resource');
  const comma = value.indexOf(',');
  c.check(comma > 5 && comma + 1 < value.length,node,'Incomplete data URI');
  const [mime,...parameters] = value.slice(5,comma).toLowerCase().split(';');
  if (!(font ? fontTypes : imageTypes).has(mime)) c.error(node,'Unsupported data URI media type ' + mime,'css-native-resource');
  if (parameters.includes('base64')) {
    const data = value.slice(comma+1);
    c.check(parameters.at(-1) === 'base64' && /^[\da-z+/]+={0,2}$/i.test(data) && data.length % 4 !== 1,
      node,'Invalid base64 data URI');
  } else {
    c.check(!font && mime === 'image/svg+xml',node,'Use a base64-encoded binary asset');
  }
  let url;
  try { url = new URL(value); } catch { c.error(node,'Invalid data URI','css-native-resource'); }
  return {uri:quote(url.href),mime};
}

export function imageUrl(c,node) {
  const uri=c.featureTest ? quote(node.value) : resource(c,node,false).uri;
  return 'css::v::Image::Url(css::data_uri(' + uri + '))';
}

function familyName(c,nodes) {
  const string = nodes.length === 1 && nodes[0].type === 'String';
  c.check(string || (nodes.length && nodes.every(n => n.type === 'Identifier')),nodes[0],'Expected a font family');
  const value = string ? nodes[0].value : nodes.map(n => ident.decode(n.name)).join(' ');
  return 'css::font_name(' + quote(value) + ', ' + string + ')';
}

function sources(c,nodes) {
  let bundled = false;
  const src = split(nodes).map(group => {
    const [first, hint] = group;
    if (isFunc(first,'local') && group.length === 1) return 'css::font::Source::Local(' + familyName(c,first.children) + ')';
    const {uri,mime} = resource(c,first,true);
    if (group.length > 2 || (hint && (!isFunc(hint,'format') || hint.children.length !== 1))) {
      c.error(first,'Unsupported font format or technology list');
    }
    const format = hint ? hint.children[0] : null;
    const key = format ? (format.type === 'String' ? format.value.toLowerCase() : id(format)) : fontTypes.get(mime);
    if (!formats.has(key)) c.error(first,'Unsupported font format ' + key);
    bundled = true;
    return 'css::font_file(' + uri + ', css::font::FontFaceSourceFormatKeyword::' + formats.get(key) + ')';
  });
  // Blitz does not resolve a local() face through its resource loader.
  if (!bundled) c.error(nodes[0],'A font-face rule needs a bundled font source');
  return 'css::font::SourceList(' + vector(src) + ')';
}

function weight(c,node) {
  const key = id(node);
  const kind = key === 'normal' ? 'Normal' : key === 'bold' ? 'Bold' :
    'Weight(css::v::Number::new(' + float(c.number(node,1,1000)) + '))';
  return 'css::Weight::' + kind;
}

function percentage(c,node) {
  c.check(node?.type === 'Percentage',node,'Expected a percentage');
  return positive('css::v::Percentage::new(' + c.scalar(node,0,Infinity,.01) + ')');
}

export function fontWidth(c,node) {
  const key = id(node);
  return 'css::v::FontWidth::' + (widths.has(key) ? 'Keyword(css::v::font::FontWidthKeyword::' + widths.get(key) + ')' :
    'Width(' + percentage(c,node) + ')');
}

function descriptor(c,name,nodes) {
  const [first,second=first] = nodes;
  switch (name) {
    case 'font-family': return familyName(c,nodes);
    case 'src': return sources(c,nodes);
    case 'font-weight': return 'css::font::FontWeightRange(' + weight(c,first) + ', ' + weight(c,second) + ')';
    case 'font-stretch': return 'css::font::FontWidthRange(' + fontWidth(c,first) + ', ' + fontWidth(c,second) + ')';
    case 'font-display': {
      const mode = displays.get(id(first));
      if (!mode) c.error(first,'Unsupported font-display');
      return 'css::font::FontDisplay::' + mode;
    }
    case 'font-style': {
      if (id(first) === 'italic') return 'css::font::FontStyleRange::Italic';
      const angle = n => 'css::v::Angle::from_degrees(' + float(n ? c.angle(n) : id(first) === 'oblique' ? 14 : 0) + ')';
      return 'css::font::FontStyleRange::Oblique(' + angle(nodes[1]) + ', ' + angle(nodes[2] ?? nodes[1]) + ')';
    }
    case 'unicode-range': {
      const ranges = nodes.filter(n => !comma(n));
      c.check(ranges.every(n => n.type === 'UnicodeRange'),first,'Invalid unicode-range tokens');
      let unit;
      try { unit = raise(ranges.map(n=>n.value).join(','),{context:'unicodeRange',filename:c.unit.filename}); }
      catch (error) { c.error(first,error.message,'css-native-value'); }
      return vector(unit.tree.ranges.map(r => 'css::UnicodeRange { start: ' + r.first + ', end: ' + r.last + ' }'));
    }
    case 'size-adjust': return percentage(c,first);
    case 'ascent-override': case 'descent-override': case 'line-gap-override':
      return 'css::font::MetricsOverride::' + (id(first) === 'normal' ? 'Normal' : 'Override(' + percentage(c,first) + ')');
    default: c.error(first,'Unsupported font descriptor ' + name);
  }
}

export function fontFace(c,node,parent) {
  c.check(!parent && node.block && !node.prelude,node,'Expected a top-level @font-face block');
  const result = new Map();
  for (const part of node.block.children) {
    if (part.type === 'Comment') continue;
    c.current=part;
    c.check(part.type === 'Declaration' && !part.important && part.value.type === 'Value',part,'Invalid font descriptor');
    const key = ident.decode(part.property).toLowerCase();
    const name = key === 'font-width' ? 'font-stretch' : key;
    c.check(!lexer.matchAtruleDescriptor('font-face',name,part.value).error,part,'Invalid font descriptor ' + name);
    const field = name === 'font-stretch' ? 'font_width' : name.replaceAll('-','_');
    result.set(field,descriptor(c,name,part.value.children));
  }
  c.check(result.has('font_family') && result.has('src'),node,'A font face requires font-family and src');
  const entries = [...result].map(([k,v]) => k + ': Some(' + v + ')');
  c.count.declarations += entries.length;
  c.count.rules++;
  return 'css::Rule::Font(Box::new(css::font::Descriptors { ' + entries.join(', ') + ', ..Default::default() }), ' + location(node) + ')';
}
