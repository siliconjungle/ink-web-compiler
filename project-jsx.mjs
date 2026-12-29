// Project-only JSX lowering. The configured runtime is ordinary source in
// the same graph. No imports, package hooks or component code run here.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {ts, scriptAst, parseScript, transformScript} from '@ink/web-syntax';
import {digest, WebDiagnostic} from '@ink/web-ir';

const sha = data => createHash('sha256').update(data).digest('hex');
const implementation = sha(readFileSync(import.meta.filename));
const optionNames = ['jsxRuntime', 'jsxImportSource', 'jsxFactory', 'jsxFragmentFactory'];
const invalid = (message, filename) => {
  throw new WebDiagnostic('jsx-configuration', message, filename ? {filename} : {});
};

function importSource(name, filename) {
  if (typeof name !== 'string' || !name || name.trim() !== name || /[\0\r\n]/.test(name))
    invalid('JSX import source must be a nonempty module specifier', filename);
  return name;
}

// A project without explicit configuration keeps the original, emission-time
// classic factory contract. In particular, it never searches for a default
// runtime package on the strength of a tag or a compiler default.
export function captureJSX(options) {
  const config = Object.fromEntries(optionNames.filter(k => options[k] !== undefined).map(k => [k, options[k]]));
  if (!Object.keys(config).length) return;
  if (config.jsxRuntime === undefined) config.jsxRuntime = config.jsxImportSource === undefined ? 'classic' : 'automatic';
  if (!['classic', 'automatic', 'automatic-dev'].includes(config.jsxRuntime))
    invalid('Expected a classic, automatic or automatic-dev JSX runtime');
  if (config.jsxImportSource !== undefined) {
    importSource(config.jsxImportSource);
    if (config.jsxRuntime === 'classic') invalid('A classic JSX factory cannot have an import source');
  }
  for (const name of ['jsxFactory', 'jsxFragmentFactory']) {
    if (config[name] === undefined) continue;
    if (config.jsxRuntime !== 'classic') invalid('Use a classic JSX runtime to specify a factory');
    if (typeof config[name] !== 'string' || !config[name].split('.').every(part =>
      ts.isIdentifierText(part, ts.ScriptTarget.Latest, ts.LanguageVariant.Standard)))
      invalid(name + ' must name an identifier or qualified member');
  }
  return {format: 'ink-web-project-jsx-v1', implementation_sha256: implementation,
    typescript_version: ts.version, ...config};
}

export function checkJSXCapture(config, options) {
  if (!config) {
    if (options.jsxImportSource !== undefined || (options.jsxRuntime !== undefined && options.jsxRuntime !== 'classic'))
      invalid('Configure automatic JSX when calling loadProject so runtime imports are captured');
    return;
  }
  if (digest(captureJSX(config)) !== digest(config))
    throw new WebDiagnostic('module-identity', 'JSX configuration or compiler changed since project capture');
  for (const key of optionNames) {
    if (options[key] !== undefined && options[key] !== config[key])
      invalid('Cannot change ' + key + ' after project capture');
  }
}

function directive(file, key) {
  const value = file.pragmas?.get(key);
  if (Array.isArray(value)) invalid('Repeated JSX directive @' + key, file.fileName);
  return value?.arguments?.factory;
}

// Match the contextual exclusions of the pinned isolated transformer.
// transpileModule can silently erase or mis-emit these without type checking.
function checkContext(file) {
  let jsx = false;
  function visit(node, ambient = false) {
    ambient ||= !!node.modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword);
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) jsx = true;
    if ((ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) ||
        (ts.isExportAssignment(node) && node.isExportEquals))
      throw new WebDiagnostic('typescript-context', 'CommonJS/import-equals execution requires project module context',
        {filename: file.fileName, start: node.getStart(file)});
    if (ambient && ts.isEnumDeclaration(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ConstKeyword))
      throw new WebDiagnostic('typescript-context', 'Ambient const enums require project type information',
        {filename: file.fileName, start: node.getStart(file)});
    ts.forEachChild(node, child => visit(child, ambient));
  }
  visit(file);
  return jsx;
}

export function transformProjectScript(unit, config, options = {}) {
  if (!config || config.jsxRuntime === 'classic' || unit.dialect === 'typescript')
    return transformScript(unit, config ?? options);
  const file = scriptAst(unit);
  const runtime = directive(file, 'jsxruntime');
  const source = directive(file, 'jsximportsource');
  if (runtime === 'classic') return transformScript(unit);
  if (runtime !== undefined && runtime !== 'automatic')
    invalid('Expected @jsxRuntime classic or automatic', unit.filename);
  if (directive(file, 'jsx') !== undefined || directive(file, 'jsxfrag') !== undefined)
    invalid('Factory directives require @jsxRuntime classic in an automatic project', unit.filename);
  const hasJSX = checkContext(file);
  const base = source === undefined ? config.jsxImportSource : importSource(source, unit.filename);
  if (hasJSX && !base)
    invalid('Automatic JSX requires jsxImportSource or an @jsxImportSource directive', unit.filename);
  const compilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    moduleDetection: ts.ModuleDetectionKind.Force, isolatedModules: true,
    jsx: config.jsxRuntime === 'automatic-dev' ? ts.JsxEmit.ReactJSXDev : ts.JsxEmit.ReactJSX,
    ...(base === undefined ? {} : {jsxImportSource: base}),
    sourceMap: true, inlineSources: true, newLine: ts.NewLineKind.LineFeed, removeComments: false,
  };
  const output = ts.transpileModule(file.text, {fileName: unit.filename, compilerOptions, reportDiagnostics: true});
  const error = output.diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error);
  if (error) throw new WebDiagnostic('script-transform', ts.flattenDiagnosticMessageText(error.messageText, '\n'),
    {filename: unit.filename, start: error.start ?? 0});
  const javascript = parseScript(output.outputText, {dialect: 'javascript', filename: unit.filename + '::javascript'});
  return {unit: javascript, source_map: output.sourceMapText ?? null, transform: {
    name: 'typescript', version: ts.version, implementation_sha256: implementation, compiler_options: compilerOptions,
    jsx: {requested_runtime: config.jsxRuntime, requested_import_source: config.jsxImportSource ?? null,
      source_runtime: runtime ?? null, source_import_source: source ?? null,
      effective_runtime: config.jsxRuntime, effective_import_source: base ?? null},
    typecheck: {status: 'not-performed', scope: 'Isolated transpilation without project type information'},
  }};
}

// Keep the original source unit as the project input. Regenerate the full
// intermediate and map from that captured source during admission, checking
// their identities before the JavaScript linker consumes the result.
export function transformRecord(output) {
  return {unit_identity: output.unit.identity, source_sha256: output.unit.source_sha256,
    source_map_sha256: output.source_map === null ? null : sha(output.source_map),
    transform: output.transform};
}
