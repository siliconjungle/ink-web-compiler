// Typed dimensional checks before constructing Stylo's calculation tree.
// Keep percentages as percentages, especially across intrinsic grid sizing.
import {boxed, float, id, isFunc, numeric, pascal, split, variants, vector} from './common.mjs';

const rounding = variants('nearest up down to-zero');
const constants = new Map([['pi',Math.PI],['e',Math.E]]);
const functions = new Set('calc min max clamp abs sign mod rem round hypot sqrt exp pow log progress sin cos tan'.split(' '));
export const isMath = node => node?.type === 'Function' && functions.has(node.name.toLowerCase());

function number(value) {
  return {length:false,percent:false,
    rust:'css::Math::Leaf(css::Leaf::Number(css::v::number::NoCalcNumber::new('+value+')))'};
}

function call(c,node,dimension) {
  const kind = node.name.toLowerCase();
  if (!functions.has(kind)) c.error(node,'Unsupported CSS function '+kind);
  const groups = split(node.children);
  let strategy = 'Nearest';
  if (kind === 'round' && groups[0].length === 1 && rounding.has(id(groups[0][0]))) {
    strategy = rounding.get(id(groups.shift()[0]));
  }
  if (kind === 'round' && groups.length === 1) groups.push([numeric(1)]);
  const trig = ['sin','cos','tan'].includes(kind);
  const args = groups.map((group,index) => {
    c.check(group.length,node,'Missing operand in '+kind+'()');
    if (kind === 'clamp' && index !== 1 && group.length === 1 && id(group[0]) === 'none') return null;
    return math(c,group,trig ? 'angle' : dimension);
  });
  const valid = args.filter(Boolean);
  c.check(valid.length && valid.every(arg => arg.length === valid[0].length),node,'Incompatible comparison units');
  let length = valid[0].length;
  const percent = valid.some(arg=>arg.percent);
  const terms = valid.map(arg=>arg.rust);
  const arity = count => c.check(args.length === count,node,kind+'() requires '+count+' operands');
  const scalar = () => c.check(!length,node,kind+'() requires unitless operands');
  const boxes = () => terms.map(boxed).join(', ');
  let rust;
  switch (kind) {
    case 'clamp':
      arity(3);
      if (!args[0] && !args[2]) return args[1];
      if (!args[0] || !args[2]) {
        rust = 'MinMax('+vector(terms)+'.into(), css::g::calc::MinMaxOp::'+(args[0] ? 'Max' : 'Min')+')';
      } else rust = 'Clamp { min: '+boxed(terms[0])+', center: '+boxed(terms[1])+', max: '+boxed(terms[2])+' }';
      break;
    case 'min': case 'max':
      rust = 'MinMax('+vector(terms)+'.into(), css::g::calc::MinMaxOp::'+pascal(kind)+')';
      break;
    case 'mod': case 'rem':
      arity(2);
      rust = 'ModRem { dividend: '+boxed(terms[0])+', divisor: '+boxed(terms[1])+', op: css::g::calc::ModRemOp::'+pascal(kind)+' }';
      break;
    case 'round':
      arity(2);
      rust = 'Round { strategy: css::g::calc::RoundingStrategy::'+strategy+', value: '+boxed(terms[0])+', step: '+boxed(terms[1])+' }';
      break;
    case 'hypot': rust = 'Hypot('+vector(terms)+'.into())'; break;
    case 'progress':
      arity(3);
      length = false;
      rust = 'Progress { clamping_mode: css::g::calc::ProgressClampingMode::Clamp, value: '+boxed(terms[0])+
        ', start: '+boxed(terms[1])+', end: '+boxed(terms[2])+' }';
      break;
    case 'log':
      scalar();
      if (terms.length !== 1) arity(2);
      rust = 'Log('+boxed(terms[0])+', css::g::Optional::'+(terms.length === 1 ? 'None' : 'Some('+boxed(terms[1])+')')+')';
      break;
    case 'pow': arity(2); scalar(); rust = 'Pow('+boxes()+')'; break;
    case 'sqrt': case 'sin': case 'cos': case 'tan': case 'exp': case 'sign': case 'abs':
      arity(1);
      if (kind === 'sign' || trig) length = false;
      else if (kind !== 'abs') scalar();
      rust = pascal(kind)+'('+boxes()+')';
      break;
    default: c.error(node,'Unsupported CSS function '+kind);
  }
  return {length,percent,rust:'css::Math::'+rust};
}

export function math(c,nodes,dimension='length') {
  let at = 0;
  const walk = priority => {
    const node = nodes[at++];
    c.check(node,nodes[0],'Missing CSS arithmetic operand');
    let out;
    if (node.type === 'Parentheses' || isFunc(node,'calc')) {
      c.check(node.children.length,node,'Missing CSS arithmetic operand');
      out = math(c,node.children,dimension);
    } else if (node.type === 'Function') out = call(c,node,dimension);
    else if (node.type === 'Percentage') {
      c.check(dimension!=='angle' && dimension!=='time',node,'Angles and times cannot contain percentages');
      const make = dimension==='ratio' ? 'fraction_leaf' : 'percent_leaf';
      out = {length:true,percent:true,rust:'css::'+make+'('+c.scalar(node,-Infinity,Infinity,.01)+')'};
    } else if (node.type === 'Number') out = number(c.scalar(node));
    else if (constants.has(id(node))) out = number(float(constants.get(id(node))));
    else if (dimension==='angle') {
      out = {length:true,percent:false,rust:'css::Math::Leaf(css::Leaf::Angle(css::v::angle::NoCalcAngle::from_degrees('+c.angleValue(node)+')))'};
    } else if (dimension==='time') {
      const unit=node.unit?.toLowerCase();
      c.check(node.type==='Dimension' && ['ms','s'].includes(unit),node,'Expected a CSS time');
      const seconds=c.scalar(node,-Infinity,Infinity,unit==='ms' ? .001 : 1);
      out = {length:true,percent:false,rust:'css::Math::Leaf(css::Leaf::Time(css::v::NoCalcTime::from_seconds('+seconds+')))'};
    } else if (dimension==='pixels') {
      // BorderSideWidth exposes a pixel constructor only. Convert each
      // absolute unit while retaining dimension checks on the entire tree.
      out={...number(c.pixelValue(node,false)),length:true};
    } else {
      c.check(dimension==='length',node,'Expected a number or percentage');
      out = {length:true,percent:false,rust:'css::Math::Leaf(css::Leaf::Length('+c.lengthUnit(node)+'))'};
    }
    while (at < nodes.length) {
      const op = nodes[at].value?.trim();
      const order = op === '*' || op === '/' ? 2 : op === '+' || op === '-' ? 1 : 0;
      c.check(nodes[at].type === 'Operator' && order,nodes[at],'Expected a CSS arithmetic operator');
      if (order <= priority) break;
      at++;
      const right = walk(order);
      c.check(order === 1 ? out.length === right.length : !right.length || (!out.length && op === '*'),
        node,'Incompatible CSS arithmetic units');
      const rhs = op === '-' ? 'css::Math::Negate('+boxed(right.rust)+')' : op === '/' ?
        'css::Math::Invert('+boxed(right.rust)+')' : right.rust;
      const rust = 'css::Math::'+(order === 1 ? 'Sum' : 'Product')+'('+vector([out.rust,rhs])+'.into())';
      c.budget(node,Math.ceil(rust.length/32));
      out = {length:out.length || right.length,percent:out.percent || right.percent,rust};
    }
    return out;
  };
  const value = walk(0);
  c.check(at === nodes.length,nodes[at],'Unexpected CSS arithmetic token');
  return value;
}
