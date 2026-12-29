// Paint layers are lists of longhands. Preserve comma boundaries and fill
// omitted entries with their initial values before handing them to Stylo.
import {boxed,float,id,isFunc,keyword,listValue,pascal,positive,split,variants,vector} from './common.mjs';
import {imageUrl} from './resources.mjs';
import {imageSet,isImageSet} from './image-set.mjs';
import {interpolation} from './colors.mjs';
import {isMath} from './math.mjs';

const horizontal = new Set(['left','right']);
const vertical = new Set(['top','bottom']);
const geometry = variants('border-box padding-box content-box');
const clipping = variants('border-box padding-box content-box text');
const attachments = variants('scroll fixed');
const repetitions = variants('repeat space round no-repeat');
const modes = variants('alpha luminance match-source');
const composites = variants('add subtract intersect exclude');
const extents = variants('closest-side farthest-side closest-corner farthest-corner');
export const blendModes = variants('normal multiply screen overlay darken lighten color-dodge color-burn hard-light soft-light difference exclusion hue saturation color luminosity plus-lighter');
const gradient = node => node?.type === 'Function' && /^(?:repeating-)?(?:linear|radial|conic)-gradient$/i.test(node.name);
const length = node => ['Number','Dimension','Percentage'].includes(node?.type) || isMath(node);
const initial = () => ({type:'Percentage',value:'0'});
const center = () => keyword('center');
const join = groups => groups.flatMap((items,i) => i ? [{type:'Operator',value:','},...items] : items);

function axes(c,group) {
  const axis = key => horizontal.has(key) ? 'x' : vertical.has(key) ? 'y' : null;
  c.check(group.length >= 1 && group.length <= 4,group[0],'Expected a two-dimensional position');
  if (group.length <= 2) {
    const [x,y=center()] = group;
    return (axis(id(x)) === 'y' || axis(id(y)) === 'x') ? [[y],[x]] : [[x],[y]];
  }
  const pair = new Map();
  let centered = false;
  for (let i=0;i<group.length;i++) {
    const item = group[i], key = id(item);
    if (key === 'center') { centered=true; continue; }
    const side = axis(key);
    c.check(side && !pair.has(side),item,'Expected a horizontal and a vertical edge');
    const offset = group[i+1];
    pair.set(side,length(offset) ? [item,group[++i]] : [item]);
  }
  c.check(pair.size + Number(centered) === 2,group[0],'Invalid edge-offset position');
  return [pair.get('x') ?? [center()],pair.get('y') ?? [center()]];
}

function component(c,nodes,x) {
  const ty = x ? 'css::X::' : 'css::Y::';
  const [first,offset] = nodes;
  const side = id(first);
  if (side === 'center') return ty + 'Center';
  if ((x ? horizontal : vertical).has(side)) {
    const value = offset ? 'Some(' + c.distance(offset) + ')' : 'None';
    return ty + 'Side(css::' + (x ? 'Horizontal' : 'Vertical') + '::' + pascal(side) + ', ' + value + ')';
  }
  c.check(nodes.length === 1,first,'Unexpected position offset');
  return ty + 'Length(' + c.distance(first) + ')';
}

export function position(c,group) {
  const [x,y] = axes(c,group);
  return 'css::v::Position { horizontal: ' + component(c,x,true) + ', vertical: ' + component(c,y,false) + ' }';
}

function angle(value) {
  return 'css::v::Angle::from_degrees(' + float(value) + ')';
}

function linearDirection(c,layers) {
  const prelude = layers[0];
  if (id(prelude[0]) === 'to') {
    const side = layers.shift().slice(1).map(id);
    const x = side.find(k => horizontal.has(k)), y = side.find(k => vertical.has(k));
    c.check(side.length && side.length === Number(!!x)+Number(!!y),prelude[0],'Invalid linear gradient direction');
    const axes = [x && 'css::Horizontal::'+pascal(x), y && 'css::Vertical::'+pascal(y)].filter(Boolean);
    return 'css::Direction::' + (x && y ? 'Corner' : x ? 'Horizontal' : 'Vertical') + '(' + axes.join(', ') + ')';
  }
  const explicit = prelude.length === 1 && (['Dimension','Number'].includes(prelude[0].type) || isMath(prelude[0]));
  return 'css::Direction::Angle(' + (explicit ? c.angleCSS(layers.shift()[0]) : angle(180)) + ')';
}

function radialOrConic(c,layers,conic) {
  const first = layers[0][0];
  const prefix = id(first);
  const prelude = ['circle','ellipse','at','from'].includes(prefix) || extents.has(prefix) || length(first) ? layers.shift() : [];
  const at = prelude.findIndex(n=>id(n) === 'at');
  const params = at === -1 ? prelude : prelude.slice(0,at);
  const point = position(c,at === -1 ? [center()] : prelude.slice(at+1));
  if (conic) {
    c.check(!params.length || (params.length === 2 && prefix === 'from'),first,'Invalid conic gradient angle');
    return [params.length ? c.angleCSS(params[1]) : angle(0),point];
  }
  const radii = params.filter(length);
  const shape = params.map(id).find(name => name === 'circle' || name === 'ellipse');
  const extent = params.map(id).find(name => extents.has(name));
  const circle = shape === 'circle' || (!shape && radii.length === 1);
  c.check(params.length === radii.length + Number(!!shape) + Number(!!extent) &&
    (!radii.length || (!extent && radii.length === (circle ? 1 : 2))),first,'Invalid radial gradient size');
  const kind = circle ? 'Circle' : 'Ellipse';
  const value = !radii.length ? 'Extent(css::ShapeExtent::' + extents.get(extent ?? 'farthest-corner') + ')' :
    circle ? 'Radius(' + positive(c.length(radii[0],true)) + ')' :
    'Radii(' + radii.map(r => positive(c.distance(r,true))).join(', ') + ')';
  return ['css::EndingShape::' + kind + '(css::' + kind + '::' + value + ')',point];
}

export function image(c,node) {
  if (isImageSet(node)) return imageSet(c,node,image);
  if (node.type === 'Url') return imageUrl(c,node);
  if (id(node) === 'none') return 'css::v::Image::None';
  if (!gradient(node)) c.error(node,'Unrecognized background image');
  const groups = split(node.children);
  // The interpolation clause can precede or follow the direction or shape.
  const at = groups[0].findIndex(item=>id(item)==='in');
  let method;
  if (at>=0) {
    const count = id(groups[0][at+3])==='hue' ? 4 : 2;
    method = interpolation(c,groups[0].splice(at,count));
    if (!groups[0].length) groups.shift();
  }
  c.check(groups.length>=2,node,'A gradient needs two or more stops');
  const kind = node.name.toLowerCase().split('-').at(-2);
  const conic = kind === 'conic';
  const args = kind === 'linear' ? [linearDirection(c,groups)] : radialOrConic(c,groups,conic);
  c.check(groups.length >= 2,node,'A gradient needs two or more stops');
  const stop = conic ? 'css::AngularStop::' : 'css::Stop::';
  const point = n => !conic ? c.distance(n) : n.type === 'Percentage' ?
    'css::v::AngleOrPercentage::Percentage(css::v::Percentage::new(' + c.scalar(n,-Infinity,Infinity,.01) + '))' :
    'css::v::AngleOrPercentage::Angle(' + c.angleCSS(n) + ')';
  const items = groups.flatMap(([color, ...positions],i) => {
    if (length(color) && !positions.length) {
      c.check(i>0 && i<groups.length-1 && !length(groups[i-1][0]),color,'Expected two color stops around a hint');
      return [stop + 'InterpolationHint(' + point(color) + ')'];
    }
    const value = c.color(color);
    if (!positions.length) return [stop + 'SimpleColorStop(' + value + ')'];
    c.check(positions.length <= 2,node,'Too many gradient stop positions');
    return positions.map(pos => stop + 'ComplexColorStop { color: ' + value + ', position: ' + point(pos) + ' }');
  });
  const value = 'css::' + kind + '(' + [...args,vector(items),node.name.toLowerCase().startsWith('repeating-')].join(', ') + ')';
  return method ? 'css::interpolate_gradient('+value+', '+method+')' : value;
}

function size(c,nodes) {
  const [first,second = keyword('auto')] = nodes;
  if (id(first) === 'cover' || id(first) === 'contain') return 'css::v::BackgroundSize::' + pascal(id(first));
  const dim = n => 'css::g::length::LengthPercentageOrAuto::' +
    (id(n) === 'auto' ? 'Auto' : 'LengthPercentage(' + positive(c.distance(n,true)) + ')');
  return 'css::v::BackgroundSize::ExplicitSize { width: ' + dim(first) + ', height: ' + dim(second) + ' }';
}

function repeat(c,nodes) {
  let [x,y=x] = nodes.map(id);
  if (x === 'repeat-x') [x,y] = ['repeat','no-repeat'];
  if (x === 'repeat-y') [x,y] = ['no-repeat','repeat'];
  c.check(repetitions.has(x) && repetitions.has(y),nodes[0],'Invalid background repetition');
  return 'css::v::BackgroundRepeat(css::Repeat::' + repetitions.get(x) + ', css::Repeat::' + repetitions.get(y) + ')';
}

const layerKeywords = new Map([
  ['background-attachment',['ImageLayerAttachment',attachments]],
  ['background-origin',['BackgroundOrigin',geometry]],
  ['background-clip',['BackgroundClip',clipping]],
  ['background-blend-mode',['Blend',blendModes]],
  ['mask-origin',['BackgroundOrigin',geometry]],
  ['mask-clip',['BackgroundClip',geometry]],
  ['mask-mode',['MaskMode',modes]],
  ['mask-composite',['MaskComposite',composites]],
]);

export function backgroundValue(c,property,nodes) {
  return listValue(property,split(nodes).map(group => {
    switch (property) {
      case 'background-image': case 'mask-image':
        c.check(group.length === 1,group[0],'Expected one image per layer');
        return image(c,group[0]);
      case 'background-position-x': case 'background-position-y':
      case 'mask-position-x': case 'mask-position-y':
        return component(c,group,property.endsWith('-x'));
      case 'background-size': case 'mask-size': return size(c,group);
      case 'background-repeat': case 'mask-repeat': return repeat(c,group);
      default: {
        const [type,names] = layerKeywords.get(property);
        const value = names.get(id(group[0]));
        if (!value || group.length !== 1) c.error(group[0],'Unsupported ' + property);
        return 'css::v::' + type + '::' + value;
      }
    }
  }));
}

export function layerPosition(c,nodes,put,prefix) {
  const positions = split(nodes).map(group=>axes(c,group));
  put(prefix+'-position-x',join(positions.map(pair => pair[0])));
  put(prefix+'-position-y',join(positions.map(pair => pair[1])));
}

export function paintLayers(c,nodes,put,prefix) {
  // The shorthand caller resets omitted properties. When a single layer
  // specifies a longhand, fill each other layer's slot to retain its index.
  const groups = split(nodes);
  const mask=prefix==='mask';
  const layers = groups.map((group,index) => {
    const positions = [], repeat = [], boxes = [];
    const parts = {};
    for (let i=0;i<group.length;i++) {
      const n = group[i], name = id(n);
      if (n.type === 'Url' || gradient(n) || isImageSet(n) || name === 'none') parts.image = [n];
      else if (repetitions.has(name) || name === 'repeat-x' || name === 'repeat-y') repeat.push(n);
      else if (!mask && attachments.has(name)) parts.attachment = [n];
      else if (mask && modes.has(name)) parts.mode=[n];
      else if (mask && composites.has(name)) parts.composite=[n];
      else if ((mask ? geometry : clipping).has(name)) boxes.push(n);
      else if (horizontal.has(name) || vertical.has(name) || name === 'center' || length(n)) positions.push(n);
      else if (n.type === 'Operator' && n.value.trim() === '/') {
        c.check(positions.length && group[i+1],n,'Expected a '+prefix+' position before size');
        parts.size = [group[++i]];
        const next = group[i+1];
        if (length(next) || id(next) === 'auto') parts.size.push(group[++i]);
      } else {
        if (mask) c.error(n,'Unsupported mask layer component');
        c.check(index === groups.length-1 && !parts.color,n,'A background color belongs in the final layer');
        parts.color = [n];
      }
    }
    if (positions.length) parts.position = positions;
    if (repeat.length) parts.repeat = repeat;
    if (boxes.length) {
      if (geometry.has(id(boxes[0]))) parts.origin = [boxes[0]];
      parts.clip = [boxes.at(-1)];
    }
    return parts;
  });
  const defaults = {
    image:[keyword('none')], position:[initial(),initial()],size:[keyword('auto')],
    repeat:[keyword('repeat')],origin:[keyword(mask ? 'border-box' : 'padding-box')],clip:[keyword('border-box')],
    ...mask ? {mode:[keyword('match-source')],composite:[keyword('add')]} : {attachment:[keyword('scroll')]},
  };
  for (const [name,initial] of Object.entries(defaults)) {
    if (!layers.some(layer => layer[name])) continue;
    const values = join(layers.map(layer => layer[name] ?? initial));
    if (name === 'position') layerPosition(c,values,put,prefix);
    else put(prefix+'-'+name,values);
  }
  if (layers.at(-1).color) put('background-color',layers.at(-1).color);
}
