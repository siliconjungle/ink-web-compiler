// Canonical grid lines, repeats and named areas. Parentheses and line-name
// lists have already been tokenized by CSS Tree.
import {ident} from 'css-tree';
import {comma,float,id,isFunc,keyword,pascal,quote,split,vector} from './common.mjs';

function breadth(c, node, allowFlex = true) {
  const key = id(node);
  if (['auto','min-content','max-content'].includes(key)) return 'css::v::TrackBreadth::' + pascal(key);
  if (allowFlex && node?.type === 'Dimension' && node.unit.toLowerCase() === 'fr') {
    return 'css::v::TrackBreadth::Flex(css::g::grid::Flex(' + float(c.number(node, 0)) + '))';
  }
  return 'css::v::TrackBreadth::Breadth(' + c.distance(node,true) + ')';
}

function track(c,node) {
  if (isFunc(node,'minmax')) {
    const [min, sep, max] = node.children;
    c.check(node.children.length === 3 && comma(sep),node,'Expected two minmax() arguments');
    return 'css::v::TrackSize::Minmax(' + breadth(c,min,false) + ', ' + breadth(c,max) + ')';
  }
  if (isFunc(node,'fit-content') && node.children.length === 1) {
    return 'css::v::TrackSize::FitContent(' + breadth(c,node.children[0],false) + ')';
  }
  return 'css::v::TrackSize::Breadth(' + breadth(c,node) + ')';
}

function fixed(node) {
  if (isFunc(node,'minmax')) return fixed(node.children[0]) || fixed(node.children[2]);
  if (isFunc(node,'repeat')) return node.children.slice(2).every(n => n.type === 'Brackets' || fixed(n));
  return ['Number','Percentage'].includes(node.type) || (node.type === 'Dimension' && node.unit.toLowerCase() !== 'fr') ||
    (node.type === 'Function' && ['calc','min','max','clamp'].includes(node.name.toLowerCase()));
}

function lineNames(c,nodes) {
  const names = [[]], sizes = [];
  for (const node of nodes) {
    if (node.type === 'Brackets') {
      for (const n of node.children) {
        c.check(n.type === 'Identifier' && !['auto','span'].includes(id(n)),n,'Invalid grid line name');
        names.at(-1).push(quote(ident.decode(n.name)));
      }
    } else {
      sizes.push(node);
      names.push([]);
    }
  }
  c.check(sizes.length,nodes[0],'Expected grid track sizes');
  const lines = '&[' + names.map(group => '&[' + group.join(', ') + ']').join(', ') + ']';
  return {sizes,lines};
}

export function tracks(c,nodes,auto) {
  if (auto) return 'css::g::grid::ImplicitGridTracks(' + vector(nodes.map(n => track(c,n))) + '.into())';
  if (nodes.length === 1 && id(nodes[0]) === 'none') return 'css::v::GridTemplateComponent::None';
  const {sizes,lines} = lineNames(c,nodes);
  let index = 'usize::MAX';
  let columns = 0;
  const values = sizes.map((node,i) => {
    if (!isFunc(node,'repeat')) {
      columns++;
      return 'css::TrackListValue::TrackSize(' + track(c,node) + ')';
    }
    const [count,sep,...content] = node.children;
    c.check(count && sep && comma(sep) && content.length,node,'Expected a repeat count and grid tracks');
    const inner = lineNames(c,content);
    let times;
    if (['auto-fill','auto-fit'].includes(id(count))) {
      c.check(index === 'usize::MAX' && sizes.every(fixed),count,'Auto-repeat requires fixed-size tracks and at most one auto-repeat');
      index = String(i);
      times = pascal(id(count));
      columns += inner.sizes.length;
    } else {
      c.check(count.type === 'Number',count,'Invalid repeat count');
      const n = c.integer(c.number(count,1,10000),count);
      times = 'Number(css::v::Integer::new(' + n + '))';
      columns += n * inner.sizes.length;
    }
    return 'css::track_repeat(css::RepeatCount::' + times + ', ' + vector(inner.sizes.map(x => track(c,x))) + ', ' + inner.lines + ')';
  });
  c.check(columns <= 10000,nodes[0],'Too many explicit grid tracks');
  return 'css::tracks(' + vector(values) + ', ' + index + ', ' + lines + ')';
}

export function gridLine(c,nodes) {
  if (nodes.length === 1 && id(nodes[0]) === 'auto') return 'css::v::GridLine::auto()';
  let name = '', span = false, number = 0;
  for (const node of nodes) {
    if (id(node) === 'span' && !span) span = true;
    else if (node.type === 'Identifier' && !name && !['auto','span'].includes(id(node))) name = ident.decode(node.name);
    else if (node.type === 'Number' && !number) {
      number = c.integer(node.value,node);
      c.check(number !== 0,node,'Grid lines cannot be zero');
    } else c.error(node,'Expected a grid line');
  }
  c.check((name || number) && (!span || number >= 0),nodes[0],'Invalid grid line');
  return 'css::v::GridLine { ident: css::CustomIdent(' + quote(name) + '.into()), line_num: css::v::Integer::new(' +
    (span && !number ? 1 : number) + '), is_span: ' + span + ' }';
}

// Grid coordinates are one-based and the end line is exclusive. Counting
// occupied cells proves the bounding rectangle has no holes or overlaps.
export function areas(c,nodes) {
  if (nodes.length === 1 && id(nodes[0]) === 'none') return 'css::v::GridTemplateAreas::None';
  const rects = new Map(), rows = [];
  let width = 0;
  for (const node of nodes) {
    c.check(node.type === 'String',node,'Expected grid area strings');
    const cells = node.value.match(/\.{1,}|[^\t\n\f\r .]+/g) ?? [];
    c.check(cells.length && (!width || cells.length === width),node,'Grid rows must have equal, nonzero width');
    width = cells.length;
    c.budget(node,width);
    const row = rows.length + 1;
    const names = cells.map((name,i) => {
      if (name.startsWith('.')) return '"."';
      c.check(/^[-_a-z0-9\u0080-\u{10ffff}]+$/iu.test(name),node,'Invalid grid area name');
      const col = i + 1;
      const box = rects.get(name) ?? {top:row,left:col,right:col,count:0};
      box.bottom = row + 1;
      box.left = Math.min(box.left,col);
      box.right = Math.max(box.right,col + 1);
      box.count++;
      rects.set(name,box);
      return quote(name);
    });
    rows.push('&[' + names.join(', ') + ']');
  }
  const boxes = [...rects].map(([name,b]) => {
    c.check(b.count === (b.right-b.left)*(b.bottom-b.top),nodes[b.top-1],'Grid area ' + name + ' is not rectangular');
    return '(' + [quote(name),b.top,b.bottom,b.left,b.right].join(', ') + ')';
  });
  return 'css::grid_areas(&[' + rows.join(', ') + '], &[' + boxes.join(', ') + '])';
}

export function gridLines(c,property,nodes,put) {
  const parts = split(nodes,'/');
  const fallback = group => group?.length === 1 && group[0].type === 'Identifier' ? group : [keyword('auto')];
  c.check(parts.every(group=>group.length),nodes[0],'Empty grid placement');
  if (property === 'grid-area') {
    const [row,column=fallback(row),rowEnd=fallback(row),columnEnd=fallback(column)] = parts;
    put('grid-row-start',row); put('grid-column-start',column);
    put('grid-row-end',rowEnd); put('grid-column-end',columnEnd);
  } else {
    put(property+'-start',parts[0]); put(property+'-end',parts[1] ?? fallback(parts[0]));
  }
}

export function gridTemplate(c,property,nodes,put) {
  // The caller has already reset all the shorthand's omitted longhands.
  if (nodes.length === 1 && id(nodes[0]) === 'none') return;
  const [rows,columns] = split(nodes,'/');
  const auto = group => group?.some(n => id(n) === 'auto-flow');
  if (property === 'grid' && (auto(rows) || auto(columns))) {
    const horizontal = auto(columns);
    const sizes = horizontal ? columns : rows;
    const flow = [keyword(horizontal ? 'column' : 'row')];
    if (sizes.some(n => id(n) === 'dense')) flow.push(keyword('dense'));
    put('grid-auto-flow',flow);
    const tracks = sizes.filter(n => !['auto-flow','dense'].includes(id(n)));
    if (tracks.length) put(horizontal ? 'grid-auto-columns' : 'grid-auto-rows',tracks);
    put(horizontal ? 'grid-template-rows' : 'grid-template-columns',horizontal ? rows : columns);
    return;
  }
  if (columns) put('grid-template-columns',columns);
  if (!rows.some(n => n.type === 'String')) {
    c.check(columns,nodes[0],'Expected rows and columns in the grid template');
    put('grid-template-rows',rows);
    return;
  }
  const names = [], tracks = [];
  for (let i=0;i<rows.length;i++) {
    const item = rows[i];
    if (item.type === 'Brackets') {tracks.push(item); continue;}
    c.check(item.type === 'String',item,'Expected a named grid row');
    names.push(item);
    const next = rows[i+1];
    tracks.push(!next || ['String','Brackets'].includes(next.type) ? keyword('auto') : rows[++i]);
  }
  put('grid-template-areas',names);
  put('grid-template-rows',tracks);
}
