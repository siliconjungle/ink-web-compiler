import {readFileSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {projectResolver} from './project-resolution.mjs';
import {ts} from '@ink/web-syntax';
import {captureJSX, transformProjectScript, transformRecord} from './project-jsx.mjs';
import {raise} from './index.mjs';
import {digest, WebDiagnostic} from '@ink/web-ir';
const dialects = {'.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.jsx': 'jsx', '.tsx': 'tsx', '.html': 'html', '.css': 'css'};
const implementation=createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex');

// Captures a source dependency graph without executing any dependency or build
// script. Module execution/linking is a separate pending semantic layer.
export function loadProject(entry, options = {}) {
  const {maxModules = 4096, maxBytes = 64_000_000, compilerOptions = {}, conditions=['import'], maxResolutionSteps=200000, maxResolutionBytes=4000000} = options;
  const jsx = captureJSX(options);
  const files = new Map(), active = new Set();
  let bytes = 0;
  const resolver=projectResolver({conditions,compilerOptions,maxSteps:maxResolutionSteps,maxMetadataBytes:maxResolutionBytes});
  function visit(input) {
    const filename = realpathSync(input);
    if(/\.d\.(?:ts|mts|cts)$/.test(filename))throw new WebDiagnostic('project-declaration-only','Declarations are not executable project entries or dependencies',{filename});
    if (files.has(filename)) return filename;
    if (files.size >= maxModules) throw new WebDiagnostic('project-budget', 'Project module budget exceeded; no modules were silently omitted');
    const size = statSync(filename).size;
    if (size > maxBytes - bytes) throw new WebDiagnostic('project-budget', 'Project source byte budget exceeded');
    bytes += size;
    const dialect = dialects[path.extname(filename)];
    if (!dialect) throw new WebDiagnostic('project-asset', 'Asset loader is not implemented: ' + filename);
    const source=readFileSync(filename,'utf8'),format=resolver.format(filename,source);
    if(format==='commonjs')throw new WebDiagnostic('project-commonjs','CommonJS execution and interop remain unimplemented; this source cannot be treated as an ES module',{filename});
    const unit = raise(source, {dialect, filename});
    const module = {filename, unit, format, imports: []};
    files.set(filename, module); active.add(filename);
    if (['javascript', 'typescript', 'jsx', 'tsx'].includes(dialect)) {
      // Follow the emitted requests, including generated helper imports
      // and fallback factories. Type-only imports disappear during emit.
      let runtime = unit;
      if (jsx && dialect !== 'javascript') {
        const transformed = transformProjectScript(unit, jsx);
        module.transformation = transformRecord(transformed);
        runtime = transformed.unit;
      }
      const imports = ts.preProcessFile(runtime.source, true, true);
      for (const imported of imports.importedFiles) {
        const specifier = imported.fileName;
        const child = resolver.resolve(specifier,filename);
        module.imports.push({specifier, filename: child, cyclic: active.has(child)});
        visit(child);
      }
    }
    active.delete(filename);
    return filename;
  }
  const root = visit(entry);
  const modules = [...files.values()].sort((a, b) => a.filename.localeCompare(b.filename));
  const result = {format: 'ink-web-project-v1', entry: root, modules, source_bytes: bytes, resolution:{...resolver.capture(),loader_sha256:implementation,...(jsx ? {jsx} : {})}, scope: 'Captured source graph only; module linking, runtime execution, build plugins, dynamic imports and complete project support remain separate gates.'};
  return {...result, identity: digest(result)};
}
