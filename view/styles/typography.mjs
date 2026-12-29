// CSS fonts, inline formatting and marker shorthands. The caller expands
// resets through Stylo's actual list of longhands before setting these fields.
import {ident} from 'css-tree';
import {id, isFunc, keyword, quote, split, vector, pascal, positive, boxed} from './common.mjs';
import {math} from './math.mjs';
import {enumProperties, flagProperties, fontSizes, whitespace} from './properties.mjs';

const widths = new Set('ultra-condensed extra-condensed condensed semi-condensed semi-expanded expanded extra-expanded ultra-expanded'.split(' '));
const variants = ['caps','position','emoji','ligatures','east-asian','numeric'].map(name=>'font-variant-'+name);

export function font(c,nodes,put) {
  const parts = nodes.slice();
  while (parts.length) {
    const first = parts[0], name = id(first);
    if (c.isMath(first) && !math(c,[first]).length) {
      put('font-weight',parts.shift());
      continue;
    }
    if (['Dimension','Percentage','Function'].includes(first.type) ||
        first.type === 'Number' && Number(first.value) === 0 ||
        fontSizes.has(name) || ['larger','smaller'].includes(name)) break;
    parts.shift();
    if (name === 'normal') continue;
    if (first.type === 'Number' || ['bold','bolder','lighter'].includes(name)) put('font-weight',first);
    else if (name === 'oblique' && /^(?:deg|grad|rad|turn)$/i.test(parts[0]?.unit)) put('font-style',[first,parts.shift()]);
    else if (['italic','oblique'].includes(name)) put('font-style',first);
    else if (name === 'small-caps') put('font-variant-caps',first);
    else if (widths.has(name)) put('font-width',first);
    else c.error(first,'Unsupported font shorthand component');
  }
  c.check(parts.length >= 2,nodes[0],'Expected a font size and family');
  put('font-size',parts.shift());
  if (parts[0]?.type === 'Operator' && parts[0].value.trim() === '/') {
    c.check(parts.length >= 3,parts[0],'Expected a line height and family');
    parts.shift();
    put('line-height',parts.shift());
  }
  put('font-family',parts);
}

export function fontVariant(c,nodes,put) {
  if (nodes.length === 1 && id(nodes[0]) === 'normal') return;
  const groups = new Map();
  for (const node of nodes) {
    const key = variants.find(k => (flagProperties.get(k) ?? enumProperties.get(k)?.names)?.has(id(node)));
    if (!key) c.error(node,'Unsupported font variant');
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(node);
  }
  for (const [key,group] of groups) put(key,group);
}

export function settings(c,nodes,variation) {
  const values = nodes.length === 1 && id(nodes[0]) === 'normal' ? [] : split(nodes).map(group => {
    const [tag,amount] = group;
    c.check(tag?.type === 'String' && /^[\x20-\x7e]{4}$/.test(tag.value),tag,'OpenType tags require four printable ASCII characters');
    c.check(group.length <= 2 && (!variation || amount),tag,'Invalid font setting');
    const code = [...tag.value].reduce((n,ch)=>n*256+ch.charCodeAt(0),0);
    const kind = variation ? 'VariationValue' : 'FeatureTagValue';
    let value;
    if (variation) value = c.numberValue(amount);
    else {
      const count = !amount || id(amount)==='on' ? 1 : id(amount)==='off' ? 0 : c.integerValue(amount,0);
      value = 'css::v::Integer::new(' + count + ')';
    }
    return 'css::g::font::'+kind+' { tag: css::g::font::FontTag('+code+'), value: '+value+' }';
  });
  return values.length ? 'css::g::font::FontSettings('+vector(values)+'.into_iter().collect())' : 'css::g::font::FontSettings::normal()';
}

// css-tree accepts string markers but does not recognize symbols(). Check
// shorthand slot placement using the same grammar, then validate the actual
// function in listType. The original tokens still feed the declaration.
export function markerGrammar(property,tokens) {
  if (property !== 'list-style' && property !== 'list-style-type') return tokens;
  return tokens.map(n=>isFunc(n,'symbols') ? {type:'String',value:'*'} : n);
}

const markerNames = new Map('disc circle square disclosure-open disclosure-closed decimal cjk-decimal lower-alpha upper-alpha'
  .split(' ').map(s=>[s,s]));
markerNames.set('lower-latin','lower-alpha');
markerNames.set('upper-latin','upper-alpha');

export function listType(c,node) {
  if (id(node) === 'none') return 'css::v::ListStyleType::none()';
  if (node.type === 'String') return 'css::v::ListStyleType(css::CounterStyle::String('+quote(node.value)+'.into()))';
  if (isFunc(node,'symbols')) {
    const [type,...symbols] = node.children;
    c.check(id(type)==='cyclic',node,'Native symbols() requires the cyclic system');
    c.check(symbols.length && symbols.every(n=>n.type==='String'),node,'Expected one or more string markers');
    // Blitz uses the symbol literally. CSS Counter Styles 3 specifies a
    // single-space suffix for an anonymous style, unlike a string marker.
    return 'css::cyclic_markers(&['+symbols.map(n=>quote(n.value+' ')).join(', ')+'])';
  }
  c.check(node.type === 'Identifier',node,'Unsupported counter style');
  const name=markerNames.get(id(node)) ?? ident.decode(node.name);
  return 'css::v::ListStyleType(css::CounterStyle::Name(css::CustomIdent('+quote(name)+'.into())))';
}

export function lineClamp(c,nodes,legacy) {
  if (id(nodes[0]) === 'none') return 'css::v::LineClamp::none()';
  const lines = nodes.find(n => n.type === 'Number');
  const names = nodes.map(id);
  const text = nodes.find(n => n.type === 'String');
  c.check(lines || !legacy,nodes[0],'Expected a positive line count');
  c.check(nodes.every(n => n === lines || n === text || ['auto','no-ellipsis','-webkit-legacy'].includes(id(n))),
    nodes[0],'Unsupported line clamp');
  const count = lines && c.integer(lines.value,lines);
  if (lines) c.check(count > 0,lines,'Expected a positive line count');
  const max = lines ? 'lines(css::g::GreaterThanOrEqualToOne(css::v::Integer::new('+count+')), '+names.includes('auto')+')' : 'auto()';
  const ellipsis = text ? 'String('+quote(text.value)+'.into())' : names.includes('no-ellipsis') ? 'NoEllipsis' : 'Ellipsis';
  return 'css::v::LineClamp { max_lines: css::g::box_::MaxLines::'+max+
    ', block_ellipsis: css::g::box_::BlockEllipsis::'+ellipsis+', webkit_legacy: '+(legacy || names.includes('-webkit-legacy'))+' }';
}

export function listStyle(c,nodes,put) {
  let none = 0, type, image;
  for (const node of nodes) {
    if (id(node)==='none') none++;
    else if (enumProperties.get('list-style-position').names.has(id(node))) put('list-style-position',node);
    else if (node.type === 'Url' || (node.type === 'Function' && !isFunc(node,'symbols'))) image = node;
    else type = node;
  }
  // A single "none" can consume either slot, or both if both are omitted.
  c.check(none <= 2 - Number(!!type) - Number(!!image),nodes[0],'Ambiguous list-style values');
  if (image || none) put('list-style-image', image ?? keyword('none'));
  if (type || none) put('list-style-type',type ?? keyword('none'));
}

export function inlineText(c,property,nodes,put) {
  if (property === 'white-space' && nodes.length === 1 && whitespace.has(id(nodes[0]))) {
    const [collapse,wrap] = whitespace.get(id(nodes[0]));
    put('white-space-collapse',keyword(collapse));
    put('text-wrap-mode',keyword(wrap));
    return;
  }
  const lines = [];
  for (const node of nodes) {
    const name = id(node);
    const has = key => enumProperties.get(key).names.has(name);
    switch (property) {
      case 'vertical-align':
        put(has('alignment-baseline') ? 'alignment-baseline' : has('baseline-source') ? 'baseline-source' : 'baseline-shift',node);
        break;
      case 'white-space':
        if (has('white-space-collapse')) put('white-space-collapse',node);
        else if (has('text-wrap-mode')) put('text-wrap-mode',node);
        else c.error(node,'Unsupported white-space mode');
        break;
      case 'text-wrap':
        put(has('text-wrap-mode') ? 'text-wrap-mode' : 'text-wrap-style',node);
        break;
      case 'text-decoration':
        if (flagProperties.get('text-decoration-line').has(name)) lines.push(node);
        else if (has('text-decoration-style')) put('text-decoration-style',node);
        else if (['auto','from-font'].includes(name) || ['Dimension','Number','Percentage'].includes(node.type) || c.isMath(node)) {
          put('text-decoration-thickness',node);
        } else put('text-decoration-color',node);
        break;
    }
  }
  if (lines.length) put('text-decoration-line',lines);
}

const syntheses = ['weight','style','small-caps','position'];
const shapes = new Set(['circle','double-circle','dot','triangle','sesame']);
const fillModes = new Set(['open','filled']);
const sizeMetrics = new Set(['ex-height','cap-height','ch-width','ic-width','ic-height']);

export function typeShorthand(c,property,nodes,put) {
  if (property==='columns') {
    // "auto" may stand for either omitted field. The shorthand reset has
    // already set both fields to auto, so only explicit sizes/counts remain.
    const seen=new Set();
    for (const node of nodes) {
      if (id(node)==='auto') continue;
      if (node.type==='Operator') c.error(node,'A column height is unsupported by this layout engine');
      const count=node.type==='Number' && Number(node.value)!==0 || c.isMath(node) && !math(c,[node]).length;
      const field=count ? 'column-count' : 'column-width';
      c.check(!seen.has(field),node,'Duplicate '+field);
      seen.add(field);
      put(field,node);
    }
    return;
  }
  if (property==='font-synthesis') {
    const enabled=new Set(nodes.map(id));
    for (const field of syntheses) {
      put('font-synthesis-'+field,keyword(enabled.has(field) ? 'auto' : 'none'));
    }
    return;
  }
  const style=[];
  for (const node of nodes) {
    const name=id(node);
    if (node.type==='String' || name==='none' || shapes.has(name) || fillModes.has(name)) style.push(node);
    else put('text-emphasis-color',node);
  }
  if (style.length) put('text-emphasis-style',style);
}

export function typeValue(c,property,nodes) {
  const [first,second,third]=nodes, name=id(first);
  switch (property) {
    case 'font-size-adjust': {
      if (name==='none') return 'css::v::FontSizeAdjust::None';
      const metric=second ? name : 'ex-height';
      c.check(sizeMetrics.has(metric),first,'Unknown size-adjust metric');
      const factor=second ?? first;
      const value=id(factor)==='from-font' ? 'FromFont' : 'Number('+positive(c.numberValue(factor,true))+')';
      return 'css::v::FontSizeAdjust::'+pascal(metric)+'(css::v::font::FontSizeAdjustFactor::'+value+')';
    }
    case 'column-count': {
      if (name==='auto') return 'css::v::ColumnCount::Auto';
      const count='css::v::Integer::new('+c.integerValue(first,1)+')';
      return 'css::v::ColumnCount::Integer(css::g::GreaterThanOrEqualToOne('+count+'))';
    }
    case 'column-width':
      return 'css::v::length::NonNegativeLengthOrAuto::'+
        (name==='auto' ? 'Auto' : 'LengthPercentage('+positive(c.length(first,true))+')');
    case 'tab-size': {
      const num=first.type==='Number' || c.isMath(first) && !math(c,[first]).length;
      return 'css::v::NonNegativeLengthOrNumber::'+(num ? 'Number(' : 'Length(')+
        positive(num ? c.numberValue(first,true) : c.length(first,true))+')';
    }
    case 'hyphenate-character':
      if (name==='auto') return 'css::v::HyphenateCharacter::Auto';
      c.check(first.type==='String',first,'Expected a hyphen string');
      return 'css::v::HyphenateCharacter::String('+quote(first.value)+'.to_owned().into())';
    case 'hyphenate-limit-chars': {
      const count=node=>'css::g::text::NumberOrAuto::'+(!node || id(node)==='auto' ? 'Auto' :
        'Number(css::v::Integer::new('+c.integerValue(node,1)+'))');
      return boxed('css::v::HyphenateLimitChars { total_word_length: '+count(first)+
        ', pre_hyphen_length: '+count(second)+', post_hyphen_length: '+count(third ?? second)+' }');
    }
    case 'initial-letter': {
      if (name==='normal') return 'css::v::InitialLetter::normal()';
      const sink=second ? c.integerValue(second,1) : '0';
      return 'css::v::InitialLetter { size: css::v::Number::new('+c.scalar(first,1)+'), sink: css::v::Integer::new('+sink+') }';
    }
    case 'text-emphasis-color': return c.color(first);
    case 'text-emphasis-style': {
      const base='css::v::TextEmphasisStyle::';
      if (name==='none') return base+'None';
      if (first.type==='String') return base+'String('+quote(first.value)+'.to_owned().into())';
      const tokens=nodes.map(id);
      const fill=tokens.find(n=>fillModes.has(n)), shape=tokens.find(n=>shapes.has(n));
      c.check(Number(!!fill)+Number(!!shape)===tokens.length,first,'Unknown emphasis mark');
      const mark=shape ? 'Some(css::v::text::TextEmphasisShapeKeyword::'+pascal(shape)+')' : 'None';
      return base+'Keyword { fill: css::v::text::TextEmphasisFillMode::'+pascal(fill ?? 'filled')+', shape: '+mark+' }';
    }
    case 'text-emphasis-position': {
      const tokens=nodes.map(id);
      const side=tokens.includes('over') ? 'OVER' : tokens.includes('under') ? 'UNDER' : '';
      c.check(side,first,'Expected over or under for text emphasis');
      return 'css::v::TextEmphasisPosition::'+side+(tokens.includes('left') ? ' | css::v::TextEmphasisPosition::LEFT' : '');
    }
  }
  c.error(first,'Unsupported value for '+property);
}
