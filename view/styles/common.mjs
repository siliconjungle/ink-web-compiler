import {WebDiagnostic} from '@ink/web-ir';
import {ident} from 'css-tree';

export const variants = names => new Map(names.split(/\s+/).map(k => [k, pascal(k)]));
export const pascal = s => s.replace(/(?:^|-)([a-z])/g, (_, c) => c.toUpperCase());
export const vector = xs => 'vec![' + xs.join(', ') + ']';
export const boxed = value => 'Box::new(' + value + ')';
export const positive = value => 'css::Positive(' + value + ')';
export const location = node => [node.loc.start.line, node.loc.start.column].join(', ');
export const quote = text => '"' + text.toWellFormed().replace(/["\\\x00-\x1f\x7f-\x9f\u2028\u2029]/gu, c =>
  c === '"' || c === '\\' ? '\\' + c : '\\u{' + c.codePointAt(0).toString(16) + '}') + '"';
export const float = number => String(number) + 'f32';
export const comma = node => node.type === 'Operator' && node.value.trim() === ',';
export const id = node => node?.type === 'Identifier' ? ident.decode(node.name).toLowerCase() : '';
export const words = nodes => nodes.map(id).join(' ');
export const isFunc = (node, name) => node?.type === 'Function' && node.name.toLowerCase() === name;
export const keyword = name => ({type: 'Identifier', name});
export const numeric = value => ({type: 'Number', value: String(value)});

export function split(nodes, op = ',') {
  const groups = [[]];
  for (const node of nodes) {
    if (node.type === 'Operator' && node.value.trim() === op) groups.push([]);
    else groups.at(-1).push(node);
  }
  return groups;
}

export const clamp = n => Math.max(0,Math.min(n,1));
export const listValue = (property,values) => 'css::lh::' + property.replaceAll('-','_') + '::SpecifiedValue(' + vector(values) + '.into())';

export class StyleContext {
  constructor(unit) {
    this.unit = unit;
    this.variables = new Map();
    this.layers = new Map();
    this.count = {rules: 0, declarations: 0, selectors: 0, conditions: 0};
    this.remaining = 500_000;
    for (const issue of unit.diagnostics) {
      throw new WebDiagnostic('css-syntax', issue.message, {
        filename: unit.filename, start: issue.offset, line: issue.line, column: issue.column,
      });
    }
  }

  error(node, message, code = 'css-native-unsupported') {
    const {offset: start = 0, line = 1, column = 1} = (node?.loc ?? this.current?.loc)?.start ?? {};
    const filename=node?.loc?.source ?? this.current?.loc?.source ?? this.unit.filename;
    throw new WebDiagnostic(code, message, {filename, start, line, column});
  }

  check(condition, node, message) {
    if (!condition) this.error(node, message, 'css-native-syntax');
  }

  budget(node, cost = 1) {
    if ((this.remaining -= cost) < 0) this.error(node, 'Compiled CSS expansion budget exceeded', 'css-native-budget');
  }

  result(rust) {
    return {rust, identity: this.unit.identity, source_sha256: this.unit.source_sha256, ...this.count};
  }

  // Dynamic templates carry numeric slots keyed by the exact token location.
  // A literal 1px, a string containing "1" and a hole stay distinct.
  binding(node) {
    if (!this.holes || node?.loc?.start?.offset === undefined) return null;
    const signed = /^[+-]1$/.test(node.value);
    const offset = node.loc.start.offset + Number(signed);
    const slot = this.holes.get(offset);
    if (!slot) return null;
    this.check(['Number','Percentage','Dimension'].includes(node.type) && (node.value === '1' || signed) &&
      Number.isSafeInteger(slot.field) && slot.field >= 0 && Number.isSafeInteger(slot.index) && slot.index >= 0,
      node,'Expected a complete numeric expression');
    slot.used = true;
    return (node.value === '-1' ? '-' : '') + '__ink_css_' + slot.field + '.1['+slot.index+']';
  }

  scalar(node,min = -Infinity,max = Infinity,scale = 1) {
    const input = this.binding(node);
    if (input) {
      const bound = n => n === Infinity ? 'f64::INFINITY' : n === -Infinity ? 'f64::NEG_INFINITY' : n+'f64';
      return 'css::dynamic::number('+input+', '+[scale,min,max].map(bound).join(', ')+')?';
    }
    const n = this.number(node,min,max)*scale;
    this.check(Number.isFinite(Math.fround(n)),node,'CSS value overflows its unit');
    return float(n);
  }

  integerValue(node,min = -2147483648,max = 2147483647) {
    const input = this.binding(node);
    if (input) return 'css::dynamic::integer('+input+', '+min+', '+max+')?';
    const n = this.integer(node?.value,node);
    this.check(n >= min && n <= max,node,'Invalid CSS integer');
    return String(n);
  }

  number(node, min = -Infinity, max = Infinity) {
    if (this.binding(node)) this.error(node,'Unsupported numeric expression','css-dynamic-unsupported');
    const n = Number(node?.value);
    this.check(Number.isFinite(Math.fround(n)) && n >= min && n <= max, node, 'Invalid or out-of-range CSS number');
    return n;
  }

  integer(value, node) {
    if (this.binding(node)) this.error(node,'Unsupported integer expression','css-dynamic-unsupported');
    const n = Number(value);
    this.check(Number.isInteger(n) && n >= -2147483648 && n <= 2147483647, node, 'Expected a CSS integer');
    return n;
  }
}
