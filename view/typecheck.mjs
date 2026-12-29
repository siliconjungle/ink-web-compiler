// Check the source project before lowering it to native functions.
// Use the same TypeScript and source diagnostics as the other frontends.
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {ts} from '@ink/web-syntax';
import {WebDiagnostic} from '@ink/web-ir';
import {raiseStyles as parseCSS} from './styles/syntax.mjs';

const modes = new Map([
  ['automatic', ts.JsxEmit.ReactJSX],
  ['automatic-dev', ts.JsxEmit.ReactJSXDev],
  ['classic', ts.JsxEmit.React],
]);

function fail(errors, fallback) {
  const diagnostics = ts.sortAndDeduplicateDiagnostics(errors)
    .filter(d => d.category === ts.DiagnosticCategory.Error)
    .map(d => {
      const pos = d.file?.getLineAndCharacterOfPosition(d.start ?? 0);
      return {
        filename: d.file?.fileName ?? fallback,
        line: (pos?.line ?? 0) + 1, column: (pos?.character ?? 0) + 1,
        start: d.start ?? 0, length: d.length ?? 0, tsCode: d.code,
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      };
    });
  if (!diagnostics.length) return;
  const message = diagnostics.map(d =>
    `${d.filename}:${d.line}:${d.column} TS${d.tsCode}: ${d.message}`).join('\n');
  const {message: _, ...first} = diagnostics[0];
  throw new WebDiagnostic('view-typecheck', message, {...first, diagnostics});
}

// Let the compiler's own glob rules decide if an unsaved entry belongs to
// an included folder (including a referenced application in a solution).
function virtualDirectory(entry) {
  return (dir, extensions, excludes, includes, depth) => {
    const files = ts.sys.readDirectory(dir, extensions, excludes, includes, depth);
    const virtual = ts.matchFiles(dir, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames,
      ts.sys.getCurrentDirectory(), depth, base => {
        const path = relative(base, entry), [part, ...rest] = path.split(sep);
        if (isAbsolute(path) || part === '..') return {files: [], directories: []};
        return rest.length ? {files: [], directories: [part]} : {files: [part], directories: []};
      }, name => name);
    return [...new Set([...files, ...virtual])];
  };
}

function project(entry, {tsconfig, checkJs, source}) {
  let file = tsconfig ? resolve(tsconfig) : ts.findConfigFile(dirname(entry), ts.sys.fileExists);
  if (!file) return {};
  if (ts.sys.directoryExists(file)) file = join(file, 'tsconfig.json');
  const seen = new Set();
  const same = ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames);
  function read(config) {
    if (seen.has(config)) return;
    seen.add(config);
    const host = {...ts.sys, onUnRecoverableConfigFileDiagnostic: d => fail([d], config)};
    if (source !== undefined && !ts.sys.fileExists(entry)) host.readDirectory = virtualDirectory(entry);
    const parse = extra => ts.getParsedCommandLineOfConfigFile(config, extra, host);
    let parsed = parse({});
    // Include JSX siblings and JSDoc declarations when the project has
    // not specified an allowJs policy. Parsing again updates include globs.
    if (parsed.options.allowJs === undefined && (checkJs || /\.[cm]?jsx?$/i.test(entry)))
      parsed = parse({allowJs: true});
    fail(parsed.errors, config);
    // Solution configurations often contain only references. Use the
    // matching application's paths, globals and JSX runtime in that case.
    const owns = parsed.fileNames.some(f => same(resolve(f)) === same(entry));
    if (!owns) {
      for (const ref of parsed.projectReferences ?? []) {
        const nested = read(ts.resolveProjectReferencePath(ref));
        if (nested?.owns) return nested;
      }
    }
    return {...parsed, config, owns};
  }
  return read(file);
}

function configure(entry, overrides) {
  const input = resolve(entry);
  const invalid = message => { throw new WebDiagnostic('view-typecheck', message, {filename: input}); };
  if (overrides.source !== undefined && typeof overrides.source !== 'string')
    invalid('Expected a string for the virtual entry source');
  if (overrides.checkJs !== undefined && typeof overrides.checkJs !== 'boolean')
    invalid('Expected a boolean for checkJs');
  if (overrides.tsconfig !== undefined && (typeof overrides.tsconfig !== 'string' || !overrides.tsconfig))
    invalid('Expected a path for tsconfig');
  if (overrides.jsxImportSource !== undefined && (typeof overrides.jsxImportSource !== 'string' ||
      !overrides.jsxImportSource.trim() || /[\0\r\n]/.test(overrides.jsxImportSource)))
    invalid('Expected a module name for jsxImportSource');
  for (const key of ['jsxFactory', 'jsxFragmentFactory']) {
    if (overrides[key] !== undefined && (typeof overrides[key] !== 'string' ||
        !overrides[key].split('.').every(s => ts.isIdentifierText(s, ts.ScriptTarget.Latest))))
      invalid('Expected an identifier or qualified member for ' + key);
  }
  const parsed = project(input, overrides);
  const config = parsed.options ?? {};
  const factory = overrides.jsxFactory || overrides.jsxFragmentFactory;
  const classic = config.jsx === ts.JsxEmit.React || config.jsxFactory || config.jsxFragmentFactory;
  const jsxRuntime = overrides.jsxRuntime ?? (factory ? 'classic' :
    config.jsx === ts.JsxEmit.ReactJSXDev ? 'automatic-dev' :
    classic && !overrides.jsxImportSource ? 'classic' : 'automatic');
  if (!modes.has(jsxRuntime)) invalid('Unknown JSX runtime: ' + jsxRuntime);
  if (jsxRuntime === 'classic' && overrides.jsxImportSource)
    invalid('A classic JSX runtime cannot use jsxImportSource');
  if (jsxRuntime !== 'classic' && factory)
    invalid('JSX factories require the classic runtime');
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    allowJs: true, resolveJsonModule: true, skipLibCheck: true,
    // Keep existing baseUrl and Node resolution projects usable on TS 6.
    ignoreDeprecations: '6.0',
    ...config, noEmit: true, noCheck: false, emitDeclarationOnly: false,
    allowArbitraryExtensions: true, noUncheckedSideEffectImports: true,
    checkJs: overrides.checkJs ?? config.checkJs ?? false,
    jsx: modes.get(jsxRuntime),
  };
  // Keep Node16/NodeNext and explicit resolution modes paired as declared.
  if (options.moduleResolution === undefined && options.module === ts.ModuleKind.ESNext)
    options.moduleResolution = ts.ModuleResolutionKind.Bundler;
  if (jsxRuntime === 'classic') {
    delete options.jsxImportSource;
    options.jsxFactory = overrides.jsxFactory ?? config.jsxFactory ?? 'React.createElement';
    options.jsxFragmentFactory = overrides.jsxFragmentFactory ?? config.jsxFragmentFactory ?? 'React.Fragment';
  } else {
    delete options.jsxFactory;
    delete options.jsxFragmentFactory;
    options.jsxImportSource = overrides.jsxImportSource ?? config.jsxImportSource ?? 'react';
  }
  const settings = {tsconfig: parsed.config, jsxRuntime, checkJs: options.checkJs,
    jsxImportSource: options.jsxImportSource, jsxFactory: options.jsxFactory,
    jsxFragmentFactory: options.jsxFragmentFactory};
  return {input, parsed, options, settings};
}

export function resolveViewSettings(entry, overrides = {}) {
  return configure(entry, overrides).settings;
}

const asset = /\.(?:css|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i;
const react = /^react(?:-dom)?(?:\/|$)/;

// A wildcard "declare module '*.css'" would accept misspelled filenames.
// Model only real, resolved resources with an in-memory .d.<ext>.ts file.
function declaration(filename) {
  if (!/\.css$/i.test(filename)) return 'declare const url: string; export default url;';
  if (!/\.module\.css$/i.test(filename)) return 'export {};';
  const names = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ClassSelector' || node.type === 'IdSelector') names.add(node.name);
    if (node.type === 'PseudoClassSelector' && node.name === 'global') return;
    if (node.type === 'PseudoClassSelector' && node.name === 'local') {
      for (const child of node.children ?? [])
        if (child.type === 'Raw') visit(parseCSS(child.value, {context: 'selectorList', filename}).tree);
    }
    for (const [key, child] of Object.entries(node)) if (key !== 'loc') visit(child);
  }
  visit(parseCSS(ts.sys.readFile(filename), {filename}).tree);
  const keys = [...names].map(name => JSON.stringify(name));
  const fields = keys.map(k => 'readonly ' + k + ': string;').join(' ');
  const aliases = keys.filter(k => k !== '"default"').map((k, i) =>
    `declare const c${i}: string; export { c${i} as ${k} };`);
  return [`declare const classes: { ${fields} }; export default classes;`, ...aliases].join('\n');
}

function compilerHost(options, input, sourceText) {
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
  const assets = new Map(), missing = [];
  const {fileExists, readFile} = host;
  const entry = host.getCanonicalFileName(input);
  const virtual = file => sourceText !== undefined && host.getCanonicalFileName(resolve(file)) === entry;
  host.fileExists = file => {
    if (virtual(file) || fileExists(file)) return true;
    const path = file.replace(/\.d\.([^.\/]+)\.ts$/i, '.$1');
    if (path === file || !asset.test(path) || !fileExists(path) || fileExists(path + '.d.ts')) return false;
    assets.set(file, path);
    return true;
  };
  host.readFile = file => virtual(file) ? sourceText :
    assets.has(file) ? declaration(assets.get(file)) : readFile(file);
  host.useSourceOfProjectReferenceRedirect = () => true;
  // Resolve from the caller first, including package exports, paths, and
  // project references. React type declarations have compiler defaults.
  const fallback = {module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler};
  host.resolveModuleNameLiterals = (literals, from, redirect, opts, source) =>
    literals.map(literal => {
      const name = literal.text;
      const mode = ts.getModeForUsageLocation(source, literal, opts);
      const result = ts.resolveModuleName(name, from, opts, host, cache, redirect, mode);
      const found = result.resolvedModule;
      if (react.test(name) && (!found || /\.[cm]?jsx?$/i.test(found.extension))) {
        const local = ts.resolveModuleName(name, import.meta.filename, fallback, host);
        if (local.resolvedModule?.extension === ts.Extension.Dts) return local;
      }
      if (!found && literal.pos >= 0 && !source.isDeclarationFile &&
          (asset.test(name) || /\.[cm]?jsx?$/i.test(from))) missing.push({source, literal});
      return result;
    });
  host.resolveTypeReferenceDirectiveReferences = (refs, from, redirect, opts, source) =>
    refs.map(ref => {
      const name = typeof ref === 'string' ? ref : ref.fileName;
      const mode = ts.getModeForFileReference(ref, source?.impliedNodeFormat);
      const result = ts.resolveTypeReferenceDirective(name, from, opts, host, redirect, undefined, mode);
      if (!result.resolvedTypeReferenceDirective && react.test(name))
        return ts.resolveTypeReferenceDirective(name, import.meta.filename, fallback, host);
      return result;
    });
  return {host, assets, missing};
}

export function viewProgram(entry, overrides = {}) {
  const {input, parsed, options, settings} = configure(entry, overrides);
  const {host, assets, missing} = compilerHost(options, input, overrides.source);
  const rootNames = [...new Set([...(parsed.fileNames ?? []), input])];
  const program = ts.createProgram({rootNames, options, host, projectReferences: parsed.projectReferences});
  const errors = [...ts.getPreEmitDiagnostics(program)];
  // JS with checkJs disabled and wildcard ambient declarations can suppress
  // unresolved import diagnostics. A missing asset is still a broken bundle.
  for (const {source, literal} of missing) {
    const start = literal.getStart(source);
    if (errors.some(d => d.file === source && d.start === start)) continue;
    if (!asset.test(literal.text) && program.getTypeChecker().getSymbolAtLocation(literal)) continue;
    errors.push({file: source, start, length: literal.getWidth(source), code: 2307,
      category: ts.DiagnosticCategory.Error, messageText: `Cannot find module '${literal.text}'.`});
  }
  fail(errors, parsed.config ?? input);
  const files = program.getSourceFiles().filter(f => !assets.has(f.fileName) &&
    !program.isSourceFileDefaultLibrary(f) && !program.isSourceFileFromExternalLibrary(f)).length;
  return {program, input, assets, report: {typescript: ts.version, files, ...settings}};
}

export function checkViewTypes(entry, overrides = {}) {
  return viewProgram(entry, overrides).report;
}
