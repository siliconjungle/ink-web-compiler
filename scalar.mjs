import {scriptAst, ts} from '@ink/web-syntax';
import {WebDiagnostic, validateUnit} from '@ink/web-ir';
import {numberPath} from '@ink/web-runtime';

const runtime = numberPath;
const inkType = type => ({number: 'f64', boolean: 'Bool'})[type];
const bits = value => {
  const storage = new ArrayBuffer(8), view = new DataView(storage);
  view.setFloat64(0, value, true);
  return view.getBigUint64(0, true).toString();
};

// First executable domain. This is deliberately separate from broad syntax
// acceptance. Unsupported source never becomes an opaque host JS/eval call.
// Public entries are closed zero-argument functions; helper argument types are
// derived from actual supported expressions, never TypeScript annotations.
export function emitScalarInk(unit, {entries} = {}) {
  validateUnit(unit, new Set(['javascript', 'typescript', 'jsx', 'tsx']));
  const file = scriptAst(unit), functions = new Map(), exported = [];
  const fail = (node, message) => { throw new WebDiagnostic('ink-semantic-unsupported', message, {filename: unit.filename, start: node?.getStart(file) ?? 0, length: node ? node.end - node.getStart(file) : 0}); };
  for (const statement of file.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body || statement.asteriskToken || statement.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword || m.kind === ts.SyntaxKind.DefaultKeyword)) {
      fail(statement, 'Executable scalar translation currently requires named synchronous function declarations');
    }
    const name = statement.name.text;
    if (functions.has(name)) fail(statement, 'Duplicate declarations are not yet in the executable domain');
    functions.set(name, statement);
    if (statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) exported.push(name);
  }
  const roots = entries ?? exported;
  if (!Array.isArray(roots) || !roots.length || roots.some(n => typeof n !== 'string' || !functions.has(n))) fail(null, 'Select at least one declared function entry');
  const generated = [], cache = new Map(), active = new Set();
  let fresh = 0;
  const binding = () => 'web_local_' + fresh++;
  function specialize(name, types) {
    const key = JSON.stringify([name, types]);
    if (active.has(key)) fail(functions.get(name), 'Recursive JavaScript needs the pending general execution machinery');
    if (cache.has(key)) return cache.get(key);
    const fn = functions.get(name);
    if (!fn || fn.parameters.length !== types.length) fail(fn, 'Unsupported function call or argument count');
    const local = new Map();
    const params = fn.parameters.map((parameter, i) => {
      if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken) fail(parameter, 'Default/rest/destructured parameters need general function semantics');
      if (local.has(parameter.name.text)) fail(parameter, 'Duplicate parameters need script/strict-mode handling');
      const value = {type: types[i], code: binding()};
      local.set(parameter.name.text, value);
      return `${value.code}:${inkType(value.type)}`;
    });
    const id = 'web_function_' + cache.size;
    active.add(key);
    // Reserve an identity before nested specialisations.
    const pending = {id, type: null};
    cache.set(key, pending);
    const result = block(fn.body.statements, local);
    pending.type = result.type;
    generated.push(`fn ${id}(${params.join(',')})->${inkType(result.type)} {\n${result.code}\n}`);
    active.delete(key);
    return pending;
  }
  function truth(value) {
    return value.type === 'boolean' ? value.code : `number.truthy(${value.code})`;
  }
  function expression(node, env) {
    if (ts.isParenthesizedExpression(node)) return expression(node.expression, env);
    if (ts.isNumericLiteral(node)) return {type: 'number', code: `f64_from_bits(${bits(Number(node.text))})`};
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return {type: 'boolean', code: node.kind === ts.SyntaxKind.TrueKeyword ? 'true' : 'false'};
    if (ts.isIdentifier(node)) {
      if (env.has(node.text)) {
        const value = env.get(node.text);
        if (value.tdz) fail(node, 'Temporal dead-zone access requires general environment semantics');
        return value;
      }
      fail(node, 'Unresolved or not-yet-supported JavaScript binding: ' + node.text);
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const a = expression(node.operand, env);
      if (node.operator === ts.SyntaxKind.ExclamationToken) return {type: 'boolean', code: `!(${truth(a)})`};
      if (a.type === 'number' && node.operator === ts.SyntaxKind.MinusToken) return {type: 'number', code: `number.negate(${a.code})`};
      if (a.type === 'number' && node.operator === ts.SyntaxKind.PlusToken) return a;
      fail(node, 'Unary operation needs general JavaScript coercion/update semantics');
    }
    if (ts.isConditionalExpression(node)) {
      const c = expression(node.condition, env), a = expression(node.whenTrue, env), b = expression(node.whenFalse, env);
      if (a.type !== b.type) fail(node, 'Mixed conditional values need the pending JsValue representation');
      return {type: a.type, code: `choose(${truth(c)},${a.code},${b.code})`};
    }
    if (ts.isCallExpression(node)) {
      if (!ts.isIdentifier(node.expression) || env.has(node.expression.text)) fail(node, 'Indirect calls need explicit closure/environment semantics');
      const args = node.arguments.map(a => expression(a, env));
      const fn = specialize(node.expression.text, args.map(a => a.type));
      return {type: fn.type, code: `${fn.id}(${args.map(a => a.code).join(',')})`};
    }
    if (ts.isBinaryExpression(node)) {
      const a = expression(node.left, env), b = expression(node.right, env), op = node.operatorToken.kind;
      const arithmetic = new Map([[ts.SyntaxKind.PlusToken, 'add'], [ts.SyntaxKind.MinusToken, 'subtract'], [ts.SyntaxKind.AsteriskToken, 'multiply'], [ts.SyntaxKind.SlashToken, 'divide']]);
      if (a.type === 'number' && b.type === 'number' && arithmetic.has(op)) return {type: 'number', code: `number.${arithmetic.get(op)}(${a.code},${b.code})`};
      const comparison = new Map([[ts.SyntaxKind.LessThanToken, '<'], [ts.SyntaxKind.LessThanEqualsToken, '<='], [ts.SyntaxKind.GreaterThanToken, '>'], [ts.SyntaxKind.GreaterThanEqualsToken, '>='], [ts.SyntaxKind.EqualsEqualsEqualsToken, '=='], [ts.SyntaxKind.ExclamationEqualsEqualsToken, '!=']]);
      if (a.type === b.type && comparison.has(op) && (a.type === 'number' || [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(op))) return {type: 'boolean', code: `(${a.code}${comparison.get(op)}${b.code})`};
      if (a.type === 'boolean' && b.type === 'boolean' && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(op)) return {type: 'boolean', code: `(${a.code}${op === ts.SyntaxKind.AmpersandAmpersandToken ? '&&' : '||'}${b.code})`};
      fail(node, 'Binary operation needs pending coercion, mixed-value or operator semantics');
    }
    fail(node, 'JavaScript syntax has no executable Ink translation yet: ' + ts.SyntaxKind[node.kind]);
  }
  function block(statements, incoming) {
    const env = new Map(incoming), lines = [];
    const lexical = new Set();
    for (const statement of statements) if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || lexical.has(declaration.name.text) || env.has(declaration.name.text)) fail(declaration, 'Duplicate/shadowing declarations need general environment semantics');
        lexical.add(declaration.name.text);
        env.set(declaration.name.text, {tdz: true});
      }
    }
    for (let i = 0; i < statements.length; ++i) {
      const statement = statements[i];
      if (ts.isVariableStatement(statement)) {
        if (!(statement.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) fail(statement, 'var hoisting needs general environment semantics');
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !declaration.initializer) fail(declaration, 'This declaration requires general binding/TDZ/shadowing semantics');
          // Keep the original spelling unavailable during its initializer.
          const value = expression(declaration.initializer, env), name = binding();
          env.set(declaration.name.text, {type: value.type, code: name});
          lines.push(`let ${name}:${inkType(value.type)}=${value.code};`);
        }
      } else if (ts.isReturnStatement(statement) && statement.expression) {
        if (i !== statements.length - 1) fail(statements[i + 1], 'Unreachable declarations need complete hoisting/early-error handling');
        const value = expression(statement.expression, env);
        return {type: value.type, code: [...lines, `return ${value.code};`].join('\n')};
      } else fail(statement, 'Statement needs general JavaScript control-flow semantics');
    }
    fail(null, 'Implicit undefined return needs the pending JsValue representation');
  }
  const exports = roots.map((name, index) => {
    if (functions.get(name).parameters.length) fail(functions.get(name), 'Public scalar entries currently require zero parameters; TS annotations are not trusted input facts');
    const fn = specialize(name, []);
    const entry = 'web_entry_' + index;
    generated.push(`fn ${entry}()->${inkType(fn.type)} { return ${fn.id}(); }`);
    return {source: name, ink: entry, parameters: [], result: fn.type};
  });
  const imports = generated.some(code => code.includes('number.')) ? `import ${JSON.stringify(runtime)} as number;\n` : '';
  return {source: `module Ink.Web.Raised_${unit.identity};\n${imports}${generated.join('\n')}\n`, exports,
    scope: 'Closed synchronous scalar functions and statically derived number/Boolean helpers. Not arbitrary JavaScript execution or a source-correspondence proof.'};
}
