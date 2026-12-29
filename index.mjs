import {raise as javascript} from '@ink/raising-javascript';
import {raise as typescript} from '@ink/raising-typescript';
import {raise as jsx} from '@ink/raising-jsx';
import {raise as tsx} from '@ink/raising-tsx';
import {raise as html} from '@ink/raising-html';
import {raise as css} from '@ink/raising-css';
import {lower as htmlOutput} from '@ink/lowering-html';
import {lower as cssOutput} from '@ink/lowering-css';
import {lower as jsxOutput} from '@ink/lowering-jsx';
import {lower as tsxOutput} from '@ink/lowering-tsx';
import {WebDiagnostic} from '@ink/web-ir';
export {lowerComponentValues,lowerUnicodeRanges} from '@ink/lowering-css';
export {emitTypedInk, discoverTypedInk} from './typed.mjs';
export {emitScalarInk} from './scalar.mjs';
export {emitSemanticInk} from './semantic.mjs';
export {checkInk, checkProjectInk, compileInk} from './ink.mjs';
export {loadProject} from './project.mjs';
export {emitProjectInk} from './project-semantic.mjs';
export {emitDocumentInk} from '@ink/raising-html';
export {emitSelectorInk,emitSelectorBatchInk,emitStylesheetCandidatesInk,raiseComponentValues,emitComponentValuesInk,raiseUnicodeRanges,emitUnicodeRangesInk,emitCustomPropertiesInk} from '@ink/raising-css';
export {raiseMath,emitMathInk} from '@ink/raising-css';
const frontends = {javascript, typescript, jsx, tsx, html, css};
const outputs = {html: htmlOutput, css: cssOutput, jsx: jsxOutput, tsx: tsxOutput};
export function raise(source, options = {}) {
  const fn = frontends[options.dialect ?? 'javascript'];
  if (!fn) throw new WebDiagnostic('frontend', 'Unknown source dialect');
  return fn(source, options);
}
export function lower(unit, target) {
  if (!outputs[target]) throw new WebDiagnostic('output', 'Unknown source output format');
  return outputs[target](unit);
}
export {compileView, buildView, compileStyles, compileInline, checkViewTypes, renderView, openView, exportRustView} from './view.mjs';
