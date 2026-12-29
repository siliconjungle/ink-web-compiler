// CSS Images 4. Filter and order candidates before the view graph reads
// their resources. Inputs are already substituted at this declaration.
import {float,isFunc,keyword,quote,split,vector} from './common.mjs';

export const isImageSet = n=>isFunc(n,'image-set') || isFunc(n,'-webkit-image-set');

// Match the raster codecs enabled in the native image crate plus usvg.
const formats=new Set(['image/png','image/jpeg','image/webp','image/gif','image/svg+xml']);
const densities=new Map([['x',1],['dppx',1],['dpi',1/96],['dpcm',2.54/96]]);
const comma={type:'Operator',value:','};

// css-tree's grammar requires a descriptor. Images 4 defaults an omitted
// resolution to 1x. Supply it only for grammar checking, leaving locations
// and the values used for code generation unchanged.
export function imageGrammar(tokens) {
  return tokens.some(isImageSet) ? tokens.map(n=>{
    if (!isImageSet(n)) return n;
    const children=[];
    for (const group of split(n.children)) {
      if (children.length) children.push(comma);
      children.push(...group);
      if (group.length===1) children.push({type:'Dimension',value:'1',unit:'x'});
    }
    return {...n,name:'image-set',children};
  }) : tokens;
}

function candidates(node,c) {
  const chosen=new Map();
  const groups=split(node.children);
  for (const [source,...options] of groups) {
    const type=options.find(n=>isFunc(n,'type'));
    const resolution=options.find(n=>n.type==='Dimension');
    const arg=type?.children[0];
    const unit=densities.get(resolution?.unit.toLowerCase());
    if (!source || isImageSet(source) || options.length !== Number(!!type)+Number(!!resolution) ||
        (type && (arg?.type!=='String' || type.children.length!==1)) ||
        (resolution && !unit)) {
      c.error(source ?? node,'Expected an image and optional resolution and type()');
    }
    const density=resolution ? Math.fround(c.number(resolution,0)*unit) : 1;
    const mime=type && arg.value.trim().toLowerCase();
    if (!(density>0) || !Number.isFinite(density) || (type && !formats.has(mime)) || chosen.has(density)) continue;
    chosen.set(density,{source,density,mime});
  }
  return [...chosen.values()].sort((a,b)=>a.density-b.density);
}

export function imageSet(c,node,image) {
  const items=candidates(node,c).map(({source,density,mime})=>{
    const value=image(c,source.type==='String' ? {...source,type:'Url'} : source);
    return '('+value+', '+float(density)+', '+(mime ? 'Some('+quote(mime)+')' : 'None')+')';
  });
  // An empty image-set represents an invalid image: transparent with no
  // natural dimensions. A transparent gradient has that behavior in masks
  // too, where "none" could otherwise disable masking altogether.
  if (!items.length) return image(c,{type:'Function',name:'linear-gradient',
    children:[keyword('transparent'),comma,keyword('transparent')]});
  return 'css::image_set('+vector(items)+')';
}
