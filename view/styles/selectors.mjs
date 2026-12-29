import {ident} from 'css-tree';
import {WebDiagnostic} from '@ink/web-ir';
import {variants, pascal, vector, quote, id} from './common.mjs';

const attrOperators = new Map(Object.entries({
  '=': 'Equal', '~=': 'Includes', '|=': 'DashMatch', '^=': 'Prefix', '$=': 'Suffix', '*=': 'Substring',
}));
const attrDefaultInsensitive = new Set(('accept accept-charset align alink axis bgcolor charset checked clear codetype ' +
  'color compact declare defer dir direction disabled enctype face frame hreflang http-equiv lang language link media ' +
  'method multiple nohref noresize noshade nowrap readonly rel rev rules scope scrolling selected shape target text type ' +
  'valign valuetype vlink').split(' '));
const combinators = new Map([[' ', 'Descendant'], ['>', 'Child'], ['~', 'LaterSibling'], ['+', 'NextSibling']]);
const states = variants('active any-link autofill checked default defined disabled enabled focus focus-visible focus-within fullscreen hover in-range indeterminate invalid link modal open optional out-of-range placeholder-shown popover-open read-only read-write required target user-invalid user-valid valid visited');
const groups = new Map([['is', 'Is'], ['where', 'Where'], ['not', 'Negation']]);
const edges = new Map(['child', 'last-child', 'of-type', 'last-of-type'].map(k => ['nth-' + k, pascal(k)]));
const universal = variants('root empty scope');
export const scopeParent = Symbol('scope');

function qualified(ctx,raw,node) {
  // Decode after identifying a namespace delimiter so an escaped vertical
  // bar in a local name stays part of the name.
  const prefix = raw.startsWith('*|') ? '*' : raw.startsWith('|') ? '' : null;
  const local = prefix===null ? raw : raw.slice(prefix.length+1);
  if (local.replace(/\\./g,'').includes('|')) ctx.error(node,'Named namespaces need a namespace binding');
  const name=ident.decode(local);
  return {prefix,name,lower:name.replace(/[A-Z]/g,s=>s.toLowerCase()),universal:local==='*'};
}

const hasParent = node => node.type === 'NestingSelector' || node.children?.some(hasParent) ||
  node.selector && hasParent(node.selector);

export function compileSelectors(ctx, list, parent = null, relative = false, argument = false, forgiving = false) {
  ctx.check(list?.type === 'SelectorList' && (forgiving || list.children.length), list, 'Expected a selector list');
  const emit = sel => {
    ctx.check(sel?.type==='Selector',sel,'Expected a valid selector');
    ctx.count.selectors++;
    ctx.budget(sel, sel.children.length);
    const parts = [];
    const scoped = parent === scopeParent && !argument;
    let compound = scoped && sel.children[0]?.type === 'Combinator';
    if (relative) {
      parts.push('css::Part::RelativeSelectorAnchor');
      if (sel.children[0]?.type === 'Combinator') compound = true;
      else parts.push('css::Part::Combinator(css::Combinator::Descendant)');
    }
    if (parent && parent !== scopeParent) ctx.budget(sel,Math.ceil(parent.length / 32) * (1 + sel.children.filter(n => n.type === 'NestingSelector').length));
    if (parent && !scoped && !argument && !hasParent(sel)) {
      parts.push('css::Part::Is(' + parent + ')');
      compound = true;
      if (sel.children[0]?.type !== 'Combinator') {
        parts.push('css::Part::Combinator(css::Combinator::Descendant)');
        compound = false;
      }
    }
    for (const node of sel.children) {
      const name = node.name && typeof node.name === 'string' ? ident.decode(node.name) : '';
      if (node.type === 'Combinator') {
        ctx.check(compound && combinators.has(node.name), node, 'Invalid selector combinator');
        parts.push('css::Part::Combinator(css::Combinator::' + combinators.get(node.name) + ')');
        compound = false;
        continue;
      }
      switch (node.type) {
        case 'ContainerGuard':
          parts.push('css::container::guard('+node.index+', '+node.pseudo+')');
          break;
        case 'NestingSelector':
          ctx.check(parent, node, 'Nesting selector requires an enclosing rule');
          parts.push(parent === scopeParent ? 'css::Part::ParentSelector' : 'css::Part::Is(' + parent + ')');
          break;
        case 'TypeSelector': {
          ctx.check(!compound, node, 'A type selector must start its compound');
          const tag=qualified(ctx,node.name,node);
          if (tag.prefix!==null) parts.push('css::Part::Explicit'+(tag.prefix==='*' ? 'Any' : 'No')+'Namespace');
          parts.push(tag.universal ? 'css::Part::ExplicitUniversalType' :
            'css::Part::LocalName(css::LocalName { name: ' + quote(tag.name) + '.into(), lower_name: ' +
            quote(tag.lower) + '.into() })');
          break;
        }
        case 'IdSelector':
        case 'ClassSelector':
          parts.push('css::Part::' + (node.type === 'IdSelector' ? 'ID' : 'Class') + '(' + quote(name) + '.into())');
          break;
        case 'AttributeSelector':
          parts.push(attribute(ctx, node));
          break;
        case 'PseudoClassSelector':
          if (!['before','after'].includes(name.toLowerCase())) {
            parts.push(pseudo(ctx,node,name.toLowerCase(),parent));
            break;
          }
          // Legacy single-colon pseudo-elements.
        case 'PseudoElementSelector': {
          const kind = name.toLowerCase();
          if (argument || !['before','after'].includes(kind) || node.children) ctx.error(node, 'Unsupported pseudo-element ' + name);
          ctx.check(node === sel.children.at(-1), node, 'Pseudo-element must end its selector');
          if (!compound) parts.push('css::Part::ExplicitUniversalType');
          parts.push('css::Part::Combinator(css::Combinator::PseudoElement)',
            'css::Part::PseudoElement(css::Element::' + pascal(kind) + ')');
          break;
        }
        default: ctx.error(node, 'Unsupported selector component ' + node.type);
      }
      compound = true;
    }
    ctx.check(compound, sel, 'Incomplete selector');
    return (scoped ? 'css::scoped_selector(' : 'css::Selector::from_components(') + vector(parts) + ')';
  };
  const result=[];
  for (const sel of list.children) {
    const before=ctx.count.selectors;
    try {
      result.push(emit(sel));
    } catch (error) {
      if (!forgiving || !(error instanceof WebDiagnostic) ||
          !['css-native-syntax','css-native-unsupported'].includes(error.code)) throw error;
      ctx.count.selectors=before;
      ctx.budget(sel);
    }
  }
  // An empty forgiving list has specificity zero and matches nothing.
  if (!result.length) result.push('css::never_matches()');
  const source = 'css::selectors(' + vector(result) + ')';
  ctx.budget(list, Math.ceil(source.length / 32));
  return source;
}

function attribute(ctx, node) {
  const {name:key,lower,prefix}=qualified(ctx,node.name.name,node);
  const other = operation=>'css::attribute('+quote(key)+', '+quote(lower)+', '+(prefix==='*')+', '+operation+')';
  if (!node.matcher && prefix==='*') return other('css::AttrTest::Exists');
  if (!node.matcher) return 'css::Part::AttributeInNoNamespaceExists { local_name: ' + quote(key) +
    '.into(), local_name_lower: ' + quote(lower) + '.into() }';
  const flag = node.flags?.toLowerCase();
  ctx.check(attrOperators.has(node.matcher) && (!flag || flag === 'i' || flag === 's'), node, 'Invalid attribute operator or flag');
  const sensitivity = flag === 'i' ? 'AsciiCaseInsensitive' : flag === 's' ? 'ExplicitCaseSensitive' :
    prefix!=='*' && attrDefaultInsensitive.has(lower) ? 'AsciiCaseInsensitiveIfInHtmlElementInHtmlDocument' : 'CaseSensitive';
  const value = node.value.type === 'String' ? node.value.value : ident.decode(node.value.name);
  const fields='operator: css::AttrOp::' +
    attrOperators.get(node.matcher) + ', value: ' + quote(value) + '.into(), case_sensitivity: css::Case::' + sensitivity + ' }';
  if (prefix==='*' || key!==lower) return other('css::AttrTest::WithValue { '+fields);
  return 'css::Part::AttributeInNoNamespace { local_name: ' + quote(lower) + '.into(), '+fields;
}

function pseudo(ctx,node,name,parent) {
  if (!node.children) {
    if (name === 'focus-visible') return 'css::focus_visible()';
    if (states.has(name)) return 'css::Part::NonTSPseudoClass(css::Pseudo::' + states.get(name) + ')';
    if (universal.has(name)) return 'css::Part::' + universal.get(name);
    const edge = /^(first|last|only)-(child|of-type)$/.exec(name);
    if (edge) return 'css::Part::Nth(css::Nth::' + edge[1] + '(' + (edge[2] === 'of-type') + '))';
  }
  if (name === 'has' && node.children?.length === 1) {
    if (ctx.inHas) ctx.error(node,'Nested :has() is invalid');
    ctx.inHas = true;
    try {
      const relative = compileSelectors(ctx,node.children[0],parent,true,true);
      return 'css::has(' + relative + ')';
    } finally {
      ctx.inHas = false;
    }
  }
  if (groups.has(name) && node.children && node.children.length<=1) {
    const forgiving=name!=='not' && !ctx.strictSelectors;
    const list=node.children[0] ?? {type:'SelectorList',children:[],loc:node.loc};
    return 'css::Part::' + groups.get(name) + '(' + compileSelectors(ctx,list,parent,false,true,forgiving) + ')';
  }
  if (edges.has(name) && node.children?.[0]?.type === 'Nth') {
    const {nth, selector} = node.children[0];
    const a = nth.type === 'AnPlusB' ? ctx.integer(nth.a ?? 0, nth) : 2;
    const b = nth.type === 'AnPlusB' ? ctx.integer(nth.b ?? 0, nth) : id(nth) === 'odd' ? 1 : 0;
    const test = 'css::Nth { ty: css::NthType::' + edges.get(name) + ', is_function: true, an_plus_b: css::AnPlusB(' + a + ', ' + b + ') }';
    if (!selector) return 'css::Part::Nth(' + test + ')';
    if (name.endsWith('of-type')) ctx.error(node, 'of selectors are restricted to nth-child');
    return 'css::nth_of(' + test + ', ' + compileSelectors(ctx,selector,parent,false,true) + ')';
  }
  ctx.error(node, 'Unsupported pseudo-class :' + name);
}
