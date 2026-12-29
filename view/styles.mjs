// The source and CSS grammar stay in the compiler. Rust receives selectors,
// conditions and actual specified-value constructors, never CSS source.
import {raise} from '@ink/raising-css';
import {raiseStyles} from './styles/syntax.mjs';
export {raiseStyles};
import {ident, lexer} from 'css-tree';
import {fontFace} from './styles/resources.mjs';
import {Variables, scopeList} from './styles/variables.mjs';
import {vector, location, quote, float, id} from './styles/common.mjs';
import {compileSelectors,scopeParent} from './styles/selectors.mjs';
import {media, mediaRule} from './styles/media.mjs';
import {containerQuery} from './styles/container.mjs';
import {activeRules,supportsImport} from './styles/supports.mjs';
import {radialShapeGrammar} from './styles/shapes.mjs';
import {markerGrammar} from './styles/typography.mjs';
import {imageGrammar} from './styles/image-set.mjs';

class Compiler extends Variables {
  declarations(nodes, context, keyframes = false) {
    const groups = [];
    for (const node of nodes) {
      this.current = node;
      if (node.type === 'Comment') continue;
      this.check(node.type === 'Declaration', node,'Expected a CSS declaration');
      if (node.property.startsWith('--') || (node.important && keyframes)) continue;
      const property = ident.decode(node.property).toLowerCase();
      this.check(node.value.type === 'Value' && typeof node.important === 'boolean',node,'Invalid CSS declaration');
      for (const {tokens, guards, media} of this.substitute(node.value.children,context)) {
        // Stylo exposes separate mask axes. The grammar package defines
        // their identical syntax only for background-position-x/-y.
        const syntax = /^mask-position-[xy]$/.test(property) ? property.replace('mask','background') : property;
        const result = lexer.matchProperty(syntax,{type:'Value',children:imageGrammar(markerGrammar(syntax,tokens))});
        // css-tree's SVG alignment-baseline grammar predates the two CSS
        // Inline keywords implemented by Stylo. Validate them explicitly.
        const inlineBaseline = property === 'alignment-baseline' && tokens.length === 1 &&
          ['text-top','text-bottom'].includes(id(tokens[0]));
        if (result.error && !inlineBaseline && !(property==='clip-path' && radialShapeGrammar(tokens))) {
          this.error(node,'Invalid or unknown CSS declaration for ' + property,'css-native-value');
        }
        const statement = this.expand(property, tokens, node.important);
        this.budget(node,Math.ceil(statement.length/16));
        this.count.declarations++;
        const last = groups.at(-1);
        if (!last || guards.length || media.length || last.guards.length || last.media.length) {
          groups.push({guards,media,statements:[statement]});
        } else last.statements.push(statement);
      }
    }
    return groups;
  }

  simpleDeclarations(nodes, keyframes = false) {
    const groups = this.declarations(nodes,undefined,keyframes);
    if (groups.some(g => g.media.length || g.guards.length)) this.error(nodes[0],'Conditional values need a stylesheet rule');
    return block(groups.flatMap(g => g.statements));
  }

  atRule(node, parent, scoped) {
    const type = node.name.toLowerCase();
    const args = node.prelude?.children ?? [];
    const children = node.block?.children;
    if (type==='container') {
      const index=this.containerIds.get(node);
      this.check(index!==undefined,node,'Expected a collected container rule');
      const query=containerQuery(this,node,index);
      this.count.conditions++;
      this.containers.push(index);
      try {
        const contents=this.rules(children,parent,false,scoped);
        return 'css::Rule::Container('+query+', '+contents+')';
      } finally {
        this.containers.pop();
      }
    }
    if (this.containers.length && ['font-face','keyframes'].includes(type)) {
      this.error(node,'Cannot condition a global definition on a query container');
    }
    if (type === 'font-face') return fontFace(this,node,parent);
    if (type === 'scope') {
      this.check(children && (args.length===0 || args.length===1 && args[0].type==='Scope'),
        node,'Expected scope boundaries and a block');
      const {root,limit}=args[0] ?? {};
      this.check(!parent || root && !parent.pseudo,node,'A nested scope needs an explicit element root');
      const bound=(list,outer)=>{
        if (!list) return 'None';
        this.check(list.type==='SelectorList' && !list.children.some(s=>s.children?.some(n=>
          n.type==='PseudoElementSelector' || n.type==='PseudoClassSelector' && ['before','after'].includes(ident.decode(n.name).toLowerCase()))),
          list,'A scope boundary cannot select a pseudo-element');
        return 'Some('+compileSelectors(this,list,outer)+')';
      };
      const outer = parent?.selectors ?? (scoped ? scopeParent : null);
      return 'css::Rule::Scope('+bound(root,outer)+', '+bound(limit,scopeParent)+', '+
        this.rules(children,null,false,true)+', '+location(node)+')';
    }
    if (type === 'media') {
      this.check(children && args.length === 1 && args[0].type === 'MediaQueryList',node,'Expected a media query and block');
      this.count.conditions++;
      return mediaRule([media(this, args[0])],this.rules(children,parent,false,scoped));
    }
    if (type === 'layer') {
      if (parent) this.error(node,'@layer cannot appear inside a style rule');
      const names = (args[0]?.children ?? []).map(layer => {
        this.check(layer.type === 'Layer',layer,'Expected a layer name');
        return 'css::layer(&[' + layer.name.split('.').map(n => quote(ident.decode(n))).join(', ') + '])';
      });
      if (!children) {
        this.check(names.length,node,'@layer statement needs names');
        return 'css::Rule::Order(' + vector(names) + ', ' + location(node) + ')';
      }
      this.check(names.length <= 1,node,'Expected a single block layer name');
      return 'css::Rule::Layer(' + (names.length ? 'Some('+names[0]+')' : 'None') + ', ' + this.rules(children,null,false,scoped) + ', ' + location(node) + ')';
    }
    if (type === 'keyframes') {
      this.check(!parent && children && args.length === 1 && ['Identifier','String'].includes(args[0].type),node,'Expected a keyframes name');
      const name = args[0].type === 'String' ? args[0].value : ident.decode(args[0].name);
      const frames = children.filter(n => n.type !== 'Comment').map(frame => {
        this.check(frame.type === 'Rule' && frame.prelude.type === 'SelectorList',frame,'Invalid keyframe selector');
        const offsets = frame.prelude.children.map(sel => {
          const [offset] = sel.children;
          this.check(sel.children.length === 1,sel,'Expected a keyframe percentage');
          if (offset.type === 'Percentage') return float(this.number(offset,0,100)/100);
          if (offset.type === 'TypeSelector' && ['from','to'].includes(offset.name.toLowerCase())) return float(offset.name.toLowerCase() === 'to' ? 1 : 0);
          this.error(sel,'Expected from, to or a keyframe percentage');
        });
        return '(' + vector(offsets) + ', ' + this.simpleDeclarations(frame.block.children,true) + ', ' + location(frame) + ')';
      });
      return 'css::Rule::Keyframes(' + quote(name) + ', ' + vector(frames) + ', ' + location(node) + ')';
    }
    this.error(node, 'Unsupported CSS at-rule @' + type);
  }

  rules(nodes, parent = null, nested = false, scoped = false) {
    const rules = [];
    let pending = [];
    const flush = () => {
      if (!pending.length) return;
      if (!parent && scoped) {
        // A direct declaration run is a zero-specificity scope-root rule,
        // interleaved with its siblings in source order.
        const {loc}=pending[0];
        const list={type:'SelectorList',loc,children:[{type:'Selector',loc,children:[{type:'NestingSelector',loc}]}]};
        const root={selectors:compileSelectors(this,list,scopeParent),list,scope:list,node:pending[0],outer:scopeParent};
        rules.push(...this.rules(pending,root,true,true));
        pending=[];
        return;
      }
      this.check(parent,pending[0],'Declaration outside a rule');
      for (const group of this.declarations(pending,parent.scope)) {
        let selectors = parent.selectors;
        if (group.guards.length || this.containers.length) {
          const conditions=new Set(this.containers);
          const scopes=[];
          for (const guard of group.guards) {
            if (guard.type==='ContainerConditions') {
              for (const i of guard.indexes) conditions.add(i);
            } else scopes.push({type:'PseudoClassSelector',name:'where',children:[guard]});
          }
          const list = {...parent.list,children:parent.list.children.map(sel => {
            const children = [...sel.children], last = children.at(-1);
            const pseudo = last?.type === 'PseudoElementSelector' || last?.type === 'PseudoClassSelector' &&
              ['before','after'].includes(last.name.toLowerCase());
            const guards=[...scopes];
            for (const index of conditions) guards.push({type:'ContainerGuard',index,pseudo});
            children.splice(children.length-Number(pseudo),0,...guards);
            return {...sel,children};
          })};
          selectors = compileSelectors(this,list,parent.outer);
        }
        let rule = 'css::Rule::Style(' + selectors + ', ' + block(group.statements) + ', ' + location(parent.node) + ')';
        if (group.media.length) {
          this.count.conditions++;
          rule = mediaRule(group.media,vector([rule]));
        }
        this.count.rules++;
        this.budget(parent.node,Math.ceil(rule.length/64));
        rules.push(rule);
      }
      pending = [];
    };
    for (const node of nodes) {
      if (node.type === 'Comment') continue;
      if (node.type === 'Declaration') { pending.push(node); continue; }
      flush();
      if (node.type === 'Atrule') rules.push(this.atRule(node,parent,scoped));
      else if (node.type === 'Rule') {
        const outer = parent?.selectors ?? (scoped ? scopeParent : null);
        const selectors = compileSelectors(this,node.prelude,outer);
        this.check(!parent?.pseudo,node,'Cannot nest a selector under a pseudo-element');
        const pseudo = node.prelude.children.some(sel => sel.children.some(n => n.type === 'PseudoElementSelector' ||
          n.type === 'PseudoClassSelector' && ['before','after'].includes(n.name.toLowerCase())));
        rules.push(...this.rules(node.block.children,{selectors,list:node.prelude,scope:scopeList(this,node.prelude,parent),node,outer,pseudo},true,scoped));
      } else this.error(node,'Unexpected stylesheet item ' + node.type);
    }
    flush();
    return nested ? rules : vector(rules);
  }
}

function block(statements) {
  return statements.length ? '{ let mut out = Vec::new();\n' + statements.join('\n') + '\nout }' : 'vec![]';
}

// Check feature gates in the originating file before opening an imported
// stylesheet or resolving its resources. Dynamic media stay in the graph.
export function acceptsConditions(unit,supports,query) {
  const compiler=new Compiler(unit);
  if (query) media(compiler,query);
  return !supports || supportsImport(compiler,supports);
}

function sheet(compiler,children) {
  const rules = activeRules(compiler,children);
  compiler.collect(rules);
  const rust='css::Sheet(' + compiler.rules(rules) + ')';
  return compiler.count.containerUnits ? rust+'.with_container_units()' : rust;
}

// Internal graph entry. Source locations on the expanded nodes retain the
// consuming file for each declaration, even across nested CSS imports.
export function compileStyleGraph(children,{filename,resource,containerUnits}) {
  const compiler=new Compiler({filename,diagnostics:[]});
  compiler.resource=resource;
  if (containerUnits) compiler.count.containerUnits=true;
  return {rust:sheet(compiler,children),...compiler.count};
}

export function compileStyles(source, {filename = '<style>'} = {}) {
  const unit = raiseStyles(source,{filename});
  const compiler = new Compiler(unit);
  return compiler.result(sheet(compiler,unit.tree.children));
}

export function compileInline(source, {filename = '<style attribute>',resource} = {}) {
  return declarations(source,filename,undefined,resource);
}

// Bindings are internal compiler slot indexes. Never accept code fragments
// from declarations or perform string replacements on emitted Rust.
export function declarations(source,filename,holes,resource) {
  const unit = raise(source,{filename,context:'declarationList'});
  const compiler = new Compiler(unit);
  compiler.holes = holes;
  compiler.resource = resource;
  compiler.collect(unit.tree.children);
  return compiler.result(compiler.simpleDeclarations(unit.tree.children));
}
