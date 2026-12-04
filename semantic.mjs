import {emitSemanticInk as javascript} from '@ink/raising-javascript';
import {emitSemanticInk as typescript} from '@ink/raising-typescript';
import {emitSemanticInk as jsx} from '@ink/raising-jsx';
import {emitSemanticInk as tsx} from '@ink/raising-tsx';
import {validateUnit,WebDiagnostic} from '@ink/web-ir';
const frontends={javascript,typescript,jsx,tsx};
export function emitSemanticInk(unit,options={}) {
  validateUnit(unit);
  const emit=frontends[unit.dialect];
  if(!emit)throw new WebDiagnostic('ink-semantic-unsupported','Executable '+unit.dialect+' semantics remain on the complete checklist');
  return emit(unit,options);
}
