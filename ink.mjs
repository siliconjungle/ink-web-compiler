import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync, mkdirSync,existsSync} from 'node:fs';
import path from 'node:path';
import {validateUnit, digest, WebDiagnostic} from '@ink/web-ir';
import {emitTypedInk} from './typed.mjs';
import {emitScalarInk} from './scalar.mjs';
import {emitSemanticInk} from './semantic.mjs';
import {emitProjectInk} from './project-semantic.mjs';
import {emitDocumentInk} from '@ink/raising-html';
import {emitSelectorInk,emitStylesheetCandidatesInk,emitComponentValuesInk,emitUnicodeRangesInk,emitCustomPropertiesInk,emitMathInk} from '@ink/raising-css';
import {packageGeneratedJavaScript} from './javascript-artifacts.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function processTimeout(value) {
  if(!Number.isSafeInteger(value)||value<1||value>2147483647)throw new WebDiagnostic('ink-configuration','Compiler process timeout must be an integer from 1 to 2147483647 milliseconds');
  return value;
}
function invoke(compiler, args, timeoutMs) {
  const result = spawnSync(compiler, args, {encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32_000_000});
  if (result.error || result.status !== 0) throw new WebDiagnostic('ink-check', result.error?.message ?? result.stderr.trim() ?? 'Ink command failed');
  return result.stdout;
}
export function checkInk(unit, {compiler = process.env.INK_COMPILER, output, entries, mode = 'machine', sourceType, jsxFactory, jsxFragmentFactory, intrinsicsProfile, libraryCalls, libraryGlobals, selectorNamespaces, selectorBudget, stylesheetNamespaces, stylesheetBudget, inlineStyle, timeoutMs = 60_000} = {}) {
  timeoutMs=processTimeout(timeoutMs);
  validateUnit(unit);
  if (!compiler || !output) throw new WebDiagnostic('ink-configuration', 'Supply an Ink compiler executable and a fresh output directory');
  compiler = path.resolve(compiler); output = path.resolve(output);
  if (!['scalar', 'typed', 'machine', 'document','selector','stylesheet-candidates','component-values','unicode-range','custom-properties','math'].includes(mode)) throw new WebDiagnostic('ink-mode', 'Expected scalar, typed, machine, document, selector, stylesheet-candidates, component-values, unicode-range, custom-properties or math execution mode');
  if(mode!=='machine'&&intrinsicsProfile!==undefined)throw new WebDiagnostic('ink-intrinsics-profile','Intrinsic profiles require machine or project execution');
  if(mode!=='machine'&&(libraryCalls!==undefined||libraryGlobals!==undefined))throw new WebDiagnostic('ink-library-configuration','Library calls require machine execution');
  if(mode!=='selector'&&(selectorNamespaces!==undefined||selectorBudget!==undefined))throw new WebDiagnostic('css-configuration','Selector options require selector execution mode');
  if(!['stylesheet-candidates','custom-properties'].includes(mode)&&(stylesheetNamespaces!==undefined||stylesheetBudget!==undefined))throw new WebDiagnostic('css-configuration','Stylesheet options require stylesheet-candidates or custom-properties mode');
  if(mode!=='custom-properties'&&inlineStyle!==undefined)throw new WebDiagnostic('css-configuration','Inline style capture requires custom-properties mode');
  if(['selector','stylesheet-candidates','component-values','unicode-range','custom-properties','math'].includes(mode)&&entries!==undefined)throw new WebDiagnostic('css-configuration','CSS entry points do not use JavaScript function entries');
  const translation = mode==='typed'?emitTypedInk(unit,{entries}):mode==='math'?emitMathInk(unit):mode==='unicode-range'?emitUnicodeRangesInk(unit):mode==='component-values'?emitComponentValuesInk(unit):mode==='custom-properties'?emitCustomPropertiesInk(unit,{inline:inlineStyle,namespaces:stylesheetNamespaces,matchingBudget:stylesheetBudget}):mode==='stylesheet-candidates'?emitStylesheetCandidatesInk(unit,{namespaces:stylesheetNamespaces,budget:stylesheetBudget}):mode==='selector'?emitSelectorInk(unit,{namespaces:selectorNamespaces,budget:selectorBudget}):mode === 'document' ? emitDocumentInk(unit) : mode === 'machine' ? emitSemanticInk(unit, {entries, sourceType, jsxFactory, jsxFragmentFactory,intrinsicsProfile,libraryCalls,libraryGlobals}) : emitScalarInk(unit, {entries});
  return admit(unit,translation,{compiler,output,mode,timeoutMs});
}
export function checkProjectInk(project,{compiler=process.env.INK_COMPILER,output,entries,maxSteps,jsxFactory,jsxFragmentFactory,intrinsicsProfile,libraryCalls,libraryGlobals,timeoutMs=60_000}={}) {
  timeoutMs=processTimeout(timeoutMs);
  if(!compiler||!output)throw new WebDiagnostic('ink-configuration','Supply an Ink compiler executable and a fresh output directory');
  return admit(project,emitProjectInk(project,{entries,maxSteps,jsxFactory,jsxFragmentFactory,intrinsicsProfile,libraryCalls,libraryGlobals}),{compiler:path.resolve(compiler),output:path.resolve(output),mode:'project',timeoutMs});
}
function admit(unit,translation,{compiler,output,mode,timeoutMs}) {
  const compilerHash = sha(readFileSync(compiler));
  mkdirSync(path.dirname(output), {recursive: true});
  mkdirSync(output); // Never overwrite a previous proof or user input.
  const source = path.join(output, 'raised.ink'), core = path.join(output, 'core.json');
  const sourceFiles = {};
  for(const [name,text] of Object.entries(translation.files ?? {})) {
    if(!/^raised-[a-f0-9]{64}-(?:code|functions|names)-[0-9]+\.ink$/.test(name)) throw new WebDiagnostic('ink-output-path', 'Invalid generated source filename');
    writeFileSync(path.join(output,name),text); sourceFiles[name]=sha(Buffer.from(text));
  }
  writeFileSync(source, translation.source);
  writeFileSync(path.join(output, 'input.json'), JSON.stringify(unit, null, 2) + '\n');
  const intermediates = (translation.intermediates ?? []).map((data,index)=>{
    const name='intermediate-'+index+'.json',text=JSON.stringify(data,null,2)+'\n';
    writeFileSync(path.join(output,name),text);
    return {path:name,sha256:sha(Buffer.from(text)),identity:digest(data),unit_identity:data.unit_identity,source_sha256:data.source_sha256};
  });
  const admission = invoke(compiler, ['emit-core', source, '-o', core, '--capture-sources', path.join(output, 'sources.json')], timeoutMs);
  const checked = JSON.parse(invoke(compiler, ['check-core', core], timeoutMs));
  if (sha(readFileSync(compiler)) !== compilerHash) throw new WebDiagnostic('ink-compiler-changed', 'Selected compiler changed during source admission');
  const receipt = {
    format: 'ink-web-admission-v1', ...(mode==='project'?{input_project:unit.identity}:{input_unit:unit.identity,source_sha256:unit.source_sha256}),
    raised_source_sha256: sha(readFileSync(source)), core_bytes_sha256: sha(readFileSync(core)),
    raised_modules_sha256: sourceFiles,
    intermediates,
    compiler_sha256: compilerHash, compiler_process_timeout_ms: timeoutMs, core: checked, exports: translation.exports, mode,
    frontend: translation.frontend ?? null,
    ...(translation.linkage?{module_linkage:translation.linkage}:{}),
    admission_stdout: admission.trim(), scope: translation.scope,
    source_correspondence: {status: 'not-proved', reason: 'Ink admission checks translated Ink; frontend correctness requires separate source correspondence.'},
  };
  receipt.identity = digest(receipt);
  writeFileSync(path.join(output, 'admission.json'), JSON.stringify(receipt, null, 2) + '\n');
  writeFileSync(path.join(output, 'storage-retention.json'), JSON.stringify({schema: 1, keep: ['input.json', 'raised.ink', 'core.json', 'sources.json', 'admission.json',...Object.keys(sourceFiles),...intermediates.map(i=>i.path)].map(p => ({path: p, reason: 'Selected source translation, exact input capture or core admission evidence'})), safe_to_remove: []}, null, 2) + '\n');
  return {compiler, output, source, core, receipt};
}

export function compileInk(admitted, {target = 'javascript', selection, timeoutMs = 60_000} = {}) {
  timeoutMs=processTimeout(timeoutMs);
  const {compiler, core, output, receipt} = admitted;
  const {identity, ...payload} = receipt;
  if (digest(payload) !== identity) throw new WebDiagnostic('ink-admission-changed', 'Admission receipt integrity check failed');
  if (sha(readFileSync(compiler)) !== receipt.compiler_sha256 || sha(readFileSync(core)) !== receipt.core_bytes_sha256) throw new WebDiagnostic('ink-input-changed', 'Admitted compiler or core bytes changed');
  if (!['javascript', 'rust'].includes(target)) throw new WebDiagnostic('ink-target', 'This integration currently emits JavaScript or a Rust project; Wasm/graphics integration remains on the complete checklist');
  const destination = path.join(output, target === 'javascript' ? 'program.mjs' : 'rust');
  const args = ['build', core, '--core', '--target', target, '-o', destination];
  if (selection) args.push('--selection', path.resolve(selection));
  const stdout = invoke(compiler, args, timeoutMs);
  if (sha(readFileSync(compiler)) !== receipt.compiler_sha256) throw new WebDiagnostic('ink-compiler-changed', 'Selected compiler changed during lowering');
  const javascriptArtifacts=target==='javascript'?packageGeneratedJavaScript(destination):null;
  if(sha(readFileSync(compiler))!==receipt.compiler_sha256||sha(readFileSync(core))!==receipt.core_bytes_sha256)throw new WebDiagnostic('ink-input-changed','Compiler or admitted core changed during artifact packaging');
  const record = {format: 'ink-web-output-v1', admission: receipt.identity, compiler_sha256: receipt.compiler_sha256, target, destination, compiler_process_timeout_ms: timeoutMs, selection: selection ? sha(readFileSync(selection)) : null, stdout: stdout.trim(), trust: 'Existing core checks evidence; frontend, literal lowering, native support and target toolchains remain trusted.'};
  if(javascriptArtifacts)record.javascript_artifacts=javascriptArtifacts;
  writeFileSync(path.join(output, target + '.json'), JSON.stringify(record, null, 2) + '\n');
  const policyFile=path.join(output,'storage-retention.json');
  if(existsSync(policyFile)){
    const policy=JSON.parse(readFileSync(policyFile));
    for(const name of [target==='javascript'?'program.mjs':'rust',target+'.json',...(javascriptArtifacts?[javascriptArtifacts.metadata_file,'program.mjs.packaging.json']:[])]){
      if(!policy.keep.some(item=>item.path===name))policy.keep.push({path:name,reason:'Selected compiled output or required artifact/identity metadata'});
      policy.safe_to_remove=policy.safe_to_remove.filter(item=>item.path!==name);
    }
    const plan=target==='javascript'?'program.mjs.plan.json':null;
    if(plan&&existsSync(path.join(output,plan))&&!policy.keep.some(item=>item.path===plan)&&!policy.safe_to_remove.some(item=>item.path===plan))policy.safe_to_remove.push({path:plan,reason:'Completed derived compiler planning output; admitted core/source/compiler identity and artifact reconstruction metadata retain required reproduction inputs. No selected measurement or execution authority.'});
    writeFileSync(policyFile,JSON.stringify(policy,null,2)+'\n');
  }
  return record;
}
