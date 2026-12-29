// The CSS path() string is SVG path data, not a stylesheet or an asset URL.
// Tokenize it once here, and emit only typed geometry to the host.
import {float,id,isFunc,split,vector} from './common.mjs';

const commands = new Map([
  ['M',['Move',2]], ['L',['Line',2]], ['H',['HLine',1]], ['V',['VLine',1]],
  ['Q',['QuadCurve',4]], ['T',['SmoothQuad',2]], ['C',['CubicCurve',6]],
  ['S',['SmoothCubic',4]], ['A',['Arc',7]], ['Z',['Close',0]],
]);

function command(letter,args) {
  const upper = letter.toUpperCase();
  const relative = letter!==upper;
  const mode = relative ? 'ByCoordinate' : 'ToPosition';
  const coord = i=>'svg::CoordPair::new('+float(args[i])+', '+float(args[i+1])+')';
  const control = i=>'g::ControlPoint::Relative(g::RelativeControlPoint { coord: '+coord(i)+
    ', reference: g::ControlReference::'+(relative ? 'Start' : 'Origin')+' })';
  const variant = 'svg::PathCommand::'+commands.get(upper)[0];
  if (upper==='Z') return variant;
  if (upper==='H' || upper==='V') {
    const axis=upper==='H' ? 'x' : 'y';
    return variant+' { '+axis+': g::AxisEndPoint::'+mode+'('+float(args[0])+') }';
  }
  const end=coord(args.length-2);
  const fields=['point: g::CommandEndPoint::'+mode+'('+end+(relative ? '' : '.into()')+')'];
  if (upper==='C' || upper==='Q') fields.push('control1: '+control(0));
  if (upper==='C' || upper==='S') fields.push('control2: '+control(upper==='C' ? 2 : 0));
  if (upper==='A') {
    fields.push('radii: g::ArcRadii { rx: '+float(args[0])+', ry: css::g::Optional::Some('+float(args[1])+') }',
      'rotate: '+float(args[2]),'arc_size: g::ArcSize::'+(args[3] ? 'Large' : 'Small'),
      'arc_sweep: g::ArcSweep::'+(args[4] ? 'Cw' : 'Ccw'));
  }
  return variant+' { '+fields.join(', ')+' }';
}

function data(c,node) {
  c.check(node?.type==='String',node,'Expected SVG path data');
  const text=node.value;
  const number=/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  const output=[];
  let offset=0, previous=null;
  function space() { while (offset<text.length && /[ \t\r\n]/.test(text[offset])) offset++; }
  function check(ok,detail) { c.check(ok,node,'Invalid SVG path at offset '+offset+': '+detail); }
  space();
  while (offset<text.length) {
    let letter=text[offset];
    const explicit=commands.has(letter.toUpperCase());
    if (explicit) offset++;
    else letter=previous;
    check(letter && (output.length || letter.toUpperCase()==='M'),'expected a move or drawing command');
    const upper=letter.toUpperCase();
    const args=[];
    for (let i=0;i<commands.get(upper)[1];i++) {
      space();
      if ((i>0 || !explicit) && text[offset]===',') { offset++; space(); }
      if (upper==='A' && (i===3 || i===4)) {
        // The two flags may abut, including the first coordinate after them.
        check(text[offset]==='0' || text[offset]==='1','expected an arc flag');
        args.push(Number(text[offset++]));
      } else {
        number.lastIndex=offset;
        const token=number.exec(text);
        check(token && Number.isFinite(Math.fround(Number(token[0]))),'expected a finite number');
        const value=Number(token[0]);
        args.push(upper==='A' && i<2 ? Math.abs(value) : value);
        offset=number.lastIndex;
      }
    }
    const value=command(letter,args);
    c.budget(node,Math.ceil(value.length/16));
    output.push(value);
    // Extra pairs after a move are implicit lines. Close has no operands,
    // so a new command is mandatory after it.
    previous = upper==='Z' ? null : letter==='m' ? 'l' : letter==='M' ? 'L' : letter;
    space();
  }
  check(output.length,'empty path');
  return '{ use css::v::svg_path as svg; use css::g::basic_shape as g; css::svg_path('+vector(output)+') }';
}

export function path(c,node,clip=false) {
  c.check(isFunc(node,'path'),node,'Expected path()');
  const groups=split(node.children);
  const first=id(groups[0][0]);
  let fill='Nonzero';
  if (clip && groups.length===2 && ['nonzero','evenodd'].includes(first) && groups[0].length===1) {
    groups.shift();
    if (first==='evenodd') fill='Evenodd';
  }
  c.check(groups.length===1 && groups[0].length===1,node,'Expected a single path string');
  const geometry=data(c,groups[0][0]);
  if (!clip) return 'css::v::DProperty::Path('+geometry+')';
  return 'PathOrShape(css::v::basic_shape::PathOrShapeFunction::Path(css::g::basic_shape::Path { fill: '+
    'css::g::basic_shape::FillRule::'+fill+', path: '+geometry+' }))';
}
