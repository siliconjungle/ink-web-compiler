import {ident,parse,toPlainObject} from 'css-tree';
import {Declarations} from './declarations.mjs';
import {comma,id,isFunc} from './common.mjs';
import {media} from './media.mjs';

// Keep a separate representation of selectors for proving inheritance.
// The selectors sent to Stylo always go through compileSelectors().
export function scopeList(ctx,list,parent) {
  if (!parent) return list;
  const outer = parent.scope?.children;
  if (outer?.length !== 1 || !list?.children) return null;
  const prefix = outer[0].children;
  const children = [];
  for (const sel of list.children) {
    const [first,...rest] = sel.children;
    if (!first || rest.some(n=>n.type==='NestingSelector')) return null;
    ctx.budget(sel,prefix.length+sel.children.length);
    const join = first.type === 'NestingSelector' ? [] : first.type === 'Combinator' ?
      [first] : [{type:'Combinator',name:' '},first];
    children.push({...sel,children:[...prefix,...join,...rest]});
  }
  return {...list,children};
}

function order(a,b) {
  const importance = Number(a.node.important)-Number(b.node.important);
  if (importance) return importance;
  // Unlayered declarations are the implicit last sublayer of each parent.
  // Important declarations reverse the entire ordering, also within layers.
  const x = a.layer ?? [], y = b.layer ?? [];
  for (let i=0;i<Math.max(x.length,y.length);i++) {
    if (x[i] !== y[i]) return ((x[i] ?? Infinity)-(y[i] ?? Infinity)) * (a.node.important ? -1 : 1);
  }
  return specificity(a.selectors)-specificity(b.selectors);
}

function guarded(value,where,conditions) {
  return {...value, guards:[...value.guards,...(where ? [where] : [])], media:[...value.media,...conditions ?? []]};
}

export class Variables extends Declarations {
  customCache = new WeakMap();
  cycleCache = new WeakMap();
  containerIds = new WeakMap();
  containers = [];
  nextContainer = 0;
  anonymousLayers = 0;
  // Custom properties are token substitutions. Only values whose cascade can
  // be compiled into static alternatives are accepted. A guard uses :where()
  // so it never contributes to the specificity of the consuming selector.
  collect(nodes, scope = {}) {
    for (const node of nodes) {
      if (node.type === 'Rule') {
        const selectors = scopeList(this,node.prelude,scope.selectors === undefined ? null : {scope:scope.selectors});
        const root = selectors?.children?.length === 1 && selectors.children[0].children?.length === 1 &&
          selectors.children[0].children[0].type === 'PseudoClassSelector' && selectors.children[0].children[0].name === 'root';
        this.collect(node.block.children,{...scope, selectors, root});
      } else if (node.type === 'Atrule') {
        const name = node.name.toLowerCase();
        if (name === 'scope' && node.block) this.collect(node.block.children,{...scope,scoped:true});
        if (name === 'container' && node.block) {
          // A consumer may precede its conditional definition in source
          // order. Reserve the same id that the rule emitter will attach.
          const index=this.nextContainer++;
          this.containerIds.set(node,index);
          this.collect(node.block.children,{...scope,containers:[...scope.containers ?? [],index]});
        }
        if (name === 'layer') {
          const layers = node.prelude?.children?.[0]?.children ?? [{name:null}];
          for (const layer of layers) {
            const path = [...scope.layer ?? []];
            for (const part of layer.name?.split('.') ?? [null]) {
              const key = JSON.stringify(part===null ? [null,++this.anonymousLayers] : [...path,ident.decode(part)]);
              if (!this.layers.has(key)) this.layers.set(key,this.layers.size+1);
              path.push(this.layers.get(key));
            }
            if (node.block) this.collect(node.block.children,{...scope,layer:path});
          }
        }
        if (name === 'media' && node.block) {
          this.check(node.prelude?.children[0]?.type === 'MediaQueryList', node, 'Expected a media condition');
          const predicate = media(this, node.prelude.children[0]);
          this.collect(node.block.children, {...scope,media:[...scope.media ?? [],predicate]});
        }
      } else if (node.type === 'Declaration' && node.property.startsWith('--')) {
        this.check(!scope.scoped,node,'Cannot resolve custom property definitions inside @scope');
        const name = ident.decode(node.property);
        const list = this.variables.get(name) ?? [];
        list.push({...scope,node,key:selectorKey(scope.selectors)});
        this.variables.set(name,list);
      }
    }
  }

  // CSS Variables 1 includes references in fallback tokens in the dependency
  // graph, even if the first-choice value exists. Follow same-scope winners
  // here. The substitution stack separately checks conditional references.
  cyclic(entry) {
    if (this.cycleCache.has(entry)) return this.cycleCache.get(entry);
    const seen = new Set();
    const visit = (item,depth) => {
      if (seen.has(item)) return false;
      seen.add(item);
      if (depth >= 32) this.error(item.node,'Custom property reference depth exceeded','css-native-budget');
      const scan = nodes => nodes.some(node => {
        this.budget(node);
        if (isFunc(node,'var')) {
          const [token,,fallback] = node.children;
          if (token?.type !== 'Identifier') return false;
          const name = ident.decode(token.name);
          if (name === ident.decode(entry.node.property)) return true;
          const peers = (this.variables.get(name) ?? []).filter(e => e.key === entry.key);
          if (peers.length && !peers.some(e=>e.media || e.containers) && visit(peers.sort(order).at(-1),depth+1)) return true;
          return fallback && scan(this.customTokens(fallback));
        }
        return node.children && scan(node.children);
      });
      return scan(this.customTokens(item.node.value));
    };
    const result = visit(entry,0);
    this.cycleCache.set(entry,result);
    return result;
  }

  variable(node, context, stack, subject) {
    const [token, sep, fallback] = node.children;
    this.check(token?.type === 'Identifier' && token.name.startsWith('--') && (!sep || comma(sep)), node, 'Invalid var() reference');
    const name = ident.decode(token.name);
    if (stack.length >= 32) this.error(node, 'Custom property reference depth exceeded', 'css-native-budget');
    const entries = [...this.variables.get(name) ?? []];
    const key = selectorKey(context);
    const subjectKey=context===subject ? key : selectorKey(subject);
    const depth = new Map(entries.map(e => [e,e.root && e.key !== key ? -Infinity : scopeDepth(e.selectors,context)]));
    const active=e=>!e.media && (!e.containers || e.containers.every(i=>this.containers.includes(i)));
    const exact = entries.some(e => depth.get(e) === 0 && active(e));
    const local = entries.some(e=>e.key===key && active(e));
    const scopes = new Set(entries.filter(e => !e.root).map(e => e.key));
    if ((context === null && entries.some(e => !e.root)) || entries.some(e => e.selectors === null)) {
      this.error(node,'Cannot prove nested scope for '+name,'css-native-variable');
    }
    const sorted = entries.sort((a,b) => (depth.get(a) ?? 0) - (depth.get(b) ?? 0) || order(a,b));
    const choices = sorted.map(entry => {
      if (entry.containers) {
        // A descendant can have a different nearest container. Only test
        // the predicate on the actual defining subject, even through an
        // intermediate custom property that would otherwise be inherited.
        if (!context || entry.key!==key || key!==subjectKey) {
          this.error(node,'Cannot prove the same query subject for '+name,'css-native-variable');
        }
        const indexes=entry.containers.filter(i=>!this.containers.includes(i));
        // Without a local default, a nonmatching element might inherit a
        // matching ancestor's value before the var() fallback is considered.
        if (indexes.length && !local) {
          this.error(node,'Conditional '+name+' needs a default on the same selector','css-native-variable');
        }
        return {entry,guard:indexes.length ? {type:'ContainerConditions',indexes} : null};
      }
      const guard = depth.get(entry) === null;
      if (guard && !exact && scopes.size !== 1) this.error(node, 'Cannot prove inherited scope of ' + name, 'css-native-variable');
      if (guard && (!simpleScope(entry.selectors) || !context || (exact && !simpleScope(context,true)))) {
        this.error(node, 'Complex custom property scope for ' + name, 'css-native-variable');
      }
      return {entry,guard:guard && (exact ? entry.selectors : inheritedScope(entry.selectors))};
    });
    const missing = cyclic => {
      if (fallback) return this.substitute(this.customTokens(fallback),context,stack,subject);
      if (stack.length) return [{invalid:true,tokens:[],media:[],guards:[]}];
      this.error(node,(cyclic ? 'Cyclic custom property ' : 'No unconditional definition or fallback for ')+name,'css-native-variable');
    };
    const resolve = (list,level) => {
      if (level > 32) this.error(node,'Custom property cascade depth exceeded','css-native-budget');
      this.budget(node,list.length+1);
      const start = list.findLastIndex(c=>!c.guard && !c.entry.media);
      const result = start < 0 ? missing(false) : [];
      for (let i=Math.max(start,0);i<list.length;i++) {
        const {entry,guard} = list[i];
        const parts = this.customTokens(entry.node.value);
        const mode = parts.length === 1 && id(parts[0]);
        let values;
        if (mode === 'initial') values = missing(false);
        else if (['inherit','unset','revert','revert-layer'].includes(mode)) {
          if (entries.some(e=>e.containers)) {
            this.error(node,'Cannot prove an inherited or reverted query value for '+name,'css-native-variable');
          }
          const priority = depth.get(entry) ?? 0;
          values = resolve(list.slice(0,i).filter(({entry:other}) =>
            (depth.get(other) ?? 0) < priority ||
            mode === 'revert-layer' && selectorKey(other.layer)!==selectorKey(entry.layer)),level+1);
        } else if (stack.includes(entry) || this.cyclic(entry)) values = missing(true);
        else {
          const inherited = depth.get(entry) < 0;
          values = this.substitute(parts,entry.selectors,[...stack,entry],subject).flatMap(value => {
            if (value.invalid) return missing(false).map(v=>({...v,guards:[...v.guards,...value.guards],media:[...v.media,...value.media]}));
            if (!value.guards.length || !inherited) return [value];
            if (!simpleScope(entry.selectors)) this.error(node,'Cannot prove inherited guard for '+name,'css-native-variable');
            // References are computed at the defining element, before
            // inheritance. A descendant cannot change that computed value.
            const guards = value.guards.map(list=>inheritedScope({...entry.selectors,children:
              entry.selectors.children.map(sel=>({...sel,children:[...sel.children,
                {type:'PseudoClassSelector',name:'is',children:[list]}]}))}));
            return [{...value,guards}];
          });
        }
        if (values.length + result.length > 256) this.error(node,'Too many CSS value alternatives','css-native-budget');
        for (const value of values) result.push(guarded(value,guard,entry.media));
      }
      return result;
    };
    return resolve(choices,0);
  }

  customTokens(value) {
    if (value.type === 'Value') return value.children;
    this.check(value.type === 'Raw',value,'Invalid custom property value');
    try {
      if (!this.customCache.has(value)) this.customCache.set(value,toPlainObject(parse(value.value,
        {context:'value',positions:true,filename:value.loc.source ?? this.unit.filename,offset:value.loc.start.offset,
          line:value.loc.start.line,column:value.loc.start.column})).children);
      return this.customCache.get(value);
    } catch (error) {
      this.error(value,error.message,'css-syntax');
    }
  }

  substitute(nodes, context, stack = [], subject = context) {
    let results = [{tokens:[],media:[],guards:[]}];
    for (const node of nodes) {
      this.budget(node);
      let values;
      if (isFunc(node, 'var')) values = this.variable(node, context, stack,subject);
      else if (node.children) {
        values = this.substitute(node.children, context, stack,subject).map(r => ({...r,tokens:[{...node,children:r.tokens}]}));
      } else {
        for (const r of results) r.tokens.push(node);
        continue;
      }
      this.budget(node,results.length * values.length * (nodes.length+1));
      if (results.length * values.length > 256) this.error(node,'Too many CSS value alternatives','css-native-budget');
      results = results.flatMap(r => values.map(v => ({
        invalid:r.invalid || v.invalid,
        tokens:[...r.tokens,...v.tokens], media:[...r.media,...v.media], guards:[...r.guards,...v.guards],
      })));
    }
    return results;
  }
}

function selectorKey(selectors) {
  return JSON.stringify(selectors, (key,value) => key === 'loc' ? undefined : value);
}
function simpleScope(list,consumer=false) {
  return list?.children?.length === 1 && list.children[0].children.every(n =>
    ['IdSelector','ClassSelector','TypeSelector','AttributeSelector'].includes(n.type) ||
    (n.type === 'PseudoClassSelector' && !n.children) || consumer && n.type === 'PseudoElementSelector');
}
function specificity(list) {
  return list?.children?.[0]?.children.reduce((n, x) => n + (x.type === 'IdSelector' ? 1_048_576 :
    x.type === 'TypeSelector' ? Number(x.name !== '*') : 1024), 0) ?? 0;
}
// Find a compound which guarantees a custom property definition. Only
// descendant/child links guarantee inheritance. Never infer sibling ancestry.
function scopeDepth(scope, target) {
  if (!scope && !target) return 0;
  if (selectorKey(scope) === selectorKey(target)) return 0;
  if (!simpleScope(scope) || target?.children?.length !== 1) return null;
  const signatures = scope.children[0].children.map(selectorKey);
  let components = new Set(), depth = 0;
  for (const node of [...target.children[0].children].reverse()) {
    if (node.type === 'Combinator') {
      if (![' ','>'].includes(node.name)) break;
      components = new Set();
      depth--;
    } else {
      components.add(selectorKey(node));
      if (signatures.every(x => components.has(x))) return depth;
    }
  }
  return null;
}

function inheritedScope(list) {
  const any = {type:'TypeSelector',name:'*'};
  const children = list.children.flatMap(sel => [sel,{...sel,children:[...sel.children,{type:'Combinator',name:' '},any]}]);
  return {...list,children};
}
