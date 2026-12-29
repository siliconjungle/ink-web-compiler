import {variants, pascal} from './common.mjs';
import {blendModes} from './background.mjs';

export const wide = variants('initial inherit revert revert-layer unset');
export const cursorKinds = variants('auto none default pointer context-menu help progress wait cell crosshair text vertical-text '+
  'alias copy move no-drop not-allowed grab grabbing e-resize n-resize ne-resize nw-resize s-resize se-resize sw-resize '+
  'w-resize ew-resize ns-resize nesw-resize nwse-resize col-resize row-resize all-scroll zoom-in zoom-out');
export const physical = ['top','right','bottom','left'];
const logical = ['block-start','block-end','inline-start','inline-end'];
export const corners = ['top-left','top-right','bottom-right','bottom-left'];
const sides = [...physical,...logical];
export const cornerProperties = new Set([...corners,'start-start','start-end','end-start','end-end'].map(k => 'border-'+k+'-radius'));
export const edgeProperties = new Set([...physical,...logical.map(k=>'inset-'+k),...sides.flatMap(k=>['padding-'+k,'margin-'+k])]);
export const borderColors = new Set([...sides.map(k=>'border-'+k+'-color'),'text-decoration-color','outline-color']);
export const borderWidths = new Set([...sides.map(k=>'border-'+k+'-width'),'outline-width']);
export const borderStyles = variants('none hidden dotted dashed solid double groove ridge inset outset');
export const borderShorthands = new Set([...sides,'inline','block'].map(k=>'border-'+k));
export const aliases = new Map([
  ...['mask','mask-image','mask-position','mask-size','mask-repeat','mask-origin','mask-clip'].map(k=>['-webkit-'+k,k]),
  ['font-stretch','font-width'],['word-wrap','overflow-wrap'],['-webkit-user-select','user-select'],
  ['-webkit-appearance','appearance'],['-webkit-background-clip','background-clip'],
  ['-webkit-line-clamp','line-clamp'],['-webkit-transform','transform'],['-webkit-transform-origin','transform-origin'],
  ['-webkit-backface-visibility','backface-visibility'],
  ['grid-gap','gap'],['grid-column-gap','column-gap'],['grid-row-gap','row-gap'],
]);
export const enumProperties = new Map();
function enums(names, values, type = pascal(names)) {
  for (const property of names.split(' ')) enumProperties.set(property,{names:variants(values),type});
}
enums('display','none contents inline inline-block block flow-root flex inline-flex grid inline-grid table inline-table table-caption table-row-group table-header-group table-footer-group table-column table-column-group table-row table-cell');
enums('position','static relative absolute fixed sticky','PositionProperty');
enums('appearance','none auto button checkbox listbox menulist menulist-button meter progress-bar radio searchfield textarea textfield');
enums('backface-visibility','visible hidden');
enums('transform-style','flat preserve-3d');
enums('transform-box','content-box border-box fill-box stroke-box view-box');
enumProperties.get('transform-style').names.set('preserve-3d','Preserve3d');
enums('border-collapse','separate collapse');
enums('table-layout','auto fixed');
enums('empty-cells','show hide');
enums('caption-side','top bottom','table::CaptionSide');
enums('text-rendering','auto optimizespeed optimizelegibility geometricprecision');
enums('overscroll-behavior-x overscroll-behavior-y overscroll-behavior-block overscroll-behavior-inline','auto contain none','OverscrollBehavior');
enums('direction','ltr rtl','DirectionProperty');
enums('box-sizing','content-box border-box');
enums('object-fit','fill contain cover none scale-down');
enums('visibility','visible hidden collapse');
enums('overflow-x overflow-y overflow-block overflow-inline','visible hidden scroll auto clip','Overflow');
enums('overflow-wrap','normal break-word anywhere');
enums('float','none left right inline-start inline-end');
enums('clear','none left right inline-start inline-end both');
enums('isolation','auto isolate');
enums('image-rendering','auto crisp-edges pixelated');
enums('forced-color-adjust','auto none');
enums('interactivity','auto inert');
enums('mask-type','luminance alpha');
enumProperties.set('mix-blend-mode',{names:blendModes,type:'Blend'});
enums('user-select','auto text none all');
enums('stroke-linecap','butt round square');
enums('stroke-linejoin','miter round bevel');
enums('fill-rule','nonzero evenodd');
enums('pointer-events','auto none');
enums('flex-direction','row row-reverse column column-reverse');
enums('text-decoration-style','solid double dotted dashed wavy');
enums('white-space-collapse','collapse preserve preserve-breaks break-spaces');
enums('text-wrap-mode','wrap nowrap');
enums('text-wrap-style','auto stable balance pretty');
enums('text-orientation','mixed upright sideways');
enums('text-align-last','auto start end left right center justify');
enums('word-break','normal break-all keep-all break-word');
enums('unicode-bidi','normal embed isolate bidi-override isolate-override plaintext');
enums('column-span','none all');
enums('text-justify','auto inter-word inter-character none');
enums('text-combine-upright','none all');
enums('hyphens','manual none auto');
enums('ruby-align','space-around start center space-between');
enums('ruby-position','over under');
enums('line-break','auto loose normal strict anywhere');
enums('list-style-position','inside outside');
enums('scroll-behavior','auto smooth');
enums('scrollbar-width','auto thin none');
enums('alignment-baseline','baseline text-bottom alphabetic ideographic middle central mathematical hanging text-top');
enums('baseline-source','auto first last');
enums('font-variant-caps','normal small-caps all-small-caps petite-caps all-petite-caps unicase titling-caps');
enums('font-variant-position','normal sub super');
enums('font-variant-emoji','normal text emoji unicode');
enums('font-kerning','auto normal none');
enums('font-optical-sizing','auto none');
enums('font-synthesis-style','auto none');
enums('font-synthesis-weight font-synthesis-small-caps font-synthesis-position','auto none','FontSynthesis');
enums('writing-mode','horizontal-tb vertical-rl vertical-lr sideways-rl sideways-lr','WritingModeProperty');
for (const side of sides) enumProperties.set('border-'+side+'-style',{names:borderStyles,type:'BorderStyle'});
export const alignProperties = new Set(['align','justify'].flatMap(k => ['content','items','self'].map(a => k+'-'+a)));
export const alignments = variants('auto normal start end flex-start flex-end center left right baseline last-baseline stretch self-start self-end space-between space-around space-evenly');
export const flagProperties = new Map([
  ['contain',variants('none strict content size inline-size layout style paint')],
  ['container-type',variants('normal size inline-size')],
  ['grid-auto-flow',variants('column row dense')],
  ['flex-wrap', variants('nowrap wrap wrap-reverse')],
  ['touch-action',variants('none auto pan-x pan-y pinch-zoom manipulation')],
  ['font-variant-numeric',variants('normal lining-nums oldstyle-nums proportional-nums tabular-nums diagonal-fractions stacked-fractions slashed-zero ordinal')],
  ['font-variant-east-asian',variants('normal jis78 jis83 jis90 jis04 simplified traditional full-width proportional-width ruby')],
  ['font-variant-ligatures',variants('normal none common-ligatures no-common-ligatures discretionary-ligatures no-discretionary-ligatures historical-ligatures no-historical-ligatures contextual no-contextual')],
  ['text-decoration-line',variants('none underline overline line-through blink')],
  ['text-underline-position',variants('auto from-font under left right')],
  ['text-transform',variants('none uppercase lowercase capitalize full-width full-size-kana')],
]);
export const whitespace = new Map([
  ['normal',['collapse','wrap']],['nowrap',['collapse','nowrap']],['pre',['preserve','nowrap']],
  ['pre-wrap',['preserve','wrap']],['pre-line',['preserve-breaks','wrap']],['break-spaces',['break-spaces','wrap']],
]);
export const boxShorthands = new Map([
  ['inset',physical],['gap',['row-gap','column-gap']], ['overflow',['overflow-x','overflow-y']],
  ['overscroll-behavior',['overscroll-behavior-x','overscroll-behavior-y']],
  ...['padding','margin'].map(p => [p,physical.map(s => p+'-'+s)]),
  ...['width','color','style'].map(k => ['border-'+k,physical.map(s=>'border-'+s+'-'+k)]),
  ...['width','color','style'].flatMap(k => ['inline','block'].map(d =>
    ['border-'+d+'-'+k,['start','end'].map(s=>'border-'+d+'-'+s+'-'+k)])),
  ...['inset','margin','padding'].flatMap(p => ['block','inline'].map(d =>
    [p+'-'+d,['start','end'].map(k=>p+'-'+d+'-'+k)])),
]);
export const motionProperties = new Set('transition-property transition-duration transition-timing-function transition-delay animation-name animation-duration animation-delay animation-timing-function animation-iteration-count animation-direction animation-fill-mode animation-play-state'.split(' '));
export const longhands = new Set([
  'container-name','scrollbar-color','-webkit-text-fill-color','zoom',
  ...'mask-origin mask-clip mask-composite mask-image mask-mode mask-position-x mask-position-y mask-repeat mask-size'.split(' '),
  'column-count','column-width','font-size-adjust','tab-size','hyphenate-character','hyphenate-limit-chars',
  'text-emphasis-style','text-emphasis-color','text-emphasis-position','initial-letter',
  'clip-path','backdrop-filter','caret-color','d',
  'translate','scale','rotate','perspective','perspective-origin',
  'border-spacing','line-clamp','transition-behavior','animation-composition',
  ...enumProperties.keys(),...flagProperties.keys(), ...cornerProperties,...edgeProperties,...borderColors,...borderWidths,...alignProperties,...motionProperties,
  ...['width','height','inline-size','block-size'].flatMap(k=>[k,'min-'+k,'max-'+k]),
  ...'font-feature-settings font-variation-settings text-indent text-decoration-thickness text-underline-offset list-style-type list-style-image baseline-shift'.split(' '),
  ...'color background-color background-image background-size background-repeat background-position-x background-position-y background-origin background-clip background-attachment background-blend-mode object-position box-shadow text-shadow opacity flex-grow flex-shrink flex-basis order z-index font-family font-width font-size font-style font-weight line-height letter-spacing word-spacing text-align cursor grid-template-areas grid-template-columns grid-template-rows grid-auto-columns grid-auto-rows grid-column-start grid-column-end grid-row-start grid-row-end row-gap column-gap transform transform-origin outline-style outline-offset text-overflow aspect-ratio content filter fill stroke stroke-width stroke-opacity fill-opacity stroke-dasharray stroke-dashoffset'.split(' '),
]);
export const shorthands = new Set([...boxShorthands.keys(), ...borderShorthands,
  'mask','mask-position',
  'font-synthesis','columns','text-emphasis',
  ...'all vertical-align text-wrap list-style font-variant'.split(' '),
  ...'border-radius border outline background background-position font white-space text-decoration flex flex-flow grid-row grid-column grid grid-template grid-area place-items place-content place-self transition animation'.split(' ')]);
export const fontSizes = new Map([['xx-small','XXSmall'],['x-small','XSmall'],['small','Small'],['medium','Medium'],
  ['large','Large'],['x-large','XLarge'],['xx-large','XXLarge'],['xxx-large','XXXLarge']]);
