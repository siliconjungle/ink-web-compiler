// Only closed, effect-free array callbacks can be specialized. Array.from
// with an array-like object passes undefined as its first argument. Never
// treat the synthetic buffer's zero as an observable JS value.
import {ts} from '@ink/web-syntax';
import {bindingAt} from './bindings.mjs';

const MAX_WIDTH=4096;
function shape(type){
  const match=typeof type==='string'&&/^(.+)\[(0|[1-9]\d*|)\]$/.exec(type);
  if(!match)return;
  return {item:match[1],width:match[2]===''?null:+match[2]};
}
function unwrap(node){
  while(ts.isParenthesizedExpression(node))node=node.expression;
  return node;
}
const global=(node,key,env)=>ts.isIdentifier(node)&&node.text===key&&!env.has(key)&&bindingAt(node)===undefined;
function literal(node){
  node=unwrap(node);
  if(ts.isNumericLiteral(node))return Number(node.text);
  if(ts.isPrefixUnaryExpression(node)&&[ts.SyntaxKind.MinusToken,ts.SyntaxKind.PlusToken].includes(node.operator)){
    const value=literal(node.operand);
    if(value!==undefined)return node.operator===ts.SyntaxKind.MinusToken?-value:value;
  }
}
// Prove bounds on the original number before applying ToLength. For example,
// ceil(min(4096.1,n)) is unsafe even though the inner min truncates to 4096.
function bound(node,env){
  let budget=64;
  function visit(node){
    if(--budget<0)return {max:Infinity};
    node=unwrap(node);
    const value=literal(node);
    if(value!==undefined)return {max:value,fixed:value};
    if(ts.isIdentifier(node)&&!env.get(node.text)?.tdz){
      const binding=bindingAt(node);
      if(binding?.kind==='value'&&binding.expr.end<=node.getStart())return visit(binding.expr);
    }
    if(ts.isConditionalExpression(node))
      return {max:Math.max(visit(node.whenTrue).max,visit(node.whenFalse).max)};
    if(!ts.isCallExpression(node)||!ts.isPropertyAccessExpression(node.expression)||
       !global(node.expression.expression,'Math',env))return {max:Infinity};
    const method=node.expression.name.text,args=node.arguments;
    if(['min','max'].includes(method)&&args.length){
      let max=method==='min'?Infinity:-Infinity;
      for(const arg of args)max=Math[method](max,visit(arg).max);
      return {max};
    }
    if(['floor','trunc','round','ceil'].includes(method)&&args.length===1)
      return {max:Math[method](visit(args[0]).max)};
    return {max:Infinity};
  }
  return visit(node);
}

function lengthOf(object,env,{fail,expression,binding}){
  const field=object.properties[0];
  const short=field&&ts.isShorthandPropertyAssignment(field)&&!field.objectAssignmentInitializer;
  if(object.properties.length!==1||!field||!short&&!ts.isPropertyAssignment(field)||
    (!ts.isIdentifier(field.name)&&!ts.isStringLiteral(field.name))||field.name.text!=='length')
    fail(object,'Expected an array-like object with only an explicit length');
  const node=unwrap(short?field.name:field.initializer);
  if(ts.isPropertyAccessExpression(node)&&!node.questionDotToken&&node.name.text==='length'){
    const source=expression(node.expression,env),list=shape(source.type);
    if(!list)fail(node,'Length source requires a reviewed list');
    return {width:list.width,limit:list.width,owner:source.code,code:'length('+source.code+')'};
  }
  const proof=bound(node,env),limit=Math.max(0,Math.trunc(proof.max));
  if(!(limit<=MAX_WIDTH))fail(node,'Array.from length has no proven upper bound');
  // Validate the normal lexical capture even for a constant shorthand.
  const size=expression(node,env);
  if(size.type!=='number')fail(node,'Array.from expected a numeric length');
  if(proof.fixed!==undefined)return {width:limit,limit,code:String(limit)};
  const i=binding();
  // ToLength rounds toward zero; negative values and NaN produce zero.
  // The bound above excludes positive infinity and u32 overflow.
  const code='u32_from_f64(trunc('+size.code+')).fold(fn('+i+')=>'+i+',fn(unit)=>0)';
  return {width:null,limit,code};
}

export function arrayFrom(node,env,context){
  if(!ts.isCallExpression(node)||!ts.isPropertyAccessExpression(node.expression)||
    node.expression.name.text!=='from'||!global(node.expression.expression,'Array',env))return;
  const {callback,fail,binding,expression}=context,args=node.arguments;
  if(node.expression.questionDotToken||node.questionDotToken||!args.length||args.length>2)
    fail(node,'Array.from requires a source and optional pure callback');
  const source=unwrap(args[0]),idx=binding(),item=binding();
  let width,limit,owner,values,first;
  if(ts.isObjectLiteralExpression(source)){
    if(args.length!==2)fail(source,'Array-like holes cannot be materialized as Ink values');
    const size=lengthOf(source,env,context);
    width=size.width;
    limit=size.limit;
    owner=size.owner;
    first={tdz:true};
    values='buffer_fill('+size.code+',0f64).freeze()';
  }else{
    const input=expression(source,env),list=shape(input.type);
    if(!list)fail(source,'Array.from requires a reviewed list or length');
    width=list.width;
    limit=width;
    owner=input.code;
    values='('+input.code+')';
    first={type:list.item,code:item};
  }
  const index={type:'number',code:'f64_from_u32('+idx+')',ordinal:{code:idx,limit,owner}};
  const result=args.length===1?first:callback(args[1],[first,index],env,context);
  if(!result.type||!result.code)fail(node,'Array.from cannot expose an undefined element');
  // Reject nested synthetic expansions of unknown or unbounded total size.
  if(ts.isObjectLiteralExpression(source)){
    let size=limit;
    for(let list=shape(result.type);list;list=shape(list.item)){
      if(size===null||list.width===null||size*list.width>MAX_WIDTH)
        fail(node,'Nested Array.from exceeds the fixed-shape limit');
      size*=list.width;
    }
  }
  return {type:result.type+'['+(width??'')+']',
    code:values+'.map_indexed(fn('+idx+')=>fn('+item+')=>'+result.code+')'};
}

// A callback returns a single expression in generated Ink. Inline pure
// local bindings only after reserving their lexical names, which keeps a
// use before initialization from resolving to an outer capture.
export function pureCallback(statements,incoming,context){
  const {fail,expression,bindPattern,bindingNames,truth}=context;
  function sequence(steps,env){
    const reserved=new Set();
    for(const statement of steps){
      if(!ts.isVariableStatement(statement))continue;
      if(!(statement.declarationList.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const)))
        fail(statement,'Array callback var hoisting is unsupported');
      for(const declaration of statement.declarationList.declarations){
        if(!declaration.initializer)fail(declaration,'Array callback requires an initialized binding');
        for(const name of bindingNames(declaration.name,fail)){
          if(env.has(name))fail(declaration,'Duplicate or shadowed array callback binding '+name);
          reserved.add(name);
          env.set(name,{tdz:true});
        }
      }
    }
    for(const [i,statement] of steps.entries()){
      if(ts.isVariableStatement(statement)){
        for(const declaration of statement.declarationList.declarations){
          const value=expression(declaration.initializer,env);
          if(value.code?.length>65536)fail(declaration,'Array callback expansion exceeds the expression limit');
          bindPattern(declaration.name,value,env,fail);
        }
        continue;
      }
      if(ts.isReturnStatement(statement)&&statement.expression&&i===steps.length-1)
        return expression(statement.expression,env);
      if(ts.isIfStatement(statement)){
        const branch=s=>ts.isBlock(s)?s.statements:[s];
        const condition=expression(statement.expression,env);
        const yes=sequence(branch(statement.thenStatement),new Map(env));
        if(statement.elseStatement&&i+1!==steps.length)fail(statement,'Unreachable callback statements');
        const tail=new Map(env);
        if(!statement.elseStatement)for(const key of reserved)if(tail.get(key)?.tdz)tail.delete(key);
        const no=sequence(statement.elseStatement?branch(statement.elseStatement):steps.slice(i+1),tail);
        if(yes.type!==no.type)fail(statement,'Array callback branches return different types');
        return {type:yes.type,code:'(if '+truth(condition)+' {'+yes.code+'} else {'+no.code+'})'};
      }
      fail(statement,'Array callbacks only support pure bindings, guards and returns');
    }
    fail(steps[0],'Implicit callback return requires undefined');
  }
  return sequence(statements,new Map(incoming));
}
