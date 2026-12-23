// Fixed shape or variable-length homogeneous lists. No dynamic property lookup or calls
// to user-defined iterators. A caller enables this domain with an explicit
// signature, e.g. number[3] or number[3][2] (two three-component vectors).
import {ts} from '@ink/web-syntax';
import {bindFields,recordDefault} from './records.mjs';
import {arrayFrom,pureCallback} from './array-from.mjs';

const MAX_WIDTH=4096;
export function vectorShape(type){
  if(typeof type!=='string')return;
  if(type.endsWith('[]')&&type.length>2)return {element:type.slice(0,-2),length:null};
  const match=/^(.+)\[(0|[1-9]\d*)\]$/.exec(type);
  if(!match||Number(match[2])>MAX_WIDTH)return;
  return {element:match[1],length:Number(match[2])};
}
export function vectorInkType(type,inkType){
  const shape=vectorShape(type);
  if(!shape)return;
  const element=inkType(shape.element);
  return element?'List<'+element+'>':undefined;
}
const number=code=>({type:'number',code});
const numeric=i=>number('f64_from_u32('+i+')');
const shapeOf=(element,length)=>element+'['+(length??'')+']';
function get(source,key,at,fail,inkType){
  const shape=vectorShape(source.type);
  if(!shape)fail(at,'Expected a fixed-shape array for indexing');
  if((key.limit===null||shape.length===null)?key.owner!==source.code:key.limit>shape.length)fail(at,'Array index is outside the reviewed shape');
  const {element:type}=shape;
  if(source.slots&&key.index!==undefined)return {type,code:source.slots[key.index]};
  if(type==='number'||type==='boolean'){
    const read=type==='number'?'atNumber':'atBoolean';
    return {type,code:'vectors.'+read+'('+source.code+','+key.code+')'};
  }
  if(type==='string')return {type,code:'('+source.code+').at_or('+key.code+',"")'};
  const fallback=recordDefault(type,inkType);
  if(!fallback)fail(at,'Expected a fixed-shape primitive, record or nested array');
  return {type,code:'('+source.code+').at_or('+key.code+','+fallback+')'};
}
function constant(i){return {code:String(i),limit:i+1,index:i};}

export function bindingNames(pattern,fail){
  if(ts.isIdentifier(pattern))return [pattern.text];
  if(!ts.isArrayBindingPattern(pattern)&&!ts.isObjectBindingPattern(pattern))
    fail(pattern,'Expected a record, array or identifier binding');
  const names=[];
  for(const match of pattern.elements){
    if(ts.isOmittedExpression(match))continue;
    if(match.dotDotDotToken||match.initializer)fail(match,'Array rest/default bindings require general JavaScript semantics');
    names.push(...bindingNames(match.name,fail));
  }
  return names;
}

export function bindPattern(pattern,value,env,fail,inkType){
  if(ts.isObjectBindingPattern(pattern))return bindFields(pattern,value,env,fail,(p,v,e,f)=>bindPattern(p,v,e,f,inkType));
  if(ts.isIdentifier(pattern)){
    env.set(pattern.text,value);
    return;
  }
  if(!ts.isArrayBindingPattern(pattern))fail(pattern,'Expected an array or identifier binding');
  const shape=vectorShape(value.type);
  if(!shape||shape.length===null||shape.length<pattern.elements.length)fail(pattern,'Array binding needs a compatible fixed shape');
  for(const [i,match] of pattern.elements.entries()){
    if(ts.isOmittedExpression(match))continue;
    if(match.dotDotDotToken||match.initializer)fail(match,'Array rest/default bindings require general JavaScript semantics');
    bindPattern(match.name,get(value,constant(i),match,fail,inkType),env,fail,inkType);
  }
}

function literalIndex(node){
  if(!node)return;
  if(ts.isParenthesizedExpression(node))return literalIndex(node.expression);
  if(ts.isNumericLiteral(node)&&Number.isSafeInteger(+node.text))return +node.text;
  if(ts.isPrefixUnaryExpression(node)&&node.operator===ts.SyntaxKind.MinusToken){
    const n=literalIndex(node.operand);
    if(n!==undefined)return -n;
  }
}
function subscript(index,env,{expression,fail}){
  const n=literalIndex(index);
  if(n!==undefined&&n>=0)return constant(n);
  const known=expression(index,env).ordinal;
  if(known)return known;
  fail(index,'Dynamic array index has no proven bounds');
}
function join(parts,where,fail){
  const type=vectorShape(parts[0].type).element;
  let size=0;
  for(const part of parts){
    const shape=vectorShape(part.type);
    if(shape?.element!==type)fail(where,'Concatenation changes the element shape');
    size=size===null||shape.length===null?null:size+shape.length;
  }
  if(size>MAX_WIDTH)fail(where,'Concatenation exceeds the fixed-shape limit');
  return {type:shapeOf(type,size),code:parts.map(v=>v.code).reduce((s,v)=>'('+s+').concat('+v+')')};
}
function literal(node,env,{expression,fail}){
  if(!node.elements.length)fail(node,'An empty array literal needs an explicit element type');
  if(node.elements.length>MAX_WIDTH)fail(node,'Array literal exceeds the fixed-shape limit');
  const parts=[],values=[];
  function flush(){
    if(!values.length)return;
    const type=values[0].type;
    if(values.some(v=>v.type!==type))fail(node,'All array elements must have the same type and shape');
    parts.push({type:shapeOf(type,values.length),code:'['+values.map(v=>v.code).join(',')+']'});
    values.length=0;
  }
  for(const entry of node.elements){
    if(ts.isOmittedExpression(entry))fail(entry,'Sparse array literals require holes');
    if(ts.isSpreadElement(entry)){
      flush();
      const value=expression(entry.expression,env);
      if(!vectorShape(value.type))fail(entry,'Only fixed-shape arrays can be spread');
      parts.push(value);
    }else values.push(expression(entry,env));
  }
  flush();
  return join(parts,node,fail);
}

function callback(fn,params,env,context){
  const {fail,expression}=context;
  if(!(ts.isArrowFunction(fn)||ts.isFunctionExpression(fn))||fn.asteriskToken||fn.name||
    fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)||fn.parameters.length>params.length)
    fail(fn,'Expected a synchronous array callback with known inputs');
  const local=new Map(env),names=new Set();
  for(const [i,p] of fn.parameters.entries()){
    if(p.initializer||p.dotDotDotToken)fail(p,'Array callback defaults/rest require general bindings');
    for(const key of bindingNames(p.name,fail)){
      if(names.has(key))fail(p,'Duplicate array callback binding');
      names.add(key);
    }
    bindPattern(p.name,params[i],local,fail,context.inkType);
  }
  if(!ts.isBlock(fn.body))return expression(fn.body,local);
  return pureCallback(fn.body.statements,local,{...context,bindPattern,bindingNames});
}
function iterate(source,op,args,env,context){
  const {binding,expression,fail,truth}=context;
  const shape=vectorShape(source.type),item={type:shape.element,code:binding()};
  const idx=binding(),index={...numeric(idx),ordinal:{code:idx,limit:shape.length,owner:source.code}};
  if(op==='reduce'){
    const initial=args.length===2?expression(args[1],env):get(source,constant(0),args[0],fail,context.inkType);
    const state={type:initial.type,code:binding()};
    const body=callback(args[0],[state,item],env,context);
    if(body.type!==initial.type)fail(args[0],'Array accumulator must have a stable shape');
    const items=args.length===2?source.code:'('+source.code+').drop(1)';
    return {type:body.type,code:'foldl('+items+','+initial.code+',fn('+item.code+')=>fn('+state.code+')=>'+body.code+')'};
  }
  if(op==='filter'){
    const body=callback(args[0],[item],env,context);
    return {type:shapeOf(item.type,null),code:'('+source.code+').filter(fn('+item.code+')=>'+truth(body)+')'};
  }
  const body=callback(args[0],[item,index,source],env,context);
  const result=op==='map'?body.code:truth(body);
  const mapped='('+source.code+').map_indexed(fn('+idx+')=>fn('+item.code+')=>'+result+')';
  if(op==='map')return {type:shapeOf(body.type,shape.length),code:mapped};
  const a=binding(),b=binding();
  return {type:'boolean',code:'foldl('+mapped+','+(op==='every')+',fn('+a+')=>fn('+b+')=>'+a+
    (op==='every'?' && ':' || ')+b+')'};
}
function arrayMethod(node,env,context){
  const {fail,expression}=context;
  const member=node.expression,op=member.name.text,args=node.arguments;
  if(!['map','every','some','reduce','slice','at','concat','filter','includes'].includes(op))return;
  const source=expression(member.expression,env);
  const shape=vectorShape(source.type);
  if(!shape)return;
  if(node.questionDotToken||member.questionDotToken)fail(node,'Optional calls require nullable types');
  if(op==='includes'&&args.length===1){
    const value=expression(args[0],env);
    if(!['number','boolean','string'].includes(value.type)||value.type!==shape.element)
      fail(node,'Only primitive values of the same element type can be searched');
    const x=context.binding(),hit=context.binding(),v=value.code;
    const nan=value.type==='number'?'||(is_nan('+x+')&&is_nan('+v+'))':'';
    return {type:'boolean',code:'foldl('+source.code+',false,fn('+x+')=>fn('+hit+')=>'+hit+'||'+x+'=='+v+nan+')'};
  }
  if(op==='concat'){
    const parts=args.map(arg=>{
      const value=expression(arg,env);
      if(vectorShape(value.type))return value;
      return {type:shapeOf(value.type,1),code:'['+value.code+']'};
    });
    return join([source,...parts],node,fail);
  }
  if(op==='slice'&&args.length<=2){
    if(shape.length===null){
      const [start=0,end]=args.map(a=>{
        const k=literalIndex(a);
        if(!(k>=0&&k<=0xffffffff))fail(a,'Dynamic slice bounds must be unsigned literals');
        return k;
      });
      return {type:source.type,code:'('+source.code+').drop('+start+')'+(end==null?'':'.take('+Math.max(0,end-start)+')')};
    }
    const offset=(node,fallback)=>{
      if(!node)return fallback;
      const i=literalIndex(node);
      if(i===undefined)fail(node,'Slice size must be statically known');
      return i<0?Math.max(0,shape.length+i):Math.min(i,shape.length);
    };
    const start=offset(args[0],0),end=offset(args[1],shape.length),size=Math.max(0,end-start);
    return {type:shapeOf(shape.element,size),code:'('+source.code+').drop('+start+').take('+size+')'};
  }
  if(op==='at'&&args.length===1){
    const i=literalIndex(args[0]);
    if(i!==undefined&&i<0){
      if(i < -shape.length)fail(node,'Negative array index outside shape');
      return get(source,constant(shape.length+i),node,fail,context.inkType);
    }
    return get(source,subscript(args[0],env,context),node,fail,context.inkType);
  }
  if(args.length===1||op==='reduce'&&args.length===2){
    if(['map','every','some','reduce','filter'].includes(op))return iterate(source,op,args,env,context);
  }
  fail(node,'Unsupported array method arguments');
}

export function vectorExpression(node,env,context){
  const {expression,fail}=context;
  if(ts.isElementAccessExpression(node)){
    if(node.questionDotToken)fail(node,'Optional indexing needs nullable values');
    const object=expression(node.expression,env);
    if(!vectorShape(object.type))return;
    return get(object,subscript(node.argumentExpression,env,context),node,fail,context.inkType);
  }
  if(ts.isPropertyAccessExpression(node)&&node.name.text==='length'){
    if(node.questionDotToken)fail(node,'Optional length needs nullable values');
    const value=expression(node.expression,env),shape=vectorShape(value.type);
    if(shape)return numeric(shape.length===null?'length('+value.code+')':shape.length);
    return;
  }
  if(ts.isArrayLiteralExpression(node))return literal(node,env,context);
  if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
    const from=arrayFrom(node,env,{...context,callback});
    if(from)return from;
    return arrayMethod(node,env,context);
  }
}

function mergeShape(a,b){
  if(!a)return b;
  if(!b)return a;
  return {width:Math.max(a.width,b.width),item:mergeShape(a.item,b.item)};
}
function patternShape(pattern){
  if(!ts.isArrayBindingPattern(pattern))return;
  let item;
  for(const element of pattern.elements){
    if(ts.isBindingElement(element))item=mergeShape(item,patternShape(element.name));
  }
  return {width:pattern.elements.length,item};
}
function typeOf(shape,probeWidth){
  if(!shape)return 'number';
  return shapeOf(typeOf(shape.item,probeWidth),shape.width||probeWidth);
}

// A candidate's shape is a hypothesis, never a reviewed API contract. Fill
// unbounded iterator-only probes with the requested test width, then replay
// each emitted function against the same unmodified JavaScript expression.
export function inferVectorTypes(fn,{probeWidth=3}={}){
  const shapes=fn.parameters.map(p=>patternShape(p.name));
  const names=new Map();
  for(const [i,p] of fn.parameters.entries())if(ts.isIdentifier(p.name))names.set(p.name.text,i);
  function add(node,shape){
    while(ts.isElementAccessExpression(node)){
      const n=literalIndex(node.argumentExpression);
      if(!(n>=0&&n<MAX_WIDTH))return;
      shape={width:n+1,item:shape};
      node=node.expression;
    }
    if(ts.isIdentifier(node)&&names.has(node.text)){
      const i=names.get(node.text);
      shapes[i]=mergeShape(shapes[i],shape);
    }
  }
  function visit(node){
    if(ts.isElementAccessExpression(node))add(node);
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
      const {name,expression}=node.expression;
      if(['map','every','some','reduce','slice','at','concat','filter','includes'].includes(name.text)){
        const callback=node.arguments[0];
        const bound=callback&&(ts.isArrowFunction(callback)||ts.isFunctionExpression(callback))
          ?callback.parameters[name.text==='reduce'?1:0]?.name:undefined;
        add(expression,{width:0,item:bound?patternShape(bound):undefined});
      }
    }
    if(ts.isPropertyAccessExpression(node)&&node.name.text==='length')add(node.expression,{width:0});
    if(ts.isSpreadElement(node))add(node.expression,{width:0});
    ts.forEachChild(node,visit);
  }
  if(fn.body)visit(fn.body);
  return shapes.map(s=>typeOf(s,probeWidth));
}

// Parse the exact reference source, preserving the AST's parent links and
// source offsets. Object methods have no function keyword in .toString().
export function extractFunction(fn,name='kernel'){
  if(typeof fn!=='function')throw new TypeError('Expected a function at '+name);
  const text=Function.prototype.toString.call(fn);
  const parse=src=>ts.createSourceFile(name+'.js',src,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const file=parse('('+text+')');
  if(!file.parseDiagnostics.length&&file.statements.length===1){
    const op=file.statements[0].expression?.expression;
    if(op&&(ts.isArrowFunction(op)||ts.isFunctionExpression(op)))return op;
  }
  const method=parse('({'+text+'})');
  if(!method.parseDiagnostics.length&&method.statements.length===1){
    const props=method.statements[0].expression?.expression?.properties;
    if(props?.length===1&&ts.isMethodDeclaration(props[0])&&!ts.isComputedPropertyName(props[0].name))return props[0];
  }
  throw new SyntaxError('Cannot extract a standalone JavaScript function at '+name);
}
