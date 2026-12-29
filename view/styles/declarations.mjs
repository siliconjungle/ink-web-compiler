import {paintLayers,layerPosition,backgroundValue,position,image} from './background.mjs';
import {clipPath} from './shapes.mjs';
import {ident} from 'css-tree';
import {path} from './path.mjs';
import {fontWidth} from './resources.mjs';
import {gridLine,gridLines,gridTemplate,areas,tracks} from './grid.mjs';
import {font, fontVariant, inlineText, lineClamp, listStyle, listType, settings, typeShorthand, typeValue} from './typography.mjs';
import {math} from './math.mjs';
import {Values} from './values.mjs';
import {
  pascal, vector, boxed, positive, quote, float, comma, id, words, isFunc, keyword,
  numeric, split, listValue,
} from './common.mjs';
import {
  wide, cursorKinds, physical, corners, cornerProperties, edgeProperties,
  borderColors, borderWidths, borderStyles, borderShorthands, enumProperties,
  alignProperties, alignments, flagProperties, aliases, boxShorthands,
  motionProperties, longhands, shorthands, fontSizes,
} from './properties.mjs';
import {individual, transform, transformOrigin, motionValue, motion} from './motion.mjs';

export class Declarations extends Values {
  value(property, nodes, original = property) {
    const [first, second = first] = nodes;
    const name = id(first);
    const one = nodes.length === 1;
    const atom = enumProperties.get(property);
    const flags = flagProperties.get(property);
    const type = pascal(property);
    if (property === 'display' && one) {
      const known = new Map([['flow','Block'],['-webkit-box','WebkitBox'],['-webkit-inline-box','WebkitInlineBox'],
        ['-webkit-flex','Flex'],['-webkit-inline-flex','InlineFlex']]);
      if (known.has(name)) return 'css::v::Display::' + known.get(name);
    } else if (property === 'display') {
      const values = nodes.map(id);
      const inner = values.find(k => !['inline','block'].includes(k)) ?? 'flow';
      const inline = values.includes('inline');
      const display = inner === 'flow' ? (inline ? 'inline' : 'block') : inline && inner === 'flow-root' ?
        'inline-block' : (inline ? 'inline-' : '') + inner;
      if (atom.names.has(display)) return 'css::v::Display::' + atom.names.get(display);
    }
    if (atom && one && atom.names.has(name)) return 'css::v::' + atom.type + '::' + atom.names.get(name);
    if (flags && nodes.length && nodes.every(n => flags.has(id(n)))) {
      if (property === 'grid-auto-flow' && one && name === 'dense') return 'css::v::GridAutoFlow::ROW | css::v::GridAutoFlow::DENSE';
      return nodes.map(n => 'css::v::' + type + '::' + id(n).toUpperCase().replaceAll('-', '_')).join(' | ');
    }
    if (one && /^(?:min-|max-)?(?:width|height|block-size|inline-size)$/.test(property)) return this.size(first, property.startsWith('max-'));
    if (one && edgeProperties.has(property)) {
      if (property.startsWith('padding-')) return positive(this.distance(first, true));
      const ty = property.startsWith('margin-') ? 'Margin' : 'Inset';
      return 'css::v::' + ty + '::' + (name === 'auto' ? 'Auto' : 'LengthPercentage(' + this.distance(first) + ')');
    }
    if (one && ['row-gap','column-gap'].includes(property)) {
      return name === 'normal' ? 'css::Gap::Normal' : 'css::Gap::LengthPercentage(' + positive(this.distance(first, true)) + ')';
    }
    if (one && (borderColors.has(property) || property === 'background-color')) return this.color(first);
    if (one && borderWidths.has(property)) {
      const kw = new Map([['medium',3],['thin',1],['thick',5]]);
      const px = kw.has(name) ? float(kw.get(name)) : this.pixelValue(first);
      return 'css::v::BorderSideWidth::from_px(' + px + ')';
    }
    if (cornerProperties.has(property) && nodes.length <= 2) {
      return boxed('css::v::BorderCornerRadius::new(' + positive(this.distance(first, true)) + ', ' +
        positive(this.distance(second, true)) + ')');
    }
    if (alignProperties.has(property)) {
      const args = nodes.slice();
      const safety = ['safe','unsafe'].includes(name) ? id(args.shift()) : '';
      const value = words(args).replace('first baseline','baseline').replace('last baseline','last-baseline');
      if (!alignments.has(value)) this.error(first, 'Unsupported alignment ' + value);
      const bits = 'css::Align::' + value.toUpperCase().replaceAll('-', '_') + (safety ? ' | css::Align::' + safety.toUpperCase() : '');
      const result = property.endsWith('-content') ? 'css::v::ContentDistribution::new(' + bits + ')' :
        property.endsWith('-items') ? 'css::v::ItemPlacement(' + bits + ')' : 'css::v::SelfAlignment(' + bits + ')';
      return property === 'justify-items' ? 'css::v::JustifyItems(' + result + ')' : result;
    }
    switch (property) {

      case 'content':
        if (name === 'normal' || name === 'none') return 'css::v::Content::' + pascal(name);
        if (nodes.every(n => n.type === 'String')) return 'css::strings(&[' + nodes.map(n => quote(n.value)).join(', ') + '])';
        break;
      case 'list-style-type': return listType(this,first);
      case 'list-style-image': return image(this,first);
      case 'line-clamp': return boxed(lineClamp(this,nodes,original === '-webkit-line-clamp'));
      case 'border-spacing': return 'css::v::BorderSpacing::new(' + positive(this.length(first,true)) + ', ' + positive(this.length(second,true)) + ')';
      case 'font-feature-settings': case 'font-variation-settings': return settings(this,nodes,property === 'font-variation-settings');
      case 'text-indent': {
        const indent = nodes.find(n=>!id(n));
        const modes = nodes.map(id);
        this.check(indent,first,'Expected an indent length');
        return 'css::v::TextIndent { length: ' + this.distance(indent) + ', hanging: ' + modes.includes('hanging') +
          ', each_line: ' + modes.includes('each-line') + ' }';
      }
      case 'text-decoration-thickness':
        return 'css::v::TextDecorationLength::' + (['auto','from-font'].includes(name) ? pascal(name) :
          'LengthPercentage(' + this.distance(first) + ')');
      case 'text-underline-offset':
        return 'css::v::LengthPercentageOrAuto::' + (name === 'auto' ? 'Auto' : 'LengthPercentage(' + this.distance(first) + ')');
      case 'baseline-shift':
        if (['sub','super','top','center','bottom'].includes(name)) {
          return 'css::v::BaselineShift::Keyword(css::g::box_::BaselineShiftKeyword::' + pascal(name) + ')';
        }
        return 'css::v::BaselineShift::Length(' + this.distance(first) + ')';
      case 'text-overflow': return this.textOverflow(nodes);
      case 'aspect-ratio': return this.aspect(nodes);
      case 'clip-path': return clipPath(this,nodes);
      case '-webkit-text-fill-color': return this.color(first);
      case 'scrollbar-color':
        return boxed('css::v::ScrollbarColor::'+(name==='auto' ? 'Auto' :
          'Colors { thumb: '+this.color(first)+', track: '+this.color(second)+' }'));
      case 'container-name':
        if (name==='none' && one) return 'css::v::ContainerName::none()';
        return 'css::v::ContainerName('+vector(nodes.map(n=>{
          this.check(n.type==='Identifier' && !['none','and','or','not','default'].includes(id(n)) &&
            !wide.has(id(n)),n,'Invalid container name');
          return 'css::CustomIdent('+quote(ident.decode(n.name))+'.into())';
        }))+'.into())';
      case 'zoom': {
        if (name==='normal') return 'css::v::Zoom::Normal';
        const factor=this.isMath(first) ? '('+this.fraction(first)+').max(0.)' :
          this.scalar(first,0,Infinity,first.type==='Percentage' ? .01 : 1);
        return 'css::v::Zoom::new_number('+factor+')';
      }
      case 'd': return name==='none' ? 'css::v::DProperty::None' : path(this,first);
      case 'caret-color': return 'css::g::color::GenericCaretColor(css::v::color::ColorOrAuto::'+
        (name==='auto' ? 'Auto' : 'Color('+this.color(first)+')')+')';
      case 'filter': case 'backdrop-filter': return listValue(property,this.filters(nodes));
      case 'outline-style':
        if (name === 'auto') return 'css::v::OutlineStyle::Auto';
        if (borderStyles.has(name)) return 'css::v::OutlineStyle::BorderStyle(css::v::BorderStyle::' + borderStyles.get(name) + ')';
        break;
      case 'outline-offset': return 'css::outline_offset(' + this.pixelValue(first,false) + ')';
      case 'stroke': case 'fill': {
        const paint = name === 'none' ? 'None' : 'Color(' + this.color(first) + ')';
        return boxed('css::v::SVGPaint { kind: css::g::svg::SVGPaintKind::' + paint + ', fallback: css::g::svg::SVGPaintFallback::Unset }');
      }
      case 'stroke-opacity': case 'fill-opacity':
        return 'css::v::SVGOpacity::Opacity(' + this.value('opacity',nodes) + ')';
      case 'stroke-width': return 'css::v::SVGWidth::LengthPercentage(' + positive(this.svgLength(first,true)) + ')';
      case 'stroke-dashoffset': return 'css::v::SVGLength::LengthPercentage(' + this.svgLength(first,false) + ')';
      case 'stroke-dasharray': {
        const lengths = name === 'none' ? [] : nodes.filter(n=>!comma(n)).map(n=>positive(this.svgLength(n,true)));
        return 'css::v::SVGStrokeDashArray::Values(' + vector(lengths) + '.into())';
      }

      case 'color': return 'css::v::ColorPropertyValue(' + this.color(first) + ')';
      case 'object-position': case 'perspective-origin': return boxed(position(this,nodes));
      case 'perspective': return 'css::v::Perspective::' + (name === 'none' ? 'None' :
        'Length(' + positive(this.length(first,true)) + ')');
      case 'rotate': case 'scale': case 'translate': return individual(this,property,nodes);
      case 'background-image': case 'background-repeat': case 'background-position-x': case 'background-position-y':
      case 'background-size': case 'background-attachment': case 'background-origin': case 'background-clip': case 'background-blend-mode':
      case 'mask-image': case 'mask-position-x': case 'mask-position-y': case 'mask-size': case 'mask-repeat':
      case 'mask-origin': case 'mask-clip': case 'mask-mode': case 'mask-composite':
        return backgroundValue(this,property,nodes);
      case 'box-shadow': case 'text-shadow': return listValue(property, this.shadows(nodes, property === 'box-shadow'));
      case 'opacity': return 'css::opacity(' + this.fraction(first) + ')';
      case 'flex-grow': case 'flex-shrink': return positive(this.numberValue(first,true));
      case 'flex-basis': return boxed('css::v::FlexBasis::' + (name === 'content' ? 'Content' : 'Size(' + this.size(first) + ')'));
      case 'order': return 'css::v::Integer::new(' + this.integerValue(first) + ')';
      case 'z-index':
        return name === 'auto' ? 'css::v::ZIndex::Auto' : 'css::v::ZIndex::Integer(css::v::Integer::new(' + this.integerValue(first) + '))';
      case 'font-width': return fontWidth(this,first);
      case 'font-family': return this.fontFamily(nodes);
      case 'font-size':
        if (fontSizes.has(name)) return 'css::keyword_size(css::v::font::FontSizeKeyword::' + fontSizes.get(name) + ')';
        if (name === 'larger' || name === 'smaller') return 'css::v::FontSize::' + pascal(name);
        return 'css::v::FontSize::Length(' + this.distance(first, true) + ')';
      case 'font-style':
        if (name === 'normal') return 'css::v::FontStyle::normal()';
        if (name === 'italic') return 'css::v::FontStyle::Specified(css::g::font::FontStyle::Italic)';
        if (name === 'oblique') return 'css::v::FontStyle::Specified(css::g::font::FontStyle::Oblique(' +
          (one ? 'css::v::Angle::from_degrees(14f32)' : this.angleCSS(second)) + '))';
        break;
      case 'font-weight': {
        if (name === 'bolder' || name === 'lighter') return 'css::v::FontWeight::' + pascal(name);
        const weight = name === 'normal' || name === 'bold' ? pascal(name) : this.isMath(first) ?
          'Weight('+this.numberValue(first)+')' : 'Weight(css::v::Number::new(' + this.scalar(first,1,1000) + '))';
        return 'css::v::FontWeight::Absolute(css::Weight::' + weight + ')';
      }
      case 'line-height':
        if (name === 'normal') return 'css::v::LineHeight::Normal';
        if (first.type === 'Number' || this.isMath(first) && !math(this,[first]).length) return 'css::v::LineHeight::Number(' +
          positive(this.numberValue(first,true)) + ')';
        return 'css::v::LineHeight::Length(' + positive(this.distance(first,true)) + ')';
      case 'letter-spacing': case 'word-spacing':
        return 'css::v::' + type + '(' + (name === 'normal' ? 'css::Spacing::Normal' : 'css::Spacing::Value(' + this.distance(first) + ')') + ')';
      case 'text-align':
        if (name === 'match-parent') return 'css::v::TextAlign::MatchParent';
        if (['start','left','right','center','justify','end'].includes(name)) return 'css::v::TextAlign::Keyword(css::v::TextAlignKeyword::' + pascal(name) + ')';
        break;
      case 'cursor':
        if (cursorKinds.has(name) && one) return 'css::v::Cursor { images: Default::default(), keyword: css::CursorKind::' + cursorKinds.get(name) + ' }';
        break;
      case 'grid-template-areas': return areas(this,nodes);
      case 'grid-template-columns': case 'grid-template-rows': return tracks(this,nodes, false);
      case 'grid-auto-columns': case 'grid-auto-rows': return tracks(this,nodes, true);
      case 'grid-column-start': case 'grid-column-end': case 'grid-row-start': case 'grid-row-end':
        return gridLine(this,nodes);
      case 'transform-origin': return transformOrigin(this, nodes);
      case 'transform': return transform(this, nodes);
    }
    if (motionProperties.has(property) || property === 'transition-behavior' || property === 'animation-composition') {
      return motionValue(this,property,nodes);
    }
    return typeValue(this,property,nodes);
  }

  expand(property, nodes, important) {
    const original = property;
    property = aliases.get(property) ?? property;
    const first = nodes[0], name = id(first);
    const only = nodes.length === 1;
    // This Servo build exposes the container longhands but no ShorthandId.
    if (property==='container') {
      const [names,types]=split(nodes,'/');
      const mode=types ?? (only && wide.has(name) ? nodes : [keyword('normal')]);
      return this.expand('container-name',names,important)+'\n'+this.expand('container-type',mode,important);
    }
    const variant = pascal(property);
    const isShort = shorthands.has(property);
    if (!isShort && !longhands.has(property)) this.error(this.current, 'Unsupported CSS property ' + property);
    this.check(nodes.length, this.current, 'Empty CSS property value');
    const out = [];
    const put = (key, values) => {
      const value = Array.isArray(values) ? values : [values];
      const decl = this.value(key,value,original);
      out.push('out.push((css::P::' + pascal(key) + '(' + decl + '), ' + important + '));');
    };
    const reset = (word = 'Initial') => out.push('out.extend(css::reset(css::Short::' + variant + ', css::Wide::' + word + ', ' + important + '));');
    if (only && wide.has(name)) {
      if (isShort) reset(wide.get(name));
      else out.push('out.push((css::P::css_wide_keyword(css::Id::' + variant + ', css::Wide::' + wide.get(name) + '), ' + important + '));');
    } else if (!isShort) put(property, nodes);
    else if (boxShorthands.has(property)) {
      const sides = boxShorthands.get(property);
      this.check(nodes.length <= sides.length, first, 'Too many values for ' + property);
      for (const [index, target] of sides.entries()) put(target, nodes[index] ?? nodes[index % 2] ?? first);
    } else if (property === 'border-radius') {
      const [horizontal, vertical = horizontal] = split(nodes, '/');
      const radius = (axis,i) => axis[i] ?? axis[i%2] ?? axis[0];
      corners.forEach((side, i) => put('border-' + side + '-radius', [radius(horizontal,i),radius(vertical,i)]));
    } else if (property === 'outline') {
      reset();
      for (const part of nodes) {
        const kind = borderStyles.has(id(part)) || id(part) === 'auto' ? 'style' : this.isMath(part) || ['Number','Dimension'].includes(part.type) ||
          ['thin','medium','thick'].includes(id(part)) ? 'width' : 'color';
        put('outline-' + kind,part);
      }
    } else if (property === 'border' || borderShorthands.has(property)) {
      reset();
      const axis = property.slice(7);
      const sides = property === 'border' ? physical : ['block','inline'].includes(axis) ?
        [axis+'-start',axis+'-end'] : [axis];
      for (const part of nodes) {
        const kind = borderStyles.has(id(part)) ? 'style' : this.isMath(part) || ['Number','Dimension'].includes(part.type) ||
          ['thin','medium','thick'].includes(id(part)) ? 'width' : 'color';
        for (const side of sides) put('border-' + side + '-' + kind, part);
      }
    } else if (property === 'background' || property==='mask') {
      reset();
      paintLayers(this,nodes,put,property);
    } else if (property === 'background-position' || property==='mask-position') {
      layerPosition(this,nodes,put,property.slice(0,-9));
    } else if (property === 'font') {
      reset();
      font(this,nodes,put);
    } else if (property === 'font-variant') {
      reset();
      fontVariant(this,nodes,put);
    } else if (['font-synthesis','columns','text-emphasis'].includes(property)) {
      reset();
      typeShorthand(this,property,nodes,put);
    } else if (property === 'list-style') {
      reset();
      listStyle(this,nodes,put);
    } else if (['white-space','text-decoration','text-wrap','vertical-align'].includes(property)) {
      reset();
      inlineText(this,property,nodes,put);
    } else if (property === 'flex') {
      const parts = nodes.slice();
      let grow = numeric(1), shrink = numeric(1), basis = {type:'Percentage',value:'0'};
      if (only && ['auto','none'].includes(name)) {
        if (name === 'none') grow = shrink = numeric(0);
        basis = keyword('auto');
      } else {
        const factor = n => n?.type === 'Number' || this.isMath(n) && !math(this,[n]).length;
        const basisFirst = !factor(first);
        if (basisFirst) basis = parts.shift();
        if (factor(parts[0])) grow = parts.shift();
        if (factor(parts[0])) shrink = parts.shift();
        if (!basisFirst && parts.length) basis = parts.shift();
        this.check(!parts.length,first,'Invalid flex shorthand');
      }
      put('flex-grow',grow); put('flex-shrink',shrink); put('flex-basis',basis);
    } else if (property === 'flex-flow') {
      reset();
      for (const part of nodes) put(flagProperties.get('flex-wrap').has(id(part)) ? 'flex-wrap' : 'flex-direction',part);
    } else if (['grid-row','grid-column','grid-area'].includes(property)) {
      gridLines(this,property,nodes,put);
    } else if (property === 'grid-template' || property === 'grid') {
      reset();
      gridTemplate(this,property,nodes,put);
    } else if (property.startsWith('place-')) {
      const axis = property.slice(6);
      const count = ['safe','unsafe','first','last'].includes(name) ? 2 : 1;
      const align = nodes.slice(0,count);
      const justify = nodes.slice(count);
      put('align-' + axis,align);
      if (!justify.length && axis === 'content' && id(align.at(-1)) === 'baseline') justify.push(keyword('start'));
      put('justify-' + axis,justify.length ? justify : align);
    } else if (property === 'transition' || property === 'animation') {
      reset();
      motion(this, property,nodes,put);
    } else this.error(first, 'Unsupported shorthand ' + property);
    return out.join('\n');
  }
}
