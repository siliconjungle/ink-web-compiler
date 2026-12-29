import {functionalColor} from './colors.mjs';
import {math, isMath} from './math.mjs';
import {ident, lexer} from 'css-tree';
import {
  variants, pascal, vector, boxed, positive, quote, float, comma, id, isFunc,
  keyword, numeric, split, clamp, StyleContext,
} from './common.mjs';

const units = variants('px in cm mm q pt pc em ex rex ch rch cap rcap ic ric rem lh rlh vw svw lvw dvw vh svh lvh dvh vmin svmin lvmin dvmin vmax svmax lvmax dvmax vb svb lvb dvb vi svi lvi dvi cqw cqh cqi cqb cqmin cqmax');
const genericFonts = variants('serif sans-serif monospace cursive fantasy system-ui');
const filterTypes = variants('brightness contrast grayscale invert opacity saturate sepia');

export class Values extends StyleContext {
  lengthUnit(node, positiveOnly = false) {
    const n = this.scalar(node,positiveOnly ? 0 : -Infinity);
    const unit = node.type === 'Number' && Number(node.value) === 0 ? 'px' : node.type === 'Dimension' && node.unit.toLowerCase();
    if (!units.has(unit)) this.error(node, 'Expected a CSS length');
    if (unit.startsWith('cq')) this.count.containerUnits=true;
    return 'css::v::NoCalcLength::new(css::Unit::' + units.get(unit) + ', ' + n + ')';
  }

  isMath(node) { return isMath(node); }

  integerValue(node,min=-2147483648,max=2147483647) {
    if (!isMath(node)) return super.integerValue(node,min,max);
    const value=math(this,[node]);
    this.check(!value.length && !value.percent,node,'Expected a unitless CSS integer');
    return 'css::calc_integer('+value.rust+', '+min+', '+max+')';
  }

  numberValue(node, nonnegative = false) {
    if (isMath(node)) {
      const value = math(this,[node]);
      this.check(!value.length && !value.percent,node,'Expected a unitless CSS number');
      return 'css::calc_number(' + value.rust + ', ' + nonnegative + ')';
    }
    return 'css::v::Number::new(' + this.scalar(node,nonnegative ? 0 : -Infinity) + ')';
  }

  length(node, nonnegative = false) {
    if (isMath(node)) {
      const value = math(this,[node]);
      this.check(value.length && !value.percent,node,'Expected a length without percentages');
      return 'css::calc_length(' + value.rust + ', ' + nonnegative + ')';
    }
    return 'css::v::Length::new(' + this.lengthUnit(node, nonnegative) + ')';
  }

  distance(node, nonnegative = false) {
    if (node?.type === 'Percentage') return 'css::Distance::Percentage(css::v::NoCalcPercentage::new(' +
      this.scalar(node,nonnegative ? 0 : -Infinity,Infinity,.01) + '))';
    if (node?.type === 'Function') {
      const value = math(this,[node]);
      this.check(value.length, node, 'A CSS length expression cannot produce a unitless number');
      return 'css::calc(' + value.rust + ', ' + nonnegative + ')';
    }
    return 'css::Distance::Length(' + this.lengthUnit(node, nonnegative) + ')';
  }

  size(node, maximum = false) {
    const name = id(node);
    const prefix = maximum ? 'css::v::MaxSize::' : 'css::v::Size::';
    if (isFunc(node,'fit-content') && node.children.length === 1) {
      return prefix + 'FitContentFunction(' + positive(this.distance(node.children[0],true)) + ')';
    }
    if ([maximum ? 'none' : 'auto', 'min-content','max-content','fit-content','stretch'].includes(name)) return prefix + pascal(name);
    return prefix + 'LengthPercentage(' + positive(this.distance(node, true)) + ')';
  }

  angleScale(node) {
    if (node?.type === 'Number' && this.number(node) === 0) return 1;
    const scale = {deg: 1, rad: 180 / Math.PI, turn: 360, grad: .9}[node?.unit?.toLowerCase()];
    this.check(node?.type === 'Dimension' && typeof scale === 'number', node, 'Expected an angle');
    return scale;
  }

  angle(node) { return this.number(node) * this.angleScale(node); }

  angleValue(node) { return this.scalar(node,-Infinity,Infinity,this.angleScale(node)); }

  angleCSS(node) {
    if (!isMath(node)) return 'css::v::Angle::from_degrees('+this.angleValue(node)+')';
    const value=math(this,[node],'angle');
    this.check(value.length,node,'Expected an angle calculation');
    return 'css::calc_angle('+value.rust+')';
  }

  fraction(node) {
    if (!isMath(node)) return this.scalar(node,-Infinity,Infinity,node.type === 'Percentage' ? .01 : 1);
    const value=math(this,[node],'ratio');
    return 'css::fraction('+value.rust+')';
  }

  color(node) {
    const name = id(node);
    if (name === 'currentcolor') return 'css::v::Color::CurrentColor';
    if (name === 'transparent') return 'css::rgba(0, 0, 0, 0f32)';
    if (name && !lexer.matchType('named-color', name).error) return 'css::named_color(' + quote(name) + ')';
    let rgb, alpha = 1;
    if (node?.type === 'Hash' && /^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(node.value)) {
      const hex = node.value.length <= 4 ? node.value.replace(/./g, '$&$&') : node.value;
      rgb = hex.match(/../g).map(hex => parseInt(hex, 16));
      if (rgb.length === 4) alpha = rgb.pop() / 255;
    } else if (node?.type === 'Function') {
      // Exact legacy RGB values can go straight to the eight-bit constructor.
      if (!/^rgba?$/i.test(node.name) || node.children.some(n=>id(n)==='none' || isMath(n) || id(n)==='from')) {
        return functionalColor(this,node);
      }
      const args = node.children.filter(n => n.type !== 'Operator');
      this.check(args.length === 3 || args.length === 4, node, 'Invalid color components');
      if (args.some(n=>this.binding(n))) {
        const channels = args.slice(0,3).map(n=>'css::dynamic::channel('+
          this.scalar(n,-Infinity,Infinity,n.type === 'Percentage' ? 2.55 : 1)+')');
        const a = args[3] ? this.scalar(args[3],-Infinity,Infinity,args[3].type === 'Percentage' ? .01 : 1) : '1f32';
        return 'css::rgba('+channels.join(', ')+', '+a+'.clamp(0f32,1f32))';
      }
      const pct = n => this.number(n) / (n.type === 'Percentage' ? 100 : 1);
      if (args.length === 4) alpha = pct(args[3]);
      rgb = args.slice(0,3).map(n => n.type === 'Percentage' ? pct(n)*255 : this.number(n));
    } else this.error(node, 'Unsupported CSS color');
    return 'css::rgba(' + rgb.map(x => Math.round(clamp(x/255)*255)).join(', ') + ', ' + float(clamp(alpha)) + ')';
  }

  shadows(nodes, box) {
    if (nodes.length === 1 && id(nodes[0]) === 'none') return [];
    return split(nodes).map(group => {
      let color = 'None', inset = false;
      const sizes = [];
      for (const part of group) {
        if (box && id(part) === 'inset') inset = true;
        else if (['Number','Dimension'].includes(part.type) || isMath(part)) sizes.push(this.length(part, sizes.length === 2));
        else color = 'Some(' + this.color(part) + ')';
      }
      this.check(sizes.length >= 2 && sizes.length <= (box ? 4 : 3), group[0], 'Invalid shadow lengths');
      const blur = sizes[2] ? 'Some(' + positive(sizes[2]) + ')' : 'None';
      const spread = sizes[3] ? 'Some(' + sizes[3] + ')' : 'None';
      const base = 'css::v::effects::SimpleShadow { color: ' + color + ', horizontal: ' + sizes[0] +
        ', vertical: ' + sizes[1] + ', blur: ' + blur + ' }';
      return box ? 'css::v::BoxShadow { base: ' + base + ', inset: ' + inset + ', spread: ' + spread + ' }' : base;
    });
  }

  fontFamily(nodes) {
    const families = split(nodes).map(group => {
      this.check(group.length, nodes[0], 'Expected a font family');
      if (group.length === 1 && group[0].type === 'String') return 'css::face(' + quote(group[0].value) + ', true)';
      this.check(group.every(n => n.type === 'Identifier'), group[0], 'Invalid font family');
      const name = group.map(n => ident.decode(n.name)).join(' ');
      const generic = genericFonts.get(name.toLowerCase());
      return generic ? 'css::Face::Generic(css::Family::' + generic + ')' : 'css::face(' + quote(name) + ', false)';
    });
    return 'css::family(' + vector(families) + ')';
  }

  pixels(node, nonnegative = true) {
    return this.number(node,nonnegative ? 0 : -Infinity)*this.pixelScale(node);
  }

  pixelValue(node,nonnegative = true) {
    if (isMath(node)) {
      const value=math(this,[node],'pixels');
      this.check(value.length && !value.percent,node,'Expected a calculation in absolute CSS lengths');
      return 'css::fraction('+value.rust+')'+(nonnegative ? '.max(0.)' : '');
    }
    return this.scalar(node,nonnegative ? 0 : -Infinity,Infinity,this.pixelScale(node));
  }

  pixelScale(node) {
    if (node.type === 'Number' && this.number(node) === 0) return 0;
    const factor = {px:1, in:96, cm:96/2.54, mm:96/25.4, q:96/101.6, pt:96/72, pc:16}[node.unit?.toLowerCase()];
    if (node.type !== 'Dimension' || typeof factor !== 'number') this.error(node, 'Expected an absolute CSS length');
    return factor;
  }

  filters(nodes) {
    if (nodes.length === 1 && id(nodes[0]) === 'none') return [];
    return nodes.map(node => {
      this.check(node.type === 'Function',node,'Expected a filter function');
      const kind = node.name.toLowerCase();
      if (kind === 'drop-shadow') return 'css::v::Filter::DropShadow(' + this.shadows(node.children,false)[0] + ')';
      this.check(node.children.length <= 1,node,'Unexpected filter arguments');
      const [arg] = node.children;
      if (kind === 'blur') return 'css::v::Filter::Blur(' + positive(this.length(arg ?? numeric(0),true)) + ')';
      if (kind === 'hue-rotate') return 'css::v::Filter::HueRotate(' + this.angleCSS(arg ?? numeric(0)) + ')';
      if (!filterTypes.has(kind)) this.error(node,'Unsupported CSS filter');
      const value = !arg ? '1f32' : isMath(arg) ? this.fraction(arg) : this.scalar(arg,0,Infinity,arg.type==='Percentage' ? .01 : 1);
      const limited = !['brightness','contrast','saturate'].includes(kind);
      const wrap = limited ? 'css::g::ZeroToOne' : 'css::Positive';
      const bounded = '('+value+')'+(limited ? '.clamp(0.,1.)' : '.max(0.)');
      return 'css::v::Filter::' + filterTypes.get(kind) + '(' + wrap + '(css::filter_factor(' + bounded + ')))';
    });
  }

  aspect(nodes) {
    const auto = nodes.some(n => id(n) === 'auto');
    const numbers = nodes.filter(n => n.type === 'Number');
    this.check(numbers.length || (auto && nodes.length === 1),nodes[0],'Expected an aspect ratio');
    const n = x => positive('css::v::Number::new(' + float(this.number(x,0)) + ')');
    const ratio = numbers.length ? 'Ratio(css::g::ratio::Ratio(' + n(numbers[0]) + ', ' + n(numbers[1] ?? numeric(1)) + '))' : 'None';
    return boxed('css::v::AspectRatio { auto: ' + auto + ', ratio: css::g::position::PreferredRatio::' + ratio + ' }');
  }

  textOverflow(nodes) {
    const side = n => {
      if (n.type === 'String') return 'css::v::text::TextOverflowSide::String(' + quote(n.value) + '.into())';
      if (!['ellipsis','clip'].includes(id(n))) this.error(n,'Unsupported text overflow');
      return 'css::v::text::TextOverflowSide::' + pascal(id(n));
    };
    const a = nodes.length === 1 ? keyword('clip') : nodes[0];
    return boxed('css::v::TextOverflow { first: ' + side(a) + ', second: ' + side(nodes.at(-1)) +
      ', sides_are_logical: ' + (nodes.length === 1) + ' }');
  }

  svgLength(node, nonnegative) {
    return this.distance(node.type === 'Number' ? {...node,type:'Dimension',unit:'px'} : node,nonnegative);
  }
}
