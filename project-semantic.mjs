import {emitProjectInk as javascript} from '@ink/raising-javascript';
import {checkJSXCapture, transformProjectScript, transformRecord} from './project-jsx.mjs';
import {digest,WebDiagnostic} from '@ink/web-ir';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const implementation=createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex');

// The orchestrator captures dialect transformations before invoking the
// independent JavaScript graph linker. No factory/library names grant behavior.
export function emitProjectInk(project,options={}) {
  const {identity,...payload}=project;
  if(digest(payload)!==identity)throw new WebDiagnostic('module-identity','Captured project changed');
  const jsx=project.resolution?.jsx;
  checkJSXCapture(jsx,options);
  const intermediates=[];
  const modules=project.modules.map(module=>{
    if(!['typescript','jsx','tsx'].includes(module.unit.dialect))return module;
    const transformed=transformProjectScript(module.unit,jsx,options);
    if(jsx && (!module.transformation || digest(transformRecord(transformed))!==digest(module.transformation)))
      throw new WebDiagnostic('module-identity','Captured transformation or source map changed',{filename:module.filename});
    intermediates.push({format:'ink-web-project-transformed-javascript-v1',filename:module.filename,input_identity:module.unit.identity,unit_identity:transformed.unit.identity,source_sha256:transformed.unit.source_sha256,source:transformed.unit.source,source_map:transformed.source_map,transform:transformed.transform});
    return {...module,unit:transformed.unit};
  });
  const runtime=intermediates.length?{...payload,modules,source_bytes:modules.reduce((bytes,m)=>bytes+Buffer.byteLength(m.unit.source),0),scope:'Captured runtime graph after isolated dialect transformations; project type checking and source preservation remain open'}:payload;
  const input={...runtime,identity:digest(runtime)},result=javascript(input,options);
  return {...result,frontend:{name:'@ink/web-compiler-project',implementation_sha256:implementation,input_project:identity,javascript:result.frontend,transforms:intermediates.map(i=>({filename:i.filename,input_identity:i.input_identity,unit_identity:i.unit_identity,transform:i.transform}))},intermediates,
    scope:'Captured JS/TS/JSX/TSX project execution through isolated transformations. JSX runtime imports use captured modules. Project type checking and type-dependent module emission remain open. '+result.scope};
}
