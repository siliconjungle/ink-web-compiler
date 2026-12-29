// CSS basic shapes. Leave percentages unresolved until the final reference
// box, including percentage corner radii and coordinates in nested calc().
import {lexer} from 'css-tree';
import {boxed,id,isFunc,numeric,pascal,positive,split,vector} from './common.mjs';
import {position} from './background.mjs';
import {path} from './path.mjs';

const boxes = new Set(['margin-box','border-box','padding-box','content-box']);
const svgBoxes = new Set(['fill-box','stroke-box','view-box']);
const radii = new Set(['closest-side','farthest-side','closest-corner','farthest-corner']);
const shape = 'css::v::basic_shape::';
const generic = 'css::g::basic_shape::';

// css-tree currently shares its radial-gradient circle grammar with
// circle(), excluding a percentage radius and mixed ellipse keywords.
// Recheck the entire declaration with only those components normalized.
// Keep the actual tokens for lowering.
export function radialShapeGrammar(tokens) {
  const node=tokens.find(n=>isFunc(n,'circle') || isFunc(n,'ellipse'));
  if (!node) return false;
  const children=node.children.slice();
  if (isFunc(node,'circle') && children[0]?.type==='Percentage') {
    children[0]={...children[0],type:'Dimension',unit:'px'};
  } else if (isFunc(node,'ellipse') && children.length>=2 && !children.slice(0,2).some(n=>id(n)==='at')) {
    for (const i of [0,1]) {
      if (radii.has(id(children[i]))) children[i]={type:'Dimension',unit:'px',value:'0'};
    }
  } else return false;
  return !lexer.matchProperty('clip-path',{type:'Value',children:tokens.map(n=>n===node ? {...n,children} : n)}).error;
}

function radial(c,node,ellipse) {
  const tokens = node.children;
  const at = tokens.findIndex(n=>id(n)==='at');
  const sizes = at<0 ? tokens : tokens.slice(0,at);
  const center = 'css::v::position::PositionOrAuto::'+(at<0 ? 'Auto' : 'Position('+position(c,tokens.slice(at+1))+')');
  const radius = n => shape+'ShapeRadius::'+(!n ? 'ClosestSide' : radii.has(id(n)) ? pascal(id(n)) :
    'Length('+positive(c.distance(n,true))+')');
  const [x,y] = sizes;
  c.check(!sizes.length || sizes.length===(ellipse ? 2 : 1),node,'Invalid shape radius');
  if (ellipse) return 'Ellipse('+shape+'Ellipse { position: '+center+', semiaxis_x: '+radius(x)+', semiaxis_y: '+radius(y)+' })';
  return 'Circle('+shape+'Circle { position: '+center+', radius: '+radius(x)+' })';
}

function four(c,tokens) {
  c.check(tokens.length>=1 && tokens.length<=4,tokens[0],'Expected one to four components');
  return [0,1,2,3].map(i=>tokens[i] ?? tokens[i%2] ?? tokens[0]);
}

function corners(c,tokens) {
  const [horizontal,vertical=horizontal] = split(tokens,'/');
  const x=four(c,horizontal),y=four(c,vertical);
  const values=x.map((n,i)=>'css::v::BorderCornerRadius::new('+positive(c.distance(n,true))+', '+positive(c.distance(y[i],true))+')');
  return 'css::v::border::BorderRadius::new('+values.join(', ')+')';
}

function rectangle(c,node,kind) {
  const tokens=node.children;
  const index=tokens.findIndex(n=>id(n)==='round');
  const edges=index<0 ? tokens : tokens.slice(0,index);
  const radius=corners(c,index<0 ? [numeric(0)] : tokens.slice(index+1));
  const prefix='Rect('+shape+'BasicShapeRect::';
  if (kind==='inset') {
    const parts=four(c,edges).map(n=>c.distance(n));
    return prefix+'Inset('+shape+'InsetRect { rect: css::g::rect::Rect('+parts.join(', ')+'), round: '+radius+' }))';
  }
  c.check(edges.length===4,node,'Expected four rectangle components');
  if (kind==='xywh') {
    const [x,y,w,h]=edges;
    return prefix+'Xywh('+shape+'Xywh { x: '+c.distance(x)+', y: '+c.distance(y)+', width: '+
      positive(c.distance(w,true))+', height: '+positive(c.distance(h,true))+', round: '+radius+' }))';
  }
  const parts=edges.map(n=>'css::v::LengthPercentageOrAuto::'+(id(n)==='auto' ? 'Auto' : 'LengthPercentage('+c.distance(n)+')'));
  return prefix+'Rect('+shape+'ShapeRectFunction { rect: css::g::rect::Rect('+parts.join(', ')+'), round: '+radius+' }))';
}

function polygon(c,node) {
  const groups=split(node.children);
  const first=id(groups[0][0]);
  const fill=first==='evenodd' || first==='nonzero' ? id(groups.shift()[0]) : 'nonzero';
  c.check(groups.length,node,'Expected polygon coordinates');
  const coords=groups.map(group=>{
    c.check(group.length===2,group[0],'Expected an x and y coordinate');
    return generic+'PolygonCoord('+group.map(n=>c.distance(n)).join(', ')+')';
  });
  return 'Polygon('+shape+'Polygon { fill: '+generic+'FillRule::'+pascal(fill)+', coordinates: '+vector(coords)+'.into() })';
}

function geometry(c,node) {
  if (!node) return generic+'ShapeGeometryBox::ElementDependent';
  const box=id(node);
  const prefix=generic+'ShapeGeometryBox::';
  if (svgBoxes.has(box)) return prefix+pascal(box);
  if (boxes.has(box)) return prefix+'ShapeBox('+generic+'ShapeBox::'+pascal(box)+')';
  c.error(node,'Unsupported clip reference box');
}

export function clipPath(c,tokens) {
  const prefix=shape+'ClipPath::';
  if (id(tokens[0])==='none') return prefix+'None';
  const box=geometry(c,tokens.find(n=>n.type==='Identifier'));
  const node=tokens.find(n=>n.type!=='Identifier');
  if (!node) return prefix+'Box('+box+')';
  if (node.type!=='Function') c.error(node,'External clip paths require an SVG clip definition');
  const kind=node.name.toLowerCase();
  let value;
  if (kind==='circle' || kind==='ellipse') value=radial(c,node,kind==='ellipse');
  else if (kind==='polygon') value=polygon(c,node);
  else if (kind==='path') value=path(c,node,true);
  else if (['rect','inset','xywh'].includes(kind)) value=rectangle(c,node,kind);
  else c.error(node,'Unsupported clipping shape '+kind);
  return prefix+'Shape('+boxed(shape+'BasicShape::'+value)+', '+box+')';
}
