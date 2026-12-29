import {raise} from '@ink/raising-css';
import {createUnit} from '@ink/web-ir';
import {fork, tokenTypes as T} from 'css-tree';

// css-tree 3.2 accepts &-prefixed nested selectors, but treats every other
// item in a style block as a declaration. Look ahead only as far as this
// item, skipping balanced functions, strings and attribute selectors. Keep
// declaration tokens and source locations intact for the regular grammar.
function startsRule(parser) {
  const start = parser.tokenIndex;
  if (parser.tokenType === T.Ident && parser.source.startsWith('--',parser.tokenStart) &&
      parser.lookupTypeNonSC(1) === T.Colon) return false;
  for (let index=start; index<parser.tokenCount; index++) {
    const type = parser.getTokenType(index);
    if (type === T.LeftCurlyBracket) return true;
    if (type === T.RightCurlyBracket || type === T.Semicolon) return false;
    if (parser.isBlockOpenerTokenType(type)) {
      const end = parser.getBlockTokenPairIndex(index);
      if (end < 0) return false;
      index = end;
    }
  }
  return false;
}

// :is() and :where() recover at each top-level comma. An invalid item
// stays Raw in the graph for regeneration and strict @supports probes.
// A comma inside an argument, attribute or string must never end an item.
function forgivingList() {
  const children=this.createList(), start=this.tokenStart;
  while (!this.eof) {
    const index=this.tokenIndex;
    try {
      const selector=this.Selector();
      this.skipSC();
      if (this.tokenType!==T.Comma && this.tokenType!==T.RightParenthesis) this.error('Expected selector separator');
      children.push(selector);
    } catch (error) {
      if (error.name!=='SyntaxError') throw error;
      this.skip(index-this.tokenIndex);
      children.push(this.Raw(code=>code===44 ? 1 : 0,false));
    }
    if (this.tokenType!==T.Comma) break;
    this.next();
    this.skipSC();
  }
  return this.createSingleNodeList({type:'SelectorList',loc:this.getLocation(start,this.tokenStart),children});
}

let nesting;
function nestedParser() {
  return nesting ??= fork(config => {
    for (const key of ['is','where']) config.pseudo[key]={parse:forgivingList};
    // A scope block accepts declaration runs between qualified rules even
    // when it appears at the top level of a stylesheet.
    config.atrule.scope={parse:{...config.atrule.scope.parse,block(){return this.Block(true);}}};
    // css-tree tries a bare declaration first in @import supports().
    // Pick the right production before parsing, so a valid condition never
    // emits a speculative "Unexpected input" diagnostic.
    const call=config.node.Function.parse;
    config.node.Function.parse=function(sequence,recognizer) {
      if (sequence===null && typeof recognizer?.supports==='function' &&
          this.cmpStr(this.tokenStart,this.tokenEnd,'supports(')) {
        return call.call(this,sequence,{...recognizer,supports(){
          this.skipSC();
          const declaration=this.tokenType===T.Ident && this.lookupTypeNonSC(1)===T.Colon;
          const node=declaration ? this.Declaration() : this.Condition('supports');
          this.skipSC();
          return this.createSingleNodeList(node);
        }});
      }
      return call.call(this,sequence,recognizer);
    };
    const block = config.node.Block.parse;
    config.node.Block.parse = function(style) {
      if (!style) return block.call(this,false);
      const start = this.tokenStart;
      const children = this.createList();
      this.eat(T.LeftCurlyBracket);
      this.skipSC();
      while (!this.eof && this.tokenType !== T.RightCurlyBracket) {
        const index = this.tokenIndex;
        if (this.tokenType === T.Semicolon) this.next();
        else if (this.tokenType === T.AtKeyword) children.push(this.Atrule(true));
        else if (startsRule(this)) children.push(this.Rule());
        else children.push(this.Declaration());
        if (this.tokenIndex <= index) this.error('Expected a declaration or nested rule');
        this.skipSC();
      }
      if (!this.eof) this.eat(T.RightCurlyBracket);
      return {type:'Block',loc:this.getLocation(start,this.tokenStart),children};
    };
    return config;
  });
}

// Graph discovery and final lowering must see the same tree. Ordinary and
// invalid inputs keep the original raising-css unit and diagnostics.
export function raiseStyles(source, options = {}) {
  const unit = raise(source,options);
  if (unit.parser.context !== 'stylesheet' || !unit.diagnostics.length) return unit;
  const {filename} = unit;
  const parser = nestedParser();
  let ast;
  const issues = [];
  const input = {filename,positions:true,parseCustomProperty:false,onParseError:error=>issues.push(error)};
  try {
    ast = parser.parse(source,input);
  } catch (error) {
    if (error.name === 'SyntaxError') return unit;
    throw error;
  }
  let nested = false, recovered=false;
  const groups = new Map();
  parser.walk(ast,function(node) {
    if (node.type === 'Rule' && this.rule || node.type === 'Atrule' && node.name.toLowerCase()==='scope') nested = true;
    if (node.type === 'SelectorList' && node.children.some(child=>child.type==='Raw')) recovered=true;
    if (node.type==='Function' && node.name.toLowerCase()==='supports' &&
        this.atrule?.name.toLowerCase()==='import' && node.children.first?.type==='Condition') nested=true;
    if (node.type === 'Condition' && ['media','supports'].includes(node.kind)) {
      node.children.forEach(child => {
        if (child.type === 'Condition') groups.set(child.loc.start.offset,node.kind === 'media' ?
          'Number, dimension, ratio or identifier is expected' : 'Identifier is expected');
        if (child.type === 'GeneralEnclosed' && node.kind==='supports' && child.function) {
          groups.set(child.loc.start.offset+child.function.length+1,'Unknown feature '+child.function+'()');
        }
      });
    }
  });
  // css-tree tries a feature range first for each parenthesized condition.
  // Discard only that speculative failure when the subsequent parse built
  // an actual condition at that position. Keep every other diagnostic.
  if (issues.some(error=>groups.get(error.offset)!==error.message)) return unit;
  if (!nested && !groups.size && !recovered) return unit;
  return createUnit({source,filename,dialect:'css',tree:parser.toPlainObject(ast),
    parser:{...unit.parser,nesting:'ink-style-block-v1',...recovered ? {forgiving:'selectors-4'} : {}}});
}
