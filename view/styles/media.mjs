import {float, id} from './common.mjs';
import {math} from './math.mjs';

const features = new Map([['width','m.width'],['height','m.height'],['resolution','m.scale'],
  ['aspect-ratio','(m.width / m.height)']]);

// The boolean form of a discrete feature matches unless its value is
// "none" or "no-preference". A hybrid device can have multiple any-pointer
// matches. Do not collapse the union into a single primary pointer.
function flag(expression,on,off) {
  return {boolean:expression, [on]:expression, [off]:'!'+expression};
}
function pointer(field) {
  return {boolean:'!'+field+'.is_empty()',none:field+'.is_empty()',
    fine:field+'.contains(css::Pointer::FINE)',coarse:field+'.contains(css::Pointer::COARSE)'};
}
const discrete = new Map([
  ['prefers-color-scheme',{boolean:'true',dark:'m.dark',light:'!m.dark'}],
  ['orientation',{boolean:'true',portrait:'m.width <= m.height',landscape:'m.width > m.height'}],
  ['prefers-reduced-motion',flag('m.reduced_motion','reduce','no-preference')],
  ['prefers-reduced-transparency',flag('m.reduced_transparency','reduce','no-preference')],
  ['forced-colors',flag('m.forced_colors','active','none')],
  ['prefers-contrast',{boolean:'m.contrast != css::Contrast::NoPreference',
    'no-preference':'m.contrast == css::Contrast::NoPreference',less:'m.contrast == css::Contrast::Less',
    more:'m.contrast == css::Contrast::More',custom:'m.contrast == css::Contrast::Custom'}],
  ['pointer',pointer('m.pointer')],['any-pointer',pointer('m.any_pointer')],
  ['hover',flag('m.pointer.contains(css::Pointer::HOVER)','hover','none')],
  ['any-hover',flag('m.any_pointer.contains(css::Pointer::HOVER)','hover','none')],
]);

// Media lengths resolve against the initial font size and the viewport,
// independent of author changes to the root's own font size or writing mode.
function length(ctx,node) {
  const unit = node.unit?.toLowerCase();
  if (['em','rem'].includes(unit)) return float(ctx.number(node)*16);
  const viewport = /^[lsd]?v(w|h|i|b|min|max)$/.exec(unit);
  if (viewport) {
    const dimension = {w:'m.width',h:'m.height',i:'m.width',b:'m.height',
      min:'m.width.min(m.height)',max:'m.width.max(m.height)'}[viewport[1]];
    return dimension + ' * ' + float(ctx.number(node)/100);
  }
  return float(ctx.pixels(node,false));
}

export function mediaOperand(ctx,node,feature) {
  if (id(node)) {
    ctx.check(id(node) === feature,node,'Expected a value for the media feature');
    return features.get(feature);
  }
  if (feature === 'aspect-ratio') {
    const [a,b] = node.type === 'Ratio' ? [node.left,node.right] : [node,null];
    ctx.check(a?.type === 'Number' && (!b || b.type === 'Number'),node,'Expected a media aspect ratio');
    const width=ctx.number(a,0), height=b ? ctx.number(b,0) : 1;
    ctx.check(width || height,node,'Undefined media aspect ratio');
    return '(' + float(width) + ' / ' + float(height) + ')';
  }
  if (feature !== 'resolution') {
    if (node.type !== 'Function') return length(ctx,node);
    const properties=Object.assign(Object.create(ctx),{
      budget:ctx.budget.bind(ctx),
      lengthUnit:n=>'css::v::NoCalcLength::from_px('+length(ctx,n)+')',
    });
    const value=math(properties,[node]);
    ctx.check(value.length && !value.percent,node,'Expected a media length without percentages');
    return 'css::media_length('+value.rust+')';
  }
  const scale = {dppx:1, dpi:1/96, dpcm:2.54/96, x:1}[node.unit?.toLowerCase()];
  if (node.type !== 'Dimension' || typeof scale !== 'number') ctx.error(node,'Expected a resolution');
  return float(ctx.number(node,0) * scale);
}

export function media(ctx, node) {
  const sub = x => '(' + media(ctx, x) + ')';
  switch (node.type) {
    case 'MediaQueryList':
      return node.children.length === 1 ? media(ctx, node.children[0]) : node.children.map(sub).join(' || ');
    case 'MediaQuery': {
      const type = node.mediaType?.toLowerCase();
      ctx.check(!type || ['all','screen','print','speech'].includes(type), node, 'Unsupported media type');
      let expr = !type || type === 'all' ? 'true' :
        type === 'speech' ? 'false' : 'm.media_type == css::MediaType::'+type+'()';
      if (node.condition && expr !== 'false') {
        expr = expr === 'true' ? media(ctx,node.condition) : expr+' && '+sub(node.condition);
      }
      return node.modifier?.toLowerCase() === 'not' ? '!(' + expr + ')' : expr;
    }
    case 'Condition': {
      if (node.children.length === 1) return media(ctx, node.children[0]);
      const items = node.children;
      if (id(items[0]) === 'not') {
        ctx.check(items.length === 2,node,'A negated condition requires one query');
        return '!'+sub(items[1]);
      }
      const op = id(items[1]);
      ctx.check(['and','or'].includes(op) && items.length%2 === 1 &&
        items.every((x,i)=>i%2===0 || id(x)===op),node,'Mixed media operators need parentheses');
      return items.filter((_,i)=>i%2===0).map(sub).join(op === 'and' ? ' && ' : ' || ');
    }
    case 'Feature': {
      const feature = node.name.toLowerCase();
      const key = feature.replace(/^(min|max)-/, '');
      const choices = discrete.get(feature);
      if (choices) {
        if (!node.value) return choices.boolean;
        const choice = id(node.value);
        ctx.check(choice !== 'boolean' && Object.hasOwn(choices,choice),node,'Invalid value for '+feature);
        return choices[choice];
      }
      if (features.has(key)) {
        const operand = features.get(key);
        if (!node.value && feature === key) return operand + ' != 0f32';
        ctx.check(node.value && !id(node.value),node,'Media feature needs a value');
        const comparison = feature.startsWith('min-') ? '>=' : feature.startsWith('max-') ? '<=' : '==';
        return operand + ' ' + comparison + ' ' + mediaOperand(ctx, node.value,key);
      }
      break;
    }
    case 'FeatureRange': {
      const keys = [node.left,node.middle,node.right].filter(n => n?.type === 'Identifier');
      ctx.check(keys.length === 1 && features.has(id(keys[0])),node,'Expected one media feature in range');
      if (node.right) ctx.check(node.middle === keys[0] && ['<','>'].includes(node.leftComparison?.[0]) &&
        node.leftComparison[0] === node.rightComparison?.[0],node,'Media range comparisons must have the same direction');
      const feature = id(keys[0]);
      const cmp = (a, op, b) => {
        ctx.check(['<','>','=','<=','>='].includes(op), node, 'Invalid media range comparison');
        return mediaOperand(ctx, a,feature) + ' ' + (op === '=' ? '==' : op) + ' ' + mediaOperand(ctx, b,feature);
      };
      const left = cmp(node.left, node.leftComparison, node.middle);
      return node.right ? left + ' && ' + cmp(node.middle, node.rightComparison, node.right) : left;
    }
  }
  ctx.error(node, 'Unsupported media feature ' + (node.name ?? node.type));
}

export function mediaRule(predicates, body) {
  const test = predicates.length === 1 ? predicates[0] : predicates.map(m => '(' + m + ')').join(' && ');
  return 'css::Rule::Media(|' + (test.includes('m.') ? 'm' : '_') + '| ' + test + ', ' + body + ')';
}
