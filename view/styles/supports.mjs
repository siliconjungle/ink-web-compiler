// CSS Conditional Rules. A feature test is evaluated by the same lowering
// routines as an active declaration. Inactive rules never contribute layers,
// keyframes, variables or declarations to the generated stylesheet.
import {ident} from 'css-tree';
import {WebDiagnostic} from '@ink/web-ir';
import {comma,id,isFunc} from './common.mjs';
import {aliases,longhands,shorthands} from './properties.mjs';
import {compileSelectors} from './selectors.mjs';

// These selectors have syntax and Stylo variants but the pinned Blitz
// matcher always reports false. The host supplies :focus-visible separately.
const unmatched = new Set(('autofill default defined fullscreen in-range indeterminate invalid lang modal out-of-range '+
  'placeholder-shown popover-open read-only read-write target user-invalid user-valid valid visited').split(' '));
const has = (nodes,predicate) => nodes.some(node=>predicate(node) ||
  node.children && has(node.children,predicate) || node.selector && has([node.selector],predicate));

function declaration(probe,node) {
  const key=ident.decode(node.property).toLowerCase();
  const prop=aliases.get(key) ?? key;
  if (prop.startsWith('--')) return prop.length>2;
  if (!longhands.has(prop) && !shorthands.has(prop) && prop!=='container') return false;
  // The CPU backend currently discards the backdrop filter argument.
  if (prop==='backdrop-filter') return false;
  if (node.value?.type !== 'Value') return false;
  const tokens=node.value.children;
  // Size predicates use the host's content boxes. Relative lengths in
  // ordinary property values still go through Stylo's missing size hook.
  if (has(tokens,n=>n.type==='Dimension' && /^cq(w|h|i|b|min|max)$/i.test(n.unit))) return false;
  // A spanner disables the column layout for its parent in the pinned
  // engine. Avoid enabling a multi-column enhancement that requires one.
  if (prop==='column-span' && id(tokens[0])==='all') return false;
  // Vello CPU treats luminance masks as alpha masks.
  if (['mask','mask-mode','mask-type'].includes(prop) && tokens.some(n=>id(n)==='luminance')) return false;
  // Only one filter node is executed. Color-matrix and component-transfer
  // effects currently have no implementation in this Vello CPU backend.
  if (prop==='filter' && (tokens.length!==1 || (tokens[0].type==='Function' &&
      !isFunc(tokens[0],'blur') && !isFunc(tokens[0],'drop-shadow') && !isFunc(tokens[0],'var')))) return false;
  if (has(tokens,n=>isFunc(n,'var'))) {
    // Custom property values are substituted after the support check.
    return !has(tokens,n=>isFunc(n,'var') && (n.children[0]?.type!=='Identifier' ||
      !n.children[0].name.startsWith('--') || n.children.length>1 && !comma(n.children[1])));
  }
  // Accepting a typed perspective value is distinct from being able to paint
  // perspective. Do not select a 3D enhancement in an affine-only host.
  if (prop === 'perspective' || prop === 'perspective-origin' || prop === 'line-clamp') return false;
  if (prop === 'transform-style' && id(tokens[0]) === 'preserve-3d') return false;
  if (prop === 'transform' && has(tokens,n=>n.type==='Function' &&
      /^(?:perspective|matrix3d|rotate[xy]|rotate3d|translatez|translate3d|scalez|scale3d)$/i.test(n.name))) return false;
  // A URL used only in a syntax query does not load or embed its resource.
  probe.featureTest=true;
  probe.declarations([node]);
  return true;
}

function term(ctx,node) {
  if (node.type === 'Condition') return condition(ctx,node);
  if (node.type === 'GeneralEnclosed') return false;
  const probe=new ctx.constructor(ctx.unit);
  probe.remaining=ctx.remaining;
  try {
    if (node.type === 'SupportsDeclaration') return declaration(probe,node.declaration);
    if (node.type === 'FeatureFunction' && node.feature.toLowerCase() === 'selector' && node.value.type === 'Selector') {
      if (has([node.value],n=>n.type==='PseudoClassSelector' && unmatched.has(n.name.toLowerCase()))) return false;
      // A selector() support query requires every branch to be supported,
      // including branches that :is() or :where() would normally discard.
      probe.strictSelectors=true;
      compileSelectors(probe,{type:'SelectorList',children:[node.value]});
      return true;
    }
  } catch (error) {
    if (error instanceof WebDiagnostic && ['css-native-value','css-native-syntax','css-native-unsupported'].includes(error.code)) {
      return false;
    }
    throw error;
  } finally {
    ctx.remaining=probe.remaining;
  }
  ctx.error(node,'Malformed feature test');
}

function condition(ctx,node) {
  ctx.budget(node);
  ctx.check(node.kind==='supports' && node.type==='Condition' && node.children.length,node,'Expected a supports condition');
  const parts=node.children;
  if (parts.length===1) return term(ctx,parts[0]);
  if (id(parts[0])==='not') {
    ctx.check(parts.length===2,node,'A negated feature test needs one operand');
    return !term(ctx,parts[1]);
  }
  const op=id(parts[1]);
  ctx.check(['and','or'].includes(op) && parts.length%2===1 &&
    parts.every((n,i)=>i%2===0 || id(n)===op),node,'Mixed feature tests need parentheses');
  const tests=parts.filter((_,i)=>i%2===0).map(n=>term(ctx,n));
  return op==='and' ? tests.every(Boolean) : tests.some(Boolean);
}

// @import accepts both a supports condition and a single declaration
// without parentheses. Use precisely the probe for ordinary @supports.
export function supportsImport(ctx,node) {
  if (node.type==='Declaration') return term(ctx,{type:'SupportsDeclaration',declaration:node});
  return condition(ctx,node);
}

export function activeRules(ctx,nodes) {
  const result=[];
  for (const node of nodes) {
    if (node.type==='Atrule' && node.name.toLowerCase()==='supports') {
      ctx.check(node.block && node.prelude?.children?.length===1,node,'Expected a feature test and rule block');
      ctx.count.conditions++;
      if (condition(ctx,node.prelude.children[0])) {
        for (const rule of activeRules(ctx,node.block.children)) result.push(rule);
      }
    } else if (node.block?.children) {
      result.push({...node,block:{...node.block,children:activeRules(ctx,node.block.children)}});
    } else result.push(node);
  }
  return result;
}
