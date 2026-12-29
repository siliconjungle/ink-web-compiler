// Native code generation for the Ink web source representation. No source
// expressions, closure bodies or handler strings are evaluated by the host.
import {ts} from '@ink/web-syntax';
import {imageType} from './images.mjs';
import {WebDiagnostic} from '@ink/web-ir';
import {decodeHTMLStrict} from 'entities';

const K = ts.SyntaxKind;
const globals = new Set([
  'Math','Object','Array','Map','Set','Promise','AggregateError','String','Number','Boolean','JSON','Error','TypeError','RangeError',
  'parseInt','parseFloat','isNaN','isFinite','console','Date','performance','window',
  'setTimeout','setInterval','clearTimeout','clearInterval','requestAnimationFrame','cancelAnimationFrame','queueMicrotask',
]);

// Rust has different escaping rules from JSON, especially for controls and
// unpaired UTF-16 surrogates. Refuse lossy source conversions.
export function quote(text) {
  if (typeof text !== 'string' || !text.isWellFormed())
    throw new WebDiagnostic('view-string', 'Expected a Unicode scalar string');
  return '"' + text.replace(/["\\\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu, c =>
    c === '"' ? '\\"' : c === '\\' ? '\\\\' : '\\u{' + c.codePointAt(0).toString(16) + '}') + '"';
}

const literal = text => `V::Lit(${quote(text)})`;
const number = n => !Number.isFinite(n) ? `V::Num(f64::${Number.isNaN(n) ? 'NAN' : n < 0 ? 'NEG_INFINITY' : 'INFINITY'})` : `V::Num(${n}f64)`;
const rustName = name => name.replace(/[^a-z0-9_]/gi, '_').slice(0, 80);
const modifier = (node, kind) => node.modifiers?.some(m => m.kind === kind);
const typeOnly = n => ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) ||
  modifier(n,K.DeclareKeyword) || ts.isFunctionDeclaration(n) && !n.body;
const textOf = n => ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) ? n.text : n.getText();
const isDefault = n => modifier(n,K.DefaultKeyword);
function peel(n) {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) ||
      ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
}
function bindings(pattern) {
  if (ts.isIdentifier(pattern)) return [pattern.text];
  return pattern.elements.flatMap(e => ts.isOmittedExpression(e) ? [] : bindings(e.name));
}
function jsxText(raw) {
  const lines = raw.split(/\r\n?|\n/);
  // Newlines in indentation disappear. Spaces on a single text line remain.
  return lines.map((line, i) => {
    if (i) line = line.replace(/^[ \t]+/, '');
    if (i+1 < lines.length) line = line.replace(/[ \t]+$/, '');
    return decodeHTMLStrict(line);
  }).filter(Boolean).join(' ');
}

class Scope {
  constructor(parent, fn = parent?.fn) {
    this.parent = parent;
    this.fn = fn;
    this.jsx = parent?.jsx;
    if (parent?.fn===fn) {
      this.guard=parent?.guard;
      this.control=parent?.control;
    }
    this.names = new Map();
  }
  resolve(name) {
    for (let s=this; s; s=s.parent) {
      const variable = s.names.get(name);
      if (variable) {
        for (let f=this.fn; f && f !== s.fn; f=f.parent) f.captures.add(variable);
        return variable;
      }
    }
  }
}

export class Generator {
  constructor(graph) {
    this.graph = graph;
    this.functions = [];
    this.locations = [];
    this.counter = 0;
    this.depth = 0;
  }
  uid(hint='tmp') { return `v${this.counter++}_${rustName(hint)}`; }
  fail(node,message) {
    const source=node.getSourceFile();
    const start=node.getStart(source), pos=source.getLineAndCharacterOfPosition(start);
    const detail = message ?? `Unsupported native syntax ${K[node.kind]}`;
    throw new WebDiagnostic('view-rust',`${source.fileName}:${pos.line+1}:${pos.character+1} ${detail}`,
      {filename:source.fileName, line:pos.line+1, column:pos.character+1, start, length:node.getWidth(source)});
  }
  declare(scope, name, mutable=true) {
    if (scope.names.has(name)) return '';
    const id=this.uid(name);
    scope.names.set(name,id);
    if (!mutable) (this.constants??=new Set()).add(id);
    return `let ${id}=cx.binding();\n`;
  }
  identifier(node,scope) {
    const name=node.text;
    const id=scope.resolve(name);
    if (id) return `cx.read(${id})`;
    switch (name) {
      case 'undefined': return 'V::Undefined';
      case 'NaN': return 'V::Num(f64::NAN)';
      case 'Infinity': return 'V::Num(f64::INFINITY)';
      case 'React': return 'cx.framework()';
      default:
        if (globals.has(name)) return `cx.builtin(${quote(name)})`;
        this.fail(node,`Unresolved native binding '${name}'`);
    }
  }
  property(node,scope) {
    if (ts.isComputedPropertyName(node)) return `&cx.text(${this.expr(node.expression,scope)})`;
    return quote(textOf(node));
  }
  bind(node,value,scope) {
    if (ts.isIdentifier(node)) {
      const slot=scope.resolve(node.text);
      if (!slot) this.fail(node,`Unknown binding ${node.text}`);
      return `cx.write(${slot},${value});\n`;
    }
    const temp=this.uid('destructure');
    let code=`let ${temp}=${value};\n`;
    const object=ts.isObjectBindingPattern(node);
    const iterator=object?null:this.uid('iterator');
    if (iterator) code+=`let mut ${iterator}=cx.iter(${temp})?;\n`;
    const used=[];
    for (const [i,el] of node.elements.entries()) {
      if (ts.isOmittedExpression(el)) {code+=`let _=${iterator}.next();\n`; continue;}
      const name=object?this.property(el.propertyName??el.name,scope):quote(String(i));
      let rhs;
      if (el.dotDotDotToken) {
        rhs=object?`cx.spread(cx.object(&[]),${temp},&[${used}])?`:`cx.array(${iterator}.by_ref().collect())`;
      } else {
        rhs=object?`cx.get(${temp},${name})?`:`${iterator}.next().unwrap_or_default()`;
        used.push(name);
      }
      if (el.initializer) rhs=`{let field=${rhs};if field.missing(){${this.expr(el.initializer,scope)}}else{field}}`;
      code+=this.bind(el.name,rhs,scope);
    }
    return code;
  }
  classComponent(node,outer,hint) {
    const name=node.name?.text??hint??'Component';
    const base=node.heritageClauses?.find(c=>c.token===K.ExtendsKeyword)?.types[0];
    if (!base || ts.getDecorators(node)?.length) this.fail(node,'Native classes must extend Component or PureComponent without decorators');
    const ctor=node.members.find(m=>ts.isConstructorDeclaration(m) && m.body);
    const members=node.members.filter(m=>!ts.isConstructorDeclaration(m) && !typeOnly(m) && !ts.isIndexSignatureDeclaration(m));
    for (const m of members) {
      if (!ts.isPropertyDeclaration(m) && !ts.isMethodDeclaration(m) ||
          ts.isPrivateIdentifier(m.name) || ts.isComputedPropertyName(m.name) ||
          ts.getDecorators(m)?.length || modifier(m,K.AccessorKeyword))
        this.fail(m,'Expected a named property or method on a native class component');
    }
    const local=new Scope(outer);
    let code=this.declare(local,name,false);
    const cls=local.resolve(name);
    const baseExpr=this.expr(base.expression,outer);
    const isStatic=m=>modifier(m,K.StaticKeyword);
    const field=(m,target,scope)=>{
      const value=ts.isMethodDeclaration(m)?this.closure(m,scope):
        m.initializer?this.expr(m.initializer,scope,textOf(m.name)):'V::Undefined';
      return `cx.set(${target},${quote(textOf(m.name))},${value})?;\n`;
    };
    const init=this.closure(ctor??node,local,name+'Init',scope=>{
      let body='';
      // Bind method receivers at the call site. Initializers on the
      // instance can see the methods and capture this in arrow fields.
      const fields=new Scope(local,scope.fn);
      fields.names.set('this',scope.resolve('this'));
      const statements=ctor?.body.statements??[];
      if (ctor) {
        const start=statements[0];
        if (!start || !ts.isExpressionStatement(start) || !ts.isCallExpression(start.expression) ||
          start.expression.expression.kind!==K.SuperKeyword || start.expression.arguments.length>2)
          this.fail(ctor,'Start the component constructor with super(props) or super(props, context)');
        for (const [i,param] of start.expression.arguments.entries())
          body+=`cx.set(this_arg,${quote(i?'context':'props')},${this.expr(param,scope)})?;\n`;
      }
      for (const m of members)
        if (!isStatic(m) && ts.isMethodDeclaration(m) && m.body) body+=field(m,'this_arg',fields);
      for (const m of members)
        if (!isStatic(m) && ts.isPropertyDeclaration(m)) body+=field(m,'this_arg',fields);
      if (ctor) {
        for(const p of ctor.parameters) if(ts.isParameterPropertyDeclaration(p,ctor)){
          if (!ts.isIdentifier(p.name)) this.fail(p);
          body+=`cx.set(this_arg,${quote(p.name.text)},${this.expr(p.name,scope)})?;\n`;
        }
        body+=this.statements(statements.slice(1),scope);
      }
      return body+'Ok(V::Undefined)';
    });
    code+=`cx.write(${cls},cx.class_component(${quote(name)},${baseExpr},${init})?);\n`;
    const statics=new Scope(local);
    statics.names.set('this',cls);
    const get=`cx.read(${cls})`;
    for (const m of members) if (isStatic(m) && ts.isMethodDeclaration(m) && m.body) code+=field(m,get,statics);
    for (const m of members) if (isStatic(m) && ts.isPropertyDeclaration(m)) code+=field(m,get,statics);
    return `{${code}${get}}`;
  }
  closure(node,outer,hint,initializer) {
    if (!initializer && (!node.body || node.asteriskToken))
      this.fail(node,'A native function needs a body. Generators are not supported.');
    const name=initializer?hint:node.name?textOf(node.name):hint??'closure';
    const symbol=`ink_${rustName(name)}_${this.counter++}`;
    const fn={parent:outer.fn,captures:new Set(),arrow:ts.isArrowFunction(node),async:!initializer && modifier(node,K.AsyncKeyword)};
    const scope=new Scope(outer,fn);
    const source=node.getSourceFile(), pos=source.getLineAndCharacterOfPosition(node.getStart(source));
    this.locations.push({symbol,name,source:this.graph.relative(source.fileName),line:pos.line+1,column:pos.character+1});
    let body='';
    if (!fn.arrow) {
      body+=this.declare(scope,'this')+`cx.write(${scope.resolve('this')},this_arg);\n`;
      if (node.body?.getText().includes('arguments')) body+=this.declare(scope,'arguments')+
        `cx.write(${scope.resolve('arguments')},cx.array(args.to_vec()));\n`;
    }
    if (ts.isFunctionExpression(node) && node.name)
      body+=this.declare(scope,name,false)+`cx.write(${scope.resolve(name)},cx.function(${quote(name)},${symbol},captured));\n`;
    for (const p of node.parameters??[]) for (const k of bindings(p.name)) body+=this.declare(scope,k);
    let offset=0;
    for (const p of node.parameters??[]) {
      if (p.name.getText()==='this') continue;
      let value=p.dotDotDotToken?`cx.array(args.iter().skip(${offset}).copied().collect())`:`arg(args,${offset})`;
      if (p.initializer) value=`{let value=${value};if value.missing(){${this.expr(p.initializer,scope)}}else{value}}`;
      body+=this.bind(p.name,value,scope);
      offset++;
    }
    if (initializer) body+=initializer(scope);
    else if (ts.isBlock(node.body)) body+=this.statements(node.body.statements,scope)+'Ok(V::Undefined)';
    else body+=`Ok(${this.expr(node.body,scope)})`;
    const captures=[...fn.captures];
    const bind=captures.map((variable,i)=>`let ${variable}=captured[${i}];`).join('\n');
    const code=fn.async?`cx.start_async(captured,this_arg,args,move |owner,captures,params|async move {
      let cx:&Cx=&owner;
      let captured=&captures[..];
      let args=&params[..];
      ${bind}\n${body}\n
    })`:`${bind}\n${body}`;
    this.functions.push(`fn ${symbol}(cx:&Cx,captured:&[V],this_arg:V,args:&[V])->Result<V>{\n${code}\n}`);
    return `cx.function(${quote(name)},${symbol},&[${captures}])`;
  }
  child(node,scope) {
    if (ts.isJsxText(node)) {
      const text=jsxText(node.text);
      return text ? literal(text) : null;
    }
    if (ts.isJsxExpression(node) && !node.expression) return null;
    const child=ts.isJsxExpression(node)?node.expression:node;
    return this.expr(child,scope);
  }
  factory(name,scope,node) {
    const [root,...fields]=name.split('.');
    const slot=scope.resolve(root);
    let value=slot?`cx.read(${slot})`:root==='React'?'cx.framework()':null;
    if(!value)this.fail(node,`Unresolved native JSX factory '${name}'`);
    let receiver;
    for (const field of fields) {
      receiver=value;
      value=`cx.get(${value},${quote(field)})?`;
    }
    return {value,receiver,member:fields.at(-1)};
  }
  jsx(node,scope) {
    const frag=ts.isJsxFragment(node);
    const start=frag?null:ts.isJsxElement(node)?node.openingElement:node;
    const tagName=start?.tagName;
    const intrinsic=tagName && (ts.isJsxNamespacedName(tagName) ||
      ts.isIdentifier(tagName) && (/^[a-z]/.test(tagName.text) || tagName.text.includes('-')));
    const options=scope.jsx;
    const classic=options?.factory && this.factory(options.factory,scope,node);
    const ns=options?.runtime && `cx.read(${scope.resolve('#jsx')})`;
    if (ns && frag && !options.exports.has('Fragment')) this.fail(node,`No Fragment export in ${options.spec}`);
    const fragment=frag && (classic?this.factory(options.fragment,scope,node).value:ns?`cx.get(${ns},"Fragment")?`:'V::Null');
    const tag=frag?fragment:intrinsic?literal(textOf(tagName)):this.expr(tagName,scope);
    if (intrinsic && tagName.getText()==='style') {
      if (!ts.isJsxElement(node)) this.fail(node,'Expected a static stylesheet');
      let css='';
      for (const part of node.children) {
        if (ts.isJsxText(part)) css+=part.text;
        else if (ts.isJsxExpression(part) && part.expression && ts.isStringLiteralLike(part.expression)) css+=part.expression.text;
        else this.fail(part,'Stylesheet text must be known at compilation');
      }
      this.graph.css(css,node.getSourceFile().fileName);
      return 'V::Null';
    }
    if (intrinsic && ['script','iframe','embed','object'].includes(tagName.getText()))
      this.fail(node,`<${tagName.getText()}> cannot execute in a native view`);
    const nativeTag=intrinsic && textOf(tagName);
    const resource=(key,text)=>{
      if (!nativeTag) return literal(text);
      const file=node.getSourceFile().fileName;
      if (key==='src' && ['input','img','source'].includes(nativeTag) || nativeTag==='image' && ['href','xlinkHref','xlink:href'].includes(key))
        return literal(this.graph.resource(text,file));
      const mime=nativeTag==='source' && start.attributes.properties.find(p=>p.name && textOf(p.name)==='type')?.initializer;
      const skip=mime && ts.isStringLiteral(mime) && !imageType(mime.text);
      return this.graph.imageProperty(file,nativeTag,key,text,skip)??literal(text);
    };
    const props=this.uid('props'), type=this.uid('tag');
    const factory=this.uid('factory'),owner=this.uid('owner'),keySlot=this.uid('key');
    let code='{';
    if (classic) {
      code+=`let ${owner}=${classic.receiver??'V::Undefined'};`;
      code+=`let ${factory}=${classic.member?`cx.get(${owner},${quote(classic.member)})?`:classic.value};`;
    } else if (ns) code+=`let mut ${keySlot}=V::Undefined;`;
    code+=`let ${type}=${tag};let ${props}=cx.object(&[]);\n`;
    for (const p of start?.attributes.properties??[]) {
      if (ts.isJsxSpreadAttribute(p)) {
        code+=`cx.spread(${props},${this.expr(p.expression,scope)},&[])?;\n`;
        continue;
      }
      let key=textOf(p.name),val='V::Bool(true)';
      if (key==='dangerouslySetInnerHTML' || key.startsWith('__ink')) this.fail(p,`Unsupported property '${key}'`);
      if (p.initializer) {
        const value=p.initializer;
        if (ts.isStringLiteral(value)) {
          val=resource(key,decodeHTMLStrict(value.text));
        } else if (ts.isJsxExpression(value)) {
          if (!value.expression) this.fail(p,'Expected a value for the property');
          if (nativeTag && ['source','img','image','input'].includes(nativeTag) &&
              ['src','srcset','media','sizes','href','xlinkhref','xlink:href'].includes(key.toLowerCase())) {
            const lower=node=>{
              const value=peel(node);
              if (ts.isStringLiteralLike(value)) return resource(key,value.text);
              if (ts.isConditionalExpression(value))
                return `if cx.truth(${this.expr(value.condition,scope)}) { ${lower(value.whenTrue)} } else { ${lower(value.whenFalse)} }`;
              return this.expr(value,scope,key);
            };
            val=lower(value.expression);
          } else if (intrinsic && key==='style' && !ns && (!classic || ['React.createElement','h'].includes(options.factory))) {
            const obj=peel(value.expression);
            const inline=this.graph.inlineObject(obj);
            if (inline!==undefined) val='cx.inline_style('+inline+')';
            else {
              const typed=this.graph.dynamicObject(obj,n=>this.expr(n,scope));
              val=typed?(typed.mixed?'cx.mixed_style(':'cx.typed_style(')+typed.rust+')':this.expr(value.expression,scope,key);
            }
          } else val=this.expr(value.expression,scope,key);
        } else val=this.expr(value,scope);
      }
      if (ns && key==='key') code+=`${keySlot}=${val};\n`;
      else code+=`cx.set(${props},${quote(key)},${val})?;\n`;
    }
    const children=(node.children??[]).map(c=>this.child(c,scope)).filter(c=>c!==null);
    if (classic) {
      const values=[type,start?.attributes.properties.length?props:'V::Null',...children];
      return code+`cx.call(${factory},${owner},&[${values}])?}`;
    }
    if (children.length) code+=`cx.set(${props},"children",${children.length===1?children[0]:`cx.array(vec![${children}])`})?;\n`;
    if (ns) {
      const symbol=options.dev?'jsxDEV':children.length>1?'jsxs':'jsx';
      if (!options.exports.has(symbol)) this.fail(node,`Missing '${symbol}' export in ${options.spec}`);
      const args=[type,props,keySlot];
      if (options.dev) {
        const file=node.getSourceFile(),pos=file.getLineAndCharacterOfPosition(node.getStart(file));
        args.push(`V::Bool(${children.length>1})`,
          `cx.object(&[("fileName",${literal(this.graph.relative(file.fileName))}),("lineNumber",${number(pos.line+1)}),("columnNumber",${number(pos.character+1)})])`,
          scope.resolve('this')?`cx.read(${scope.resolve('this')})`:'V::Undefined');
      }
      return code+`cx.call(cx.get(${ns},${quote(symbol)})?,V::Undefined,&[${args}])?}`;
    }
    return code+`cx.component(${type},${props})}`;
  }
  list(items,scope) {
    if (!items.some(n=>ts.isSpreadElement(n))) return `vec![${items.map(n=>ts.isOmittedExpression(n)?'V::Undefined':this.expr(n,scope))}]`;
    const list=this.uid('items');
    return `{let mut ${list}=Vec::new();${items.map(n=>ts.isSpreadElement(n)?
      `${list}.extend(cx.values(${this.expr(n.expression,scope)})?);`:
      `${list}.push(${ts.isOmittedExpression(n)?'V::Undefined':this.expr(n,scope)});`).join('\n')}${list}}`;
  }
  object(node,scope) {
    const obj=this.uid('object');
    let out=`{let ${obj}=cx.object(&[]);\n`;
    for (const p of node.properties) {
      if (ts.isSpreadAssignment(p)) {
        out+=`cx.spread(${obj},${this.expr(p.expression,scope)},&[])?;\n`; continue;
      }
      let value;
      if (ts.isShorthandPropertyAssignment(p)) value=this.identifier(p.name,scope);
      else if (ts.isPropertyAssignment(p)) value=this.expr(p.initializer,scope,textOf(p.name));
      else if (ts.isMethodDeclaration(p)) value=this.closure(p,scope);
      else this.fail(p);
      out+=`cx.set(${obj},${this.property(p.name,scope)},${value})?;\n`;
    }
    return out+`${obj}}`;
  }
  location(node,scope) {
    node=peel(node);
    if (ts.isIdentifier(node)) {
      const id=scope.resolve(node.text);
      if (!id || this.constants?.has(id)) this.fail(node,`Cannot assign to '${node.text}'`);
      return {init:'',read:`cx.read(${id})`,write:v=>`cx.write(${id},${v})`};
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const target=this.uid('target'),key=this.uid('key');
      const init=`let ${target}=${this.expr(node.expression,scope)};let ${key}=${
        ts.isPropertyAccessExpression(node)?quote(node.name.text)+'.to_owned()':`cx.text(${this.expr(node.argumentExpression,scope)})`};`;
      return {init,read:`cx.get(${target},&${key})?`,write:v=>`cx.set(${target},&${key},${v})?`,
        drop:`cx.delete(${target},&${key})?`};
    }
    this.fail(node,'Expected an assignment target');
  }
  operation(node,op,x,y) {
    if (op==='&&' || op==='||' || op==='??') {
      const take=op==='??'?'lhs.nullish()':(op==='||'?'!':'')+'cx.truth(lhs)';
      return `{let lhs=${x};if ${take}{${y}}else{lhs}}`;
    }
    const operation={
      '+':'cx.add(lhs,rhs)',
      '-':'V::Num(cx.number(lhs)-cx.number(rhs))', '*':'V::Num(cx.number(lhs)*cx.number(rhs))',
      '/':'V::Num(cx.number(lhs)/cx.number(rhs))', '%':'V::Num(cx.number(lhs)%cx.number(rhs))',
      '**':'V::Num(cx.number(lhs).powf(cx.number(rhs)))',
      'instanceof':'cx.instance_of(lhs,rhs)?',
      '===':'V::Bool(cx.equal(lhs,rhs))','!==':'V::Bool(!cx.equal(lhs,rhs))',
      '==':'V::Bool(cx.loose_equal(lhs,rhs))','!=':'V::Bool(!cx.loose_equal(lhs,rhs))',
      '<':'V::Bool(cx.compare(lhs,rhs,false))','<=':'V::Bool(cx.compare(lhs,rhs,true))',
      '>':'V::Bool(cx.compare(rhs,lhs,false))','>=':'V::Bool(cx.compare(rhs,lhs,true))',
      '&':'V::Num((cx.i32(lhs)&cx.i32(rhs)) as f64)','|':'V::Num((cx.i32(lhs)|cx.i32(rhs)) as f64)',
      '^':'V::Num((cx.i32(lhs)^cx.i32(rhs)) as f64)',
      '>>>':'V::Num((cx.i32(lhs) as u32).wrapping_shr(cx.i32(rhs) as u32) as f64)',
      '>>':'V::Num(cx.i32(lhs).wrapping_shr(cx.i32(rhs) as u32) as f64)',
      '<<':'V::Num(cx.i32(lhs).wrapping_shl(cx.i32(rhs) as u32) as f64)',
      'in':'V::Bool(cx.has(rhs,&cx.text(lhs)))', ',':'rhs',
    }[op];
    if (!operation) this.fail(node,`Unsupported native operator ${op}`);
    return `{let lhs=${x};let rhs=${y};${operation}}`;
  }
  expr(input,scope,hint) {
    const rust=this.expression(input,scope,hint);
    // Both the receiver and earlier operands can survive an await, even if
    // a later handler replaces or removes them in the original collection.
    return scope.fn?.async?`cx.retain_local(${rust})`:rust;
  }
  expression(input,scope,hint) {
    const node=peel(input);
    if(ts.isAwaitExpression(node)){
      if(!scope.fn?.async)this.fail(node,'await requires a native async function body');
      return `cx.suspend(${this.expr(node.expression,scope)}).await?`;
    }
    const expr=n=>this.expr(n,scope);
    if (ts.isIdentifier(node)) return this.identifier(node,scope);
    if (ts.isStringLiteralLike(node)) return literal(node.text);
    if (ts.isNumericLiteral(node)) return number(Number(node.text));
    if (node.kind===K.ThisKeyword) {
      const id=scope.resolve('this');
      return id?`cx.read(${id})`:'V::Undefined';
    }
    if (node.kind===K.TrueKeyword || node.kind===K.FalseKeyword) return `V::Bool(${node.kind===K.TrueKeyword})`;
    if (node.kind===K.NullKeyword) return 'V::Null';
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return this.jsx(node,scope);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return this.closure(node,scope,hint);
    if (ts.isClassExpression(node)) return this.classComponent(node,scope,hint);
    if (ts.isObjectLiteralExpression(node)) return this.object(node,scope);
    if (ts.isArrayLiteralExpression(node)) return `cx.array(${this.list(node.elements,scope)})`;
    if (ts.isTemplateExpression(node)) {
      const out=this.uid('text');
      return `{let mut ${out}=${quote(node.head.text)}.to_owned();${node.templateSpans.map(span=>
        `${out}.push_str(&cx.text(${expr(span.expression)}));${out}.push_str(${quote(span.literal.text)});`).join('\n')}cx.string(${out})}`;
    }
    if (ts.isConditionalExpression(node))
      return `if cx.truth(${expr(node.condition)}){${expr(node.whenTrue)}}else{${expr(node.whenFalse)}}`;
    if (ts.isBinaryExpression(node)) {
      const op=node.operatorToken.getText();
      if (node.operatorToken.kind>=K.FirstAssignment && node.operatorToken.kind<=K.LastAssignment) {
        const target=this.location(node.left,scope);
        const rhs=expr(node.right);
        if (op==='=') return `{${target.init}${target.write(rhs)}}`;
        if (['&&=','||=','??='].includes(op)) return `{${target.init}${this.operation(node,op.slice(0,-1),target.read,target.write(rhs))}}`;
        return `{${target.init}${target.write(this.operation(node,op.slice(0,-1),target.read,rhs))}}`;
      }
      return this.operation(node,op,expr(node.left),expr(node.right));
    }
    if (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) {
      if ([K.PlusPlusToken,K.MinusMinusToken].includes(node.operator)) {
        const l=this.location(node.operand,scope);
        const next=`V::Num(old${node.operator===K.PlusPlusToken?'+':'-'}1.)`;
        return `{${l.init}let old=cx.number(${l.read});let next=${l.write(next)};${ts.isPostfixUnaryExpression(node)?'V::Num(old)':'next'}}`;
      }
      const v=expr(node.operand);
      switch(node.operator) {
        case K.ExclamationToken:return `V::Bool(!cx.truth(${v}))`;
        case K.PlusToken:return `V::Num(cx.number(${v}))`;
        case K.MinusToken:return `V::Num(-cx.number(${v}))`;
        case K.TildeToken:return `V::Num((!cx.i32(${v})) as f64)`;
      }
    }
    if (ts.isTypeOfExpression(node)) return `V::Lit(cx.ty(${expr(node.expression)}))`;
    if (ts.isVoidExpression(node)) return `{let _=${expr(node.expression)};V::Undefined}`;
    if (ts.isDeleteExpression(node)) {
      const l=this.location(node.expression,scope);
      if (!l.drop) this.fail(node);
      return `{${l.init}${l.drop}}`;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee=peel(node.expression);
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
          callee.expression.text==='document' && !scope.resolve('document')) {
        const arg=node.arguments?.[0], name=callee.name.text;
        if (scope.fn || !arg || !ts.isStringLiteralLike(arg) || node.arguments.length!==1 ||
            !['getElementById','querySelector'].includes(name))
          this.fail(node,'Only a top-level lookup of a static mount point is supported');
        const id=name==='querySelector'?arg.text.slice(1):arg.text;
        if (!id || name==='querySelector' && !/^#[\w-]+$/.test(arg.text))
          this.fail(node,'The native root selector must be an id');
        if (this.graph.containerId && this.graph.containerId!==id)
          this.fail(node,'Mount one document root per native view');
        this.graph.containerId=id;
        return `cx.container(${quote(id)})?`;
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(callee) && callee.text==='Promise' && !scope.resolve('Promise'))
        return `cx.new_promise(arg(&${this.list(node.arguments??[],scope)},0))?`;
      if (ts.isNewExpression(node) && ts.isIdentifier(callee) && ['Map','Set'].includes(callee.text) && !scope.resolve(callee.text))
        return `cx.new_collection(${quote(callee.text)},&${this.list(node.arguments??[],scope)})?`;
      if (ts.isNewExpression(node) && (!ts.isIdentifier(callee) || !['Error','TypeError','RangeError','AggregateError','Array','Object'].includes(callee.text)))
        this.fail(node,'This constructor does not have a native implementation');
      const args=this.list(node.arguments??[],scope);
      if (ts.isElementAccessExpression(callee) || ts.isPropertyAccessExpression(callee)) {
        const base=this.uid('receiver');
        const key=ts.isElementAccessExpression(callee)?`&cx.text(${expr(callee.argumentExpression)})`:quote(callee.name.text);
        let call=`cx.method(${base},${key},&${args})?`;
        if (node.questionDotToken) call=`if cx.get(${base},${key})?.nullish(){V::Undefined}else{${call}}`;
        if (callee.flags&ts.NodeFlags.OptionalChain) call=`if ${base}.nullish(){V::Undefined}else{${call}}`;
        return `{let ${base}=${expr(callee.expression)};${call}}`;
      }
      const target=this.uid('function');
      const call=`cx.call(${target},V::Undefined,&${args})?`;
      return `{let ${target}=${expr(callee)};${node.questionDotToken?`if ${target}.nullish(){V::Undefined}else{${call}}`:call}}`;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base=this.uid('base');
      const key=ts.isPropertyAccessExpression(node)?quote(node.name.text):`&cx.text(${expr(node.argumentExpression)})`;
      const read=`cx.get(${base},${key})?`;
      return `{let ${base}=${expr(node.expression)};${node.flags & ts.NodeFlags.OptionalChain?`if ${base}.nullish(){V::Undefined}else{${read}}`:read}}`;
    }
    this.fail(node);
  }
  declarations(list,scope) {
    let out='';
    for (const decl of list.declarations) for (const k of bindings(decl.name))
      out+=this.declare(scope,k,!(list.flags&ts.NodeFlags.Const));
    return out;
  }
  variables(list,scope) {
    return list.declarations.map(d=>d.initializer?this.bind(d.name,this.expr(d.initializer,scope,d.name.getText()),scope):'').join('');
  }
  branch(n,scope) { return `{${this.stmt(n,new Scope(scope))}}`; }
  control(parent,kind,label) {
    const child=new Scope(parent);
    child.control={outer:parent.control,kind,label,id:this.uid(kind),guard:parent.guard};
    return child;
  }
  jump(scope,to,kind) {
    if (scope.guard===to.guard) return `${kind} '${to.id};\n`;
    const id=(this.counter++)+2;
    scope.guard.push({id,to,kind});
    return `return Ok((${id},V::Undefined));\n`;
  }
  returned(scope,value) {
    return scope.guard?`return Ok((1,${value}));\n`:`return Ok(${value});\n`;
  }
  // A Rust closure catches errors from calls and property access as well
  // as explicit throws. Preserve non-local exits through each finally block.
  tryStatement(node,outer) {
    const guard=[];
    const result=this.uid('completion');
    const protectedBlock=(block,clause)=>{
      const scope=new Scope(outer);
      scope.guard=guard;
      let init='';
      if (clause) {
        const binding=clause.variableDeclaration?.name;
        const val=this.uid('caught');
        init=`let ${val}=cx.catch(reason)?;\n`;
        if (binding) {
          for (const name of bindings(binding)) init+=this.declare(scope,name);
          init+=this.bind(binding,val,scope);
        }
      }
      const code=this.statements(block.statements,scope);
      if(scope.fn?.async)
        return `async {\n${init}${code}Result::<(u32,V)>::Ok((0,V::Undefined))\n}.await`;
      return `(||->Result<(u32,V)>{\n${init}${code}Ok((0,V::Undefined))\n})()`;
    };
    let code=`{let mut ${result}=${protectedBlock(node.tryBlock)};\n`;
    if (node.catchClause) {
      code+=`if let Err(reason)=${result} { ${result}=${protectedBlock(node.catchClause.block,node.catchClause)}; }\n`;
    }
    if (node.finallyBlock) {
      if(outer.fn?.async) code+=`cx.retain_completion(&${result});\n`;
      code+=`let cleanup=${protectedBlock(node.finallyBlock)};\nif !matches!(cleanup,Ok((0,_))){${result}=cleanup;}\n`;
    }
    code+=`match ${result}? { (0,_)=>(), (1,value)=>{${this.returned(outer,'value')}},\n`;
    for (const {id,to,kind} of guard) code+=`(${id},_)=>{${this.jump(outer,to,kind)}},\n`;
    return code+' _=>unreachable!()}}\n';
  }
  stmt(n,scope,label) {
    const out=this.statement(n,scope,label);
    return scope.fn?.async?`{let _mark=cx.scope_mark();${out}}\n`:out;
  }
  statement(n,scope,label) {
    const expr=n=>this.expr(n,scope);
    if (ts.isBlock(n)) return `{${this.statements(n.statements,new Scope(scope))}}\n`;
    if (ts.isVariableStatement(n)) return this.variables(n.declarationList,scope);
    if (ts.isReturnStatement(n)) return this.returned(scope,n.expression?expr(n.expression):'V::Undefined');
    if (ts.isTryStatement(n)) return this.tryStatement(n,scope);
    if (ts.isExpressionStatement(n)) return `let _=${expr(n.expression)};\n`;
    if (ts.isIfStatement(n)) return `if cx.truth(${expr(n.expression)})${this.branch(n.thenStatement,scope)}${n.elseStatement?'else'+this.branch(n.elseStatement,scope):''}\n`;
    if (ts.isThrowStatement(n)) return `return Err(cx.raise(${expr(n.expression)}));\n`;
    if (ts.isEmptyStatement(n)) return '';
    if (ts.isLabeledStatement(n)) {
      if (ts.isIterationStatement(n.statement,false) || ts.isSwitchStatement(n.statement))
        return this.stmt(n.statement,scope,n.label.text);
      const child=this.control(scope,'block',n.label.text);
      return `'${child.control.id}: {${this.stmt(n.statement,child)}}\n`;
    }
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) {
      const again=ts.isContinueStatement(n);
      for (let to=scope.control; to; to=to.outer) {
        if (n.label ? to.label!==n.label.text : to.kind==='block') continue;
        if (again && to.kind!=='loop') continue;
        return this.jump(scope,to,again?'continue':'break');
      }
      this.fail(n,'Invalid loop or label target');
    }
    if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
      const iter=this.uid('item'),inner=this.control(scope,'loop',label);
      const decl=n.initializer;
      if (n.awaitModifier && !scope.fn?.async || !ts.isVariableDeclarationList(decl)) this.fail(n);
      const init=this.declarations(decl,inner);
      const source=ts.isForOfStatement(n)?`cx.iter(${expr(n.expression)})?`:`cx.entries(${expr(n.expression)}).into_iter().map(|(k,_)|cx.string(k))`;
      const value=n.awaitModifier?`cx.suspend(${iter}).await?`:iter;
      const mark=scope.fn?.async?'let _item=cx.scope_mark();':'';
      return `'${inner.control.id}: for ${iter} in ${source}{cx.tick()?;${mark}${init}${this.bind(decl.declarations[0].name,value,inner)}${this.branch(n.statement,inner)}}\n`;
    }
    if (ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) {
      const inner=this.control(scope,'loop',label),first=this.uid('first');
      let init='',test='true',step='',copy='';
      if (ts.isForStatement(n)) {
        if (n.initializer && ts.isVariableDeclarationList(n.initializer)) {
          init=this.declarations(n.initializer,inner)+this.variables(n.initializer,inner);
          if (n.initializer.flags&ts.NodeFlags.Let) {
            for (const id of inner.names.values()) {
              init=init.replace(`let ${id}=`,`let mut ${id}=`);
              copy+=`{let v=cx.read(${id});${id}=cx.binding();cx.write(${id},v);}`;
            }
          }
        } else if (n.initializer) init=`let _=${this.expr(n.initializer,inner)};`;
        test=n.condition?`cx.truth(${this.expr(n.condition,inner)})`:'true';
        if (n.incrementor) step=`let _=${this.expr(n.incrementor,inner)};`;
      } else test=`cx.truth(${this.expr(n.expression,inner)})`;
      if (ts.isDoStatement(n)) test=`${first} || ${test}`;
      return `{${init}let mut ${first}=true;'${inner.control.id}: loop{cx.tick()?;if !${first}{${copy}${step}}if !(${test}){break}${first}=false;${this.branch(n.statement,inner)}}}\n`;
    }
    if (ts.isSwitchStatement(n)) {
      const check=this.uid('switch'),index=this.uid('case');
      const clauses=n.caseBlock.clauses, d=clauses.findIndex(c=>ts.isDefaultClause(c));
      const cases=clauses.map((c,i)=>ts.isCaseClause(c)?`if cx.equal(${check},${expr(c.expression)}){${i}}else `:'').join('');
      const inner=this.control(scope,'switch',label);
      const code=clauses.map((c,i)=>`if ${index}<=${i}{${this.statements(c.statements,new Scope(inner))}}`).join('\n');
      return `{let ${check}=${expr(n.expression)};let ${index}=${cases}{${d===-1?clauses.length:d}};'${inner.control.id}: loop{${code}break;}}\n`;
    }
    if (ts.isEnumDeclaration(n)) {
      const id=scope.resolve(n.name.text);
      let code=`cx.write(${id},cx.object(&[]));`,next=0;
      for (const m of n.members) {
        const name=textOf(m.name);
        let value;
        if (m.initializer) {
          value=expr(m.initializer);
          next=ts.isNumericLiteral(m.initializer)?Number(m.initializer.text)+1:undefined;
        } else if (next===undefined) this.fail(m,'Expected a value after a computed enum member');
        else value=number(next++);
        code+=`{let v=${value};cx.set(cx.read(${id}),${quote(name)},v)?;if matches!(v,V::Num(_)){cx.set(cx.read(${id}),&cx.text(v),${literal(name)})?;}}`;
      }
      return code;
    }
    this.fail(n);
  }
  statements(nodes,scope,hooks={}) {
    let decl='',init='',out='';
    for (const n of nodes) {
      if (typeOnly(n)) continue;
      if (ts.isImportDeclaration(n)) decl+=hooks.imports(n,scope);
      if (ts.isVariableStatement(n)) decl+=this.declarations(n.declarationList,scope);
      if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isEnumDeclaration(n))
        decl+=this.declare(scope,n.name?.text??'default',false);
    }
    for (const n of nodes) {
      if (typeOnly(n) || ts.isImportDeclaration(n)) continue;
      if (ts.isFunctionDeclaration(n)) {
        const name=n.name?.text??'default';
        init+=`cx.write(${scope.resolve(name)},${this.closure(n,scope,name)});\n`;
        if (modifier(n,K.ExportKeyword)) hooks.export(isDefault(n)?'default':name,scope.resolve(name));
      } else if (ts.isClassDeclaration(n)) {
        const name=n.name?.text??'default';
        out+=`cx.write(${scope.resolve(name)},${this.classComponent(n,scope,name)});\n`;
        if (modifier(n,K.ExportKeyword)) hooks.export(isDefault(n)?'default':name,scope.resolve(name));
      } else if (ts.isExportAssignment(n)) {
        if (n.isExportEquals) this.fail(n);
        const alias=this.uid('default');
        out+=`let ${alias}=cx.binding();cx.write(${alias},${this.expr(n.expression,scope,'default')});\n`;
        hooks.export('default',alias);
      } else if (ts.isExportDeclaration(n)) {
        if (!n.isTypeOnly) hooks.reexport(n,scope);
      } else {
        out+=this.stmt(n,scope);
        if (modifier(n,K.ExportKeyword)) {
          const names=ts.isEnumDeclaration(n)?[n.name.text]:n.declarationList.declarations.flatMap(d=>bindings(d.name));
          for (const name of names) hooks.export(name,scope.resolve(name));
        }
      }
    }
    return decl+init+out;
  }
  module(nodes,hooks) {
    const scope=new Scope(null);
    scope.jsx=hooks.jsx;
    const init=scope.jsx?.runtime?
      this.declare(scope,'#jsx',false)+`cx.write(${scope.resolve('#jsx')},${scope.jsx.runtime});\n`:'';
    return init+this.statements(nodes,scope,hooks);
  }
}
