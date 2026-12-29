import {ident} from 'css-tree';
import {math} from './math.mjs';
import {
  variants, pascal, vector, boxed, quote, comma, id, isFunc, keyword, numeric,
  split, listValue,
} from './common.mjs';
import {aliases, longhands, shorthands} from './properties.mjs';

const transforms = new Map([
  ['Translate','pp'],['TranslateX','p'],['TranslateY','p'],['TranslateZ','l'],['Translate3D','ppl'],
  ['Rotate','a'],['RotateX','a'],['RotateY','a'],['RotateZ','a'],['Rotate3D','nnna'],
  ['Scale','nn'],['ScaleX','n'],['ScaleY','n'],['ScaleZ','n'],['Scale3D','nnn'],
  ['Skew','aa'],['SkewX','a'],['SkewY','a'],['Matrix','nnnnnn'],
  ['Matrix3D','n'.repeat(16)],['Perspective','d'],
].map(([name,args]) => [name.toLowerCase(),[name,args]]));
const timings = variants('linear ease ease-out ease-in ease-in-out');
const stepPositions = variants('jump-start jump-end jump-none jump-both start end');
const motionEnums = new Map([
  ['transition-behavior',variants('normal allow-discrete')],
  ['animation-composition',variants('replace add accumulate')],
  ['animation-direction',variants('normal reverse alternate alternate-reverse')],
  ['animation-fill-mode',variants('none forwards backwards both')],
  ['animation-play-state',variants('running paused')],
]);

export function individual(ctx,property,nodes) {
  const type='css::v::'+pascal(property)+'::';
  if (id(nodes[0]) === 'none') return boxed(type+'None');
  if (property === 'translate') {
    const [x,y=numeric(0),z=numeric(0)] = nodes;
    ctx.check(nodes.length<=3,x,'Invalid translate components');
    return boxed(type+'Translate('+ctx.distance(x)+', '+ctx.distance(y)+', '+ctx.length(z)+')');
  }
  if (property === 'scale') {
    const [x,y=x,z=numeric(1)] = nodes;
    ctx.check(nodes.length<=3,x,'Invalid scale components');
    const scale = n=>'css::scale_factor('+ctx.fraction(n)+')';
    return boxed(type+'Scale('+[x,y,z].map(scale).join(', ')+')');
  }
  const parts = nodes.slice();
  const angleFirst = parts[0].type === 'Dimension' || ctx.isMath(parts[0]) && !['Dimension','Function'].includes(parts.at(-1).type);
  const field = angleFirst ? parts.shift() : parts.pop();
  const angle=ctx.angleCSS(field);
  if (!parts.length) return boxed(type+'Rotate('+angle+')');
  if (parts.length === 1 && ['x','y','z'].includes(id(parts[0]))) {
    const key=id(parts.pop());
    for (const axis of ['x','y','z']) parts.push(numeric(Number(key===axis)));
  }
  ctx.check(parts.length===3,field,'Expected a rotation axis');
  return boxed(type+'Rotate3D('+parts.map(n=>ctx.numberValue(n)).join(', ')+', '+angle+')');
}

export function transform(ctx, nodes) {
  if (nodes.length === 1 && id(nodes[0]) === 'none') return 'css::g::transform::Transform(Default::default())';
  const operations = nodes.map(node => {
    ctx.check(node.type === 'Function',node,'Expected a transform function');
    const key = node.name.toLowerCase();
    const operation = transforms.get(key);
    if (!operation) ctx.error(node,'Unsupported transform ' + node.name);
    const args = split(node.children).map(group => {
      ctx.check(group.length === 1,node,'Expected one transform argument between commas');
      return group[0];
    });
    const angle = x => ctx.angleCSS(x);
    const number = x => key.startsWith('scale') ? 'css::v::Number::new('+ctx.fraction(x)+')' : ctx.numberValue(x);
    if (args.length === 1 && ['translate','scale','skew'].includes(key)) args.push(key === 'scale' ? args[0] : numeric(0));
    ctx.check(operation[1].length === args.length,node,'Incorrect argument count for ' + node.name);
    const values = args.map((x,i) => {
      switch (operation[1][i]) {
        case 'a': return angle(x);
        case 'n': return number(x);
        case 'p': return ctx.distance(x);
        case 'l': return ctx.length(x);
        case 'd': return 'css::g::transform::PerspectiveFunction::'+(id(x)==='none' ? 'None' : 'Length('+ctx.length(x,true)+')');
      }
    });
    if (key === 'matrix') {
      const fields = values.map((s,i) => 'abcdef'[i] + ': ' + s);
      return 'css::TransformOp::Matrix(css::g::transform::Matrix { ' + fields.join(', ') + ' })';
    }
    if (key === 'matrix3d') {
      const fields=values.map((value,i)=>'m'+(1+Math.floor(i/4))+(1+i%4)+': '+value);
      return 'css::TransformOp::Matrix3D(css::g::transform::Matrix3D { '+fields.join(', ')+' })';
    }
    return 'css::TransformOp::' + operation[0] + '(' + values.join(', ') + ')';
  });
  return 'css::g::transform::Transform(' + vector(operations) + '.into())';
}

export function transformOrigin(ctx, nodes) {
  let [a, b = keyword('center'), depth = numeric(0)] = nodes;
  if (['top','bottom'].includes(id(a)) || ['left','right'].includes(id(b))) [a,b] = [b,a];
  const axis = (x, horizontal) => {
    if (id(x) === 'center') return 'css::OriginAxis::Center';
    if ((horizontal ? ['left','right'] : ['top','bottom']).includes(id(x))) {
      return 'css::OriginAxis::Side(css::' + (horizontal ? 'Horizontal' : 'Vertical') + '::' + pascal(id(x)) + ')';
    }
    return 'css::OriginAxis::Length(' + ctx.distance(x) + ')';
  };
  return boxed('css::v::TransformOrigin { horizontal: ' + axis(a,true) + ', vertical: ' + axis(b,false) + ', depth: ' + ctx.length(depth) + ' }');
}

// One CSS stop may describe a flat segment with two input positions.
// Stylo resolves omitted positions and clamps decreasing inputs in order.
function linearEasing(c,node) {
  const groups=split(node.children);
  c.check(groups.length>=2,node,'linear() needs at least two stops');
  const stops=groups.flatMap(group=>{
    let output;
    const positions=[];
    for (const part of group) {
      let value,percent;
      if (c.isMath(part)) {
        const result=math(c,[part],'ratio');
        percent=result.length;
        value='css::fraction('+result.rust+')';
      } else {
        percent=part.type==='Percentage';
        c.check(percent || part.type==='Number',part,'Expected a number or percentage');
        value=c.scalar(part,-Infinity,Infinity,percent ? .01 : 1);
      }
      if (percent) positions.push('Some('+value+')');
      else {
        c.check(!output,part,'A linear stop has only one output');
        output=value;
      }
    }
    c.check(output && positions.length<=2,node,'Invalid linear easing stop');
    return (positions.length ? positions : ['None']).map(x=>'('+output+', '+x+')');
  });
  return 'css::linear_easing('+vector(stops)+')';
}

function timing(ctx, node) {
  const name = id(node);
  if (timings.has(name)) return 'css::v::TimingFunction::Keyword(css::TimingKeyword::' + timings.get(name) + ')';
  if (isFunc(node,'linear')) return linearEasing(ctx,node);
  if (isFunc(node,'cubic-bezier')) {
    const numbers = node.children.filter(x => !comma(x));
    ctx.check(numbers.length === 4,node,'A cubic-bezier() needs four coordinates');
    const args = numbers.map((x,i) => {
      const n=i%2 || ctx.isMath(x) ? ctx.numberValue(x) : 'css::v::Number::new('+ctx.scalar(x,0,1)+')';
      return ['x1','y1','x2','y2'][i] + ': ' + n;
    });
    return 'css::v::TimingFunction::CubicBezier { ' + args.join(', ') + ' }';
  }
  let count, position;
  if (name === 'step-start' || name === 'step-end') {
    count = 1;
    position = name.slice(5);
  } else if (isFunc(node,'steps')) {
    const [n, , pos] = node.children;
    position = pos ? id(pos) : 'end';
    count = ctx.integerValue(n,position === 'jump-none' ? 2 : 1);
  } else ctx.error(node,'Unsupported easing function');
  ctx.check(stepPositions.has(position),node,'Invalid step position');
  return 'css::v::TimingFunction::Steps(css::v::Integer::new(' + count + '), css::StepPosition::' + stepPositions.get(position) + ')';
}

export function motionValue(ctx, property,nodes) {
  if (property === 'transition-property' && nodes.length === 1 && id(nodes[0]) === 'none') return listValue(property,[]);
  return listValue(property,split(nodes).map(group => {
    ctx.check(group.length === 1,group[0],'Expected a single animation value');
    const node = group[0];
    const key = id(node);
    if (property.endsWith('-timing-function')) return timing(ctx, node);
    if (property.endsWith('-delay') || property.endsWith('-duration')) {
      if (property === 'animation-duration' && key === 'auto') return 'css::v::AnimationDuration::auto()';
      const duration=property.endsWith('-duration');
      let time;
      if (ctx.isMath(node)) {
        const value=math(ctx,[node],'time');
        ctx.check(value.length,node,'Expected a time calculation');
        time='css::calc_time('+value.rust+', '+duration+')';
      } else {
        ctx.check(node.type === 'Dimension' && ['s','ms'].includes(node.unit.toLowerCase()),node,'Expected a CSS time');
        const seconds=ctx.scalar(node,duration ? 0 : -Infinity,Infinity,node.unit.toLowerCase()==='ms' ? .001 : 1);
        time='css::v::Time::from_seconds('+seconds+')';
      }
      return property === 'animation-duration' ? 'css::v::AnimationDuration::Time(' + time + ')' : time;
    }
    if (property === 'transition-property') {
      if (key === 'all') return 'css::v::TransitionProperty::NonCustom(css::Short::All.into())';
      const property = aliases.get(key) ?? key;
      if (longhands.has(property) || shorthands.has(property)) {
        const ty = longhands.has(property) ? 'Id' : 'Short';
        return 'css::v::TransitionProperty::NonCustom(css::' + ty + '::' + pascal(property) + '.into())';
      }
      // Unknown property names are valid transition list entries. Keep them
      // in place so a following known property retains its correct duration.
      ctx.check(node.type==='Identifier' && key!=='none',node,'Invalid transition property');
      const decoded=ident.decode(node.name);
      if (decoded.startsWith('--')) {
        ctx.check(decoded.length>2,node,'Invalid custom property');
        return 'css::v::TransitionProperty::Custom('+quote(decoded.slice(2))+'.into())';
      }
      return 'css::v::TransitionProperty::Unsupported(css::CustomIdent('+quote(decoded)+'.into()))';
    }
    if (property === 'animation-name') {
      if (key === 'none') return 'css::v::AnimationName::none()';
      return 'css::animation(' + quote(node.type === 'String' ? node.value : ident.decode(node.name)) + ')';
    }
    if (property === 'animation-iteration-count') {
      if (key === 'infinite') return 'css::v::AnimationIterationCount::Infinite';
      return 'css::v::AnimationIterationCount::Number(css::Positive('+ctx.numberValue(node,true)+'))';
    }
    const kind = motionEnums.get(property)?.get(key);
    if (!kind) ctx.error(node,'Unsupported motion value ' + key);
    return 'css::v::' + pascal(property) + '::' + kind;
  }));
}

export function motion(ctx, property,nodes,put) {
  const animation = property === 'animation';
  const zero = {type:'Dimension',value:'0',unit:'s'};
  const defaults = {duration:zero, delay:zero, 'timing-function':keyword('ease')};
  if (animation) Object.assign(defaults,{name:keyword('none'), direction:keyword('normal'),
    'iteration-count': numeric(1), 'fill-mode': keyword('none'), 'play-state':keyword('running')});
  else Object.assign(defaults,{property:keyword('all'), behavior:keyword('normal')});
  const rows = split(nodes).map(group => {
    const values = new Map();
    for (const token of group) {
      const k = id(token);
      let key;
      if (ctx.isMath(token)) {
        const timed=math(ctx,[token],'time').length;
        ctx.check(timed || animation,token,'Expected a time in a transition');
        key=timed ? (values.has('duration') ? 'delay' : 'duration') : 'iteration-count';
      } else if (token.type === 'Dimension') key = values.has('duration') ? 'delay' : 'duration';
      else if ((timings.has(k) || ['step-start','step-end'].includes(k) || token.type === 'Function') &&
               !(animation && values.has('timing-function') && token.type==='Identifier')) key = 'timing-function';
      else if (animation && (k === 'infinite' || token.type === 'Number')) key = 'iteration-count';
      else if (animation) {
        key = ['direction','fill-mode','play-state'].find(field => !values.has(field) && motionEnums.get('animation-'+field).has(k)) ?? 'name';
      } else key = motionEnums.get('transition-behavior').has(k) ? 'behavior' : 'property';
      ctx.check(!values.has(key),token,'Duplicate ' + property + ' ' + key);
      values.set(key,token);
    }
    return values;
  });
  for (const [field,initial] of Object.entries(defaults)) {
    const values = rows.flatMap((row,i) => [...i ? [{type:'Operator',value:','}] : [], row.get(field) ?? initial]);
    put(property+'-'+field,values);
  }
}
