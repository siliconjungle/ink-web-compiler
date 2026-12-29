// Keep color spaces and missing components in Stylo. Converting these to
// eight-bit RGB in the compiler loses information for color-mix and animation.
import {comma,float,id,split,variants,vector} from './common.mjs';
import {isMath,math} from './math.mjs';

const predefined = variants('srgb srgb-linear display-p3 display-p3-linear a98-rgb prophoto-rgb rec2020 xyz-d50 xyz-d65');
predefined.set('xyz','XyzD65');
const spaces = new Map([...predefined,...variants('hsl hwb lab lch oklab oklch')]);
const polar = new Set(['hsl','hwb','lch','oklch']);
const methods = variants('shorter longer increasing decreasing');

// Numeric value of 100% per component. A null entry is an angle in degrees.
const bounds = new Map([
  ['rgb',[255,255,255]], ['hsl',[null,100,100]], ['hwb',[null,100,100]],
  ['lab',[100,125,125]], ['lch',[100,150,null]],
  ['oklab',[1,.4,.4]], ['oklch',[1,.4,null]], ['color',[1,1,1]],
]);

export function interpolation(c,nodes) {
  const [,space,method,keyword] = nodes, name = id(space);
  c.check(id(nodes[0]) === 'in' && spaces.has(name),space,'Expected a CSS interpolation space');
  c.check(nodes.length===2 || (nodes.length===4 && polar.has(name) &&
    methods.has(id(method)) && id(keyword)==='hue'),method,'Invalid hue interpolation method');
  return 'css::Interpolation { space: css::Space::'+spaces.get(name)+
    ', hue: css::Hue::'+(method ? methods.get(id(method)) : 'Shorter')+' }';
}

function mix(c,node) {
  const groups = split(node.children);
  const method = interpolation(c,groups.shift());
  c.check(groups.length >= 2,node,'Expected two colors to mix');
  const parts = groups.map(group => {
    c.check(group.length===1 || group.length===2,node,'Expected a color with an optional percentage');
    let [color,weight] = group;
    if (color.type==='Percentage' || (weight && isMath(color))) [color,weight] = [weight,color];
    let amount = 'None';
    if (weight) {
      if (isMath(weight)) {
        const value = math(c,[weight],'ratio');
        c.check(value.length && value.percent,weight,'A mix weight must be a percentage');
        amount = 'Some(css::fraction('+value.rust+').clamp(0.,1.))';
      } else {
        c.check(weight.type==='Percentage',weight,'A mix weight must be a percentage');
        amount = 'Some('+c.scalar(weight,0,100,.01)+')';
      }
    }
    return '('+c.color(color)+', '+amount+')';
  });
  return 'css::color_mix('+method+', '+vector(parts)+')';
}

function component(c,token,reference) {
  if (id(token)==='none') return 'None';
  let value;
  if (isMath(token)) {
    const tree = math(c,[token],reference===null ? 'angle' : 'ratio');
    value = 'css::channel_math('+tree.rust+', '+float(reference ?? 1)+')';
  } else if (reference===null && token.type==='Dimension') value = c.angleValue(token);
  else {
    c.check(token.type==='Number' || (reference!==null && token.type==='Percentage'),token,
      'Invalid CSS color component');
    value = c.scalar(token,-Infinity,Infinity,token.type==='Percentage' ? reference/100 : 1);
  }
  return 'Some('+value+')';
}

export function functionalColor(c,node) {
  let name = node.name.toLowerCase();
  if (name==='color-mix') return mix(c,node);
  if (name==='light-dark') {
    const pair = split(node.children);
    c.check(pair.length===2 && pair.every(group=>group.length===1),node,'Expected light and dark colors');
    return 'css::v::Color::LightDark(Box::new(css::g::color::GenericLightDark { light: '+
      c.color(pair[0][0])+', dark: '+c.color(pair[1][0])+' }))';
  }
  if (name==='rgba' || name==='hsla') name = name.slice(0,-1);
  if (!bounds.has(name)) c.error(node,'Unsupported CSS color function');
  const args = node.children.filter(n=>!comma(n) && !(n.type==='Operator' && n.value.trim()==='/'));
  if (id(args[0])==='from') c.error(node,'Relative color components need an origin color');
  let space = name==='rgb' ? 'srgb' : name;
  if (name==='color') {
    space = id(args.shift());
    if (!predefined.has(space)) c.error(node,'Unsupported CSS color profile');
  }
  c.check(args.length===3 || args.length===4,node,'Expected three color channels and optional alpha');
  const channels = bounds.get(name).map((bound,i)=>component(c,args[i],bound));
  channels.push(args[3] ? component(c,args[3],1) : 'Some(1f32)');
  const legacy = ['rgb','hsl','hwb'].includes(name);
  return 'css::absolute_color(css::Space::'+spaces.get(space)+', ['+channels.join(', ')+'], '+legacy+')';
}
