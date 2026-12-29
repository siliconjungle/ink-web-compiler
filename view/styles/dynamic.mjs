// Compile JSX style expressions without serializing declarations at runtime.
// Each field is evaluated once, in source order. Only the selected conditional
// arm evaluates its holes. Independent fields never multiply the branch count.
import {ts} from '@ink/web-syntax';
import {WebDiagnostic} from '@ink/web-ir';
import {parse, generate, ident, walk} from 'css-tree';
import {declarations} from '../styles.mjs';
import {quote} from './common.mjs';
import {rewriteImages} from './image-set.mjs';
import {aliases, longhands, shorthands} from './properties.mjs';

const K = ts.SyntaxKind, F = ts.TypeFlags;
const unsupported = Symbol('requires dynamic CSS text');
const maxCases = 128;
const peel = n => {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) ||
         ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
};
const numericLiteral = node => ts.isNumericLiteral(node) ? Number(node.text) :
  ts.isPrefixUnaryExpression(node) && [K.MinusToken,K.PlusToken].includes(node.operator) &&
    ts.isNumericLiteral(node.operand) ? Number(node.operand.text) * (node.operator === K.MinusToken ? -1 : 1) : undefined;
const fieldName = key => key.startsWith('--') ? key : key.replace(/[A-Z]/g,c=>'-'+c.toLowerCase()).replace(/^ms-/,'-ms-');
const input = field => '__ink_css_'+field.index;
const omission = n => [K.NullKeyword,K.TrueKeyword,K.FalseKeyword].includes(n.kind) || ts.isIdentifier(n) && n.text === 'undefined';

function diagnostic(node,message,code='css-dynamic') {
  const source = node.getSourceFile();
  const start = node.getStart(source), at = source.getLineAndCharacterOfPosition(start);
  throw new WebDiagnostic(code,message,{filename:source.fileName,start,line:at.line+1,column:at.character+1});
}

function types(checker,node) {
  const t = checker?.getTypeAtLocation(node);
  return t?.isUnion() ? t.types : t ? [t] : [];
}

// The emitter works on a validated copy of the syntax tree. TypeScript's
// checker needs nodes from its own Program. Join only an exact source, kind
// and span, and never substitute the Program tree into the native emitter.
export function checkedNode(node,source) {
  if (!source || source.text !== node.getSourceFile().text) return;
  if (source === node.getSourceFile()) return node;
  let original=ts.getTokenAtPosition(source,node.getStart());
  while (original && (original.pos!==node.pos || original.end!==node.end || original.kind!==node.kind)) {
    original=original.parent;
  }
  return original;
}

function projectChecker(checker,source,object) {
  if (!source || source === object.getSourceFile()) return checker;
  if (source.text !== object.getSourceFile().text) throw unsupported;
  const cache = new Map();
  return {getTypeAtLocation(node) {
    if (cache.has(node)) return cache.get(node);
    const original=checkedNode(node,source);
    if (!original) throw unsupported;
    const type=checker.getTypeAtLocation(original);
    cache.set(node,type);
    return type;
  }};
}

function numeric(checker,node) {
  const values = types(checker,node).filter(t=>!(t.flags & (F.Null|F.Undefined|F.Never)));
  if (values.length) return values.every(t=>t.flags & F.NumberLike);
  return ts.isPrefixUnaryExpression(node) && [K.PlusToken,K.MinusToken].includes(node.operator) ||
    ts.isBinaryExpression(node) && [K.MinusToken,K.AsteriskToken,K.SlashToken,K.PercentToken,K.AsteriskAsteriskToken].includes(node.operatorToken.kind);
}

function parts(node,checker) {
  node = peel(node);
  if (ts.isStringLiteralLike(node)) return [node.text];
  const number = numericLiteral(node);
  if (number !== undefined) return [String(number)];
  if (ts.isTemplateExpression(node)) {
    return [node.head.text,...node.templateSpans.flatMap(span=>[...parts(span.expression,checker),span.literal.text])];
  }
  if (numeric(checker,node)) return [node];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === K.PlusToken &&
      (ts.isStringLiteralLike(node.left) || ts.isStringLiteralLike(node.right) ||
       types(checker,node).some(t=>t.flags & F.StringLike))) {
    return [...parts(node.left,checker),...parts(node.right,checker)];
  }
  throw unsupported;
}

function leaf(field,chunks,node,options) {
  let text='';
  const slots=[], references=new Set();
  for (const chunk of chunks) {
    if (typeof chunk === 'string') text += chunk;
    else {
      slots.push({node:chunk,offset:text.length});
      text += '1';
    }
  }
  if (text) {
    let ast;
    try {
      ast = parse(text,{context:'value',positions:true,parseCustomProperty:true,onParseError:e=>{throw e;}});
    } catch (error) {
      if (error.name !== 'SyntaxError') throw error;
      diagnostic(node,error.message,'css-native-value');
    }
    const numericTokens=new Set();
    let changed=false;
    walk(ast,entry=>{
      if (['Number','Dimension','Percentage'].includes(entry.type) && /^[+-]?1$/.test(entry.value)) {
        numericTokens.add(entry.loc.start.offset + entry.value.length - 1);
      }
      if (entry.type === 'Function' && entry.name.toLowerCase() === 'var') {
        const variable = entry.children.first;
        if (variable?.type === 'Identifier') references.add(ident.decode(variable.name));
      }
    });
    if (options.resource) rewriteImages(ast,ref=>{
      if (ref.startsWith('data:')) return ref;
      if (slots.length) throw unsupported;
      changed=true;
      return options.resource(ref);
    });
    if (slots.some(slot=>!numericTokens.has(slot.offset))) throw unsupported;
    if (changed) text = generate(ast);
  }
  const result = {node,text,slots,references,branch:field.values.length,field};
  field.values.push(result);
  field.width = Math.max(field.width,slots.length);
  return result;
}

function plan(field,node,options) {
  if (field.values.length >= maxCases) throw unsupported;
  node = peel(node);
  const branch = chunks=>leaf(field,chunks,node,options);
  if (ts.isConditionalExpression(node)) {
    return {test:node.condition,yes:plan(field,node.whenTrue,options),no:plan(field,node.whenFalse,options)};
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === K.AmpersandAmpersandToken &&
      types(options.checker,node.left).every(t=>t.flags & F.BooleanLike)) {
    return {test:node.left,yes:plan(field,node.right,options),no:branch([])};
  }
  if (omission(node)) return branch([]);
  const n = numericLiteral(node);
  if (n !== undefined || numeric(options.checker,node)) {
    const dimension = !field.custom && !options.unitless.has(field.key);
    return branch([n === undefined ? node : String(n),dimension && n !== 0 ? 'px' : '']);
  }
  if (!ts.isStringLiteralLike(node) && !ts.isTemplateExpression(node) && !ts.isBinaryExpression(node)) {
    const candidates = types(options.checker,node).filter(t=>!(t.flags & (F.Null|F.Undefined|F.BooleanLike|F.Never)));
    if (candidates.length && candidates.length < maxCases && candidates.every(t=>t.flags & F.StringLiteral)) {
      return {source:node,choices:candidates.map(t=>[t.value,branch([t.value])]),other:branch([])};
    }
  }
  return branch(parts(node,options.checker));
}

function expression(tree,field,expr) {
  const emit = arm=>expression(arm,field,expr);
  if (tree.test) return 'if cx.truth('+expr(tree.test)+') { '+emit(tree.yes)+' } else { '+emit(tree.no)+' }';
  if (tree.source) {
    const arms=tree.choices.map(([key,value])=>quote(key)+' => '+emit(value));
    return '{ let key = '+expr(tree.source)+'; if key.nullish() || matches!(key,V::Bool(_)) { '+emit(tree.other)+
      ' } else { match cx.text(key).as_str() { '+arms.join(', ')+', _ => '+emit(tree.other)+' } } }';
  }
  const values = tree.slots.map(({node})=>'match '+expr(node)+' { V::Num(n) => n, _ => f64::NAN }');
  while (values.length < field.width) values.push('0f64');
  return '('+tree.branch+'usize, ['+values.join(', ')+'])';
}

function dependencies(field,custom) {
  const seen = new Set();
  const walk = entry => {
    for (const branch of entry.values) {
      for (const name of branch.references) {
        if (seen.has(name) || !custom.has(name)) continue;
        seen.add(name);
        walk(custom.get(name));
      }
    }
  };
  walk(field);
  return [...seen].map(name=>custom.get(name));
}

function lower(values,options) {
  const holes = new Map();
  let source = '';
  // A conditional value need not reference the same variables in every
  // branch. Bind only the transitively reachable custom fields of this row.
  const required = new Set([values[0]]);
  for (const value of required) {
    for (const name of value.references) {
      const target=values.find(v=>v.field.custom && v.field.key===name);
      if (target) required.add(target);
    }
  }
  for (const value of required) {
    if (!value.text) continue;
    source += value.field.property+':';
    value.slots.forEach(({offset},index)=>holes.set(source.length+offset,{field:value.field.index,index}));
    source += value.text+';';
  }
  const result=declarations(source,options.filename,holes);
  // A hole must be consumed by a typed constructor, never as part of an
  // identifier, quoted string, unit, URL or another numeric token.
  for (const slot of holes.values()) if (!slot.used) throw unsupported;
  const body = result.rust;
  return holes.size ?
    'if let Some(v) = (|| -> Option<css::Declarations> { Some('+body+') })() { __ink_out.extend(v); }' :
    '__ink_out.extend('+body+');';
}

function emitField(field,custom,used,options) {
  const vars = dependencies(field,custom);
  for (const entry of vars) used.add(entry);
  const fields = [field,...vars];
  const cases = fields.reduce((count,e)=>count*e.values.length,1);
  if (cases > maxCases) throw unsupported;
  const rows = fields.reduce((values,e)=>values.flatMap(v=>e.values.map(choice=>[...v,choice])),[[]]);
  const arms = [];
  for (const row of rows) {
    if (!row[0].text) continue;
    let code;
    try {
      code = lower(row,options);
    } catch (error) {
      if (error?.code === 'css-dynamic-unsupported') throw unsupported;
      if (error instanceof WebDiagnostic) diagnostic(row[0].node,error.message,error.code);
      throw error;
    }
    if (cases === 1) return code;
    arms.push('('+row.map(v=>v.branch).join(', ')+',) => { '+code+' }');
  }
  if (!arms.length) return '';
  const subject = fields.map(f=>f.values.length === 1 ? '0usize' : input(f)+'.0').join(', ');
  return 'match ('+subject+',) { '+arms.join(', ')+', _ => () }';
}

// A CSSOM update effectively follows the complete typed block. It is safe
// to move only an independent property. Reject overlap in either direction:
// removing a CSSOM property later must not erase a typed shorthand value.
function family(name) {
  const key=aliases.get(name) ?? name;
  if (key === 'all' || !(longhands.has(key) || shorthands.has(key))) return null;
  if (/^(min-|max-)?(width|height|inline-size|block-size)$/.test(key)) return 'size';
  if (/^(top|right|bottom|left)$/.test(key)) return 'inset';
  if (/^(place|align|justify)-/.test(key)) return 'placement';
  if (/^(grid|gap|column-gap|row-gap)(-|$)/.test(key)) return 'grid';
  if (/^(columns|column-(count|width))$/.test(key)) return 'columns';
  if (/^(white-space|text-wrap)(-|$)/.test(key)) return 'white-space';
  if (/^(vertical-align|alignment-baseline|baseline-)/.test(key)) return 'vertical-align';
  if (key === 'line-height') return 'font';
  return key.split('-')[0];
}

function mixedPlan(fields) {
  const opaque=fields.filter(f=>f.opaque);
  if (!opaque.length) return false;
  if (opaque.length !== 1 || !fields.some(f=>!f.opaque && !f.custom)) throw unsupported;
  // A string only known at runtime could reference any local --name. The
  // typed pass substitutes those values and does not install raw CSS tokens.
  if (fields.some(f=>f.custom)) throw unsupported;
  const [field] = opaque;
  if (!longhands.has(aliases.get(field.property) ?? field.property)) throw unsupported;
  const group=family(field.property);
  if (!group || fields.some(f=>f!==field && !f.custom && (!family(f.property) || family(f.property)===group))) throw unsupported;
  return true;
}

function opaqueString(node,checker) {
  const members=types(checker,node).filter(t=>!(t.flags & (F.Null|F.Undefined|F.BooleanLike|F.Never)));
  return members.length && members.every(t=>t.flags & F.StringLike) && !members.every(t=>t.flags & F.StringLiteral);
}

export function compileDynamic(object,options) {
  if (!ts.isObjectLiteralExpression(object)) return;
  const fields = [], names = new Set();
  try {
    options={...options,checker:projectChecker(options.checker,options.checkedSource,object)};
    for (const p of object.properties) {
      if ((!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) || ts.isComputedPropertyName(p.name)) return;
      const key=p.name.text;
      const property=fieldName(key);
      if (!/^(?:--|-?)[a-zA-Z_][a-zA-Z_\d-]*$/.test(property) || names.has(property)) return;
      names.add(property);
      const field = {key,property,custom:key.startsWith('--'),values:[],index:fields.length,width:0};
      fields.push(field);
      const value=ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer;
      try {
        field.tree = plan(field,value,options);
      } catch (error) {
        if (error !== unsupported || !options.mixed || field.custom || !opaqueString(value,options.checker)) throw error;
        field.opaque=value;
        field.width=0;
        field.values=[];
      }
    }
    const mixed=mixedPlan(fields);
    const custom = new Map(fields.filter(f=>f.custom).map(f=>[f.key,f]));
    const used = new Set();
    const declarations = fields.filter(f=>!f.custom && !f.opaque).map(field=>emitField(field,custom,used,options));
    if (used.size !== custom.size) return;
    // Do not call the generator while exploring unsupported alternatives.
    const init = fields.filter(f=>f.opaque || f.width || f.values.length>1).map(field=>{
      if (!field.opaque) return 'let '+input(field)+': (usize, [f64; '+field.width+']) = '+expression(field.tree,field,options.expr)+';';
      return 'let __ink_pair = { let value = '+options.expr(field.opaque)+'; '+
        'if value.nullish() || matches!(value, V::Bool(_)) { None } else { Some(('+quote(field.property)+'.to_owned(), cx.text(value))) } };';
    });
    const result = mixed ? '(__ink_out, __ink_pair.into_iter().collect::<Vec<_>>())' : '__ink_out';
    return {rust:'{\n'+init.join('\n')+'\nlet mut __ink_out = css::Declarations::new();\n'+declarations.join('\n')+'\n'+result+'\n}',mixed,
      fields:fields.length,slots:fields.reduce((n,f)=>n+f.width,0)};
  } catch (error) {
    if (error !== unsupported) throw error;
  }
}
