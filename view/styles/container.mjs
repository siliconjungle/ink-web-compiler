// CSS Conditional 5 size queries. Collect the axes for the entire condition
// before lookup: "or" still needs one ancestor that supports both features.
import {ident} from 'css-tree';
import {float,id,quote} from './common.mjs';
import {math} from './math.mjs';
import {mediaOperand} from './media.mjs';
import {wide} from './properties.mjs';

const sizes=new Map([
  ['width',['q.width','Width']],['height',['q.height','Height']],
  ['inline-size',['q.inline_size','Inline']],['block-size',['q.block_size','Block']],
  ['aspect-ratio',['(q.width / q.height)','Width','Height']],
]);

function length(c,node) {
  const unit=node.unit?.toLowerCase();
  if (unit==='em' || unit==='rem') return 'q.'+unit+' * '+float(c.number(node));
  const relative=/^cq(w|h|i|b|min|max)$/.exec(unit);
  if (relative) {
    const dimension={w:'q.ancestor_width',h:'q.ancestor_height',i:'q.ancestor_inline',b:'q.ancestor_block',
      min:'q.ancestor_width.min(q.ancestor_height)',max:'q.ancestor_width.max(q.ancestor_height)'}[relative[1]];
    return dimension+' * '+float(c.number(node)/100);
  }
  const viewport=/^[lsd]?v(w|h|min|max)$/.exec(unit);
  if (viewport) {
    const dimension={w:'q.viewport_width',h:'q.viewport_height',min:'q.viewport_width.min(q.viewport_height)',
      max:'q.viewport_width.max(q.viewport_height)'}[viewport[1]];
    return dimension+' * '+float(c.number(node)/100);
  }
  return float(c.pixels(node,false));
}

function operand(c,node,feature) {
  if (feature==='aspect-ratio') return mediaOperand(c,node,feature);
  if (node.type!=='Function') return length(c,node);
  const terms=Object.assign(Object.create(c),{
    budget:c.budget.bind(c),
    lengthUnit:n=>'css::v::NoCalcLength::from_px('+length(c,n)+')',
  });
  const result=math(terms,[node]);
  c.check(result.length && !result.percent,node,'Expected a container-query length without percentages');
  return 'css::media_length('+result.rust+')';
}

function expression(c,node,axes) {
  c.budget(node);
  const term=n=>'('+expression(c,n,axes)+')';
  const reading=name=>{
    const item=sizes.get(name);
    c.check(item,node,'Unsupported container feature '+name);
    for (const axis of item.slice(1)) axes.add(axis);
    return item[0];
  };
  if (node.type==='Condition') {
    const parts=node.children;
    c.check(node.kind==='container' && parts.length,node,'Expected a container size condition');
    if (parts.length===1) return expression(c,parts[0],axes);
    if (id(parts[0])==='not') {
      c.check(parts.length===2,node,'A negated container query requires one condition');
      return '!'+term(parts[1]);
    }
    const op=id(parts[1]);
    c.check(['and','or'].includes(op) && parts.length%2===1 && parts.every((p,i)=>i%2===0 || id(p)===op),
      node,'Mixed container query operators need parentheses');
    return parts.filter((_,i)=>i%2===0).map(term).join(op==='and' ? ' && ' : ' || ');
  }
  if (node.type==='Feature') {
    const feature=node.name.toLowerCase(),key=feature.replace(/^(min|max)-/,'');
    if (feature==='orientation') {
      axes.add('Width');
      axes.add('Height');
      if (!node.value) return 'true';
      c.check(['landscape','portrait'].includes(id(node.value)),node,'Invalid container orientation');
      return id(node.value)==='landscape' ? 'q.width > q.height' : 'q.width <= q.height';
    }
    const value=reading(key);
    if (!node.value && key===feature) return value+' != 0f32';
    c.check(node.value && !id(node.value),node,'Expected a container feature value');
    const comparison=feature.startsWith('min-') ? '>=' : feature.startsWith('max-') ? '<=' : '==';
    return value+' '+comparison+' '+operand(c,node.value,key);
  }
  if (node.type==='FeatureRange') {
    const features=[node.left,node.middle,node.right].filter(n=>n?.type==='Identifier');
    c.check(features.length===1,node,'Expected one feature in a container range');
    const key=id(features[0]),value=reading(key);
    if (node.right) c.check(node.middle===features[0] && ['<','>'].includes(node.leftComparison?.[0]) &&
      node.leftComparison[0]===node.rightComparison?.[0],node,'Container range comparisons must have the same direction');
    const side=n=>n===features[0] ? value : operand(c,n,key);
    const compare=(a,op,b)=>{
      c.check(['<','>','=','<=','>='].includes(op),node,'Invalid container range comparison');
      return side(a)+' '+(op==='=' ? '==' : op)+' '+side(b);
    };
    const left=compare(node.left,node.leftComparison,node.middle);
    return node.right ? left+' && '+compare(node.middle,node.rightComparison,node.right) : left;
  }
  c.error(node,'Unsupported container query '+(node.feature ?? node.type));
}

export function containerQuery(c,node,index) {
  const args=node.prelude?.children ?? [];
  c.check(node.block && args.length>0 && args.length<=2 && args.at(-1).type==='Condition',
    node,'Expected an optional container name, a size condition and a block');
  let name='None';
  if (args.length===2) {
    const key=id(args[0]);
    c.check(key && !wide.has(key) && !['none','default','not','and','or'].includes(key),
      args[0],'Invalid query container name');
    name='Some('+quote(ident.decode(args[0].name))+')';
  }
  const axes=new Set();
  const test=expression(c,args.at(-1),axes);
  const axisList=[...axes].map(axis=>'css::container::Axis::'+axis);
  return 'css::container::Query { id: '+index+', name: '+name+', axes: &['+axisList.join(', ')+
    '], test: |'+(test.includes('q.') ? 'q' : '_')+'| '+test+' }';
}
