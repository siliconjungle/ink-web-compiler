// Specialize a reviewed JS signature before scalar lowering. Optional
// parameters carry a separate presence bit so false, zero, -0 and NaN
// stay distinguishable from undefined. Default expressions execute in Ink.
import {ts} from '@ink/web-syntax';
import {bindingAt} from './bindings.mjs';

const primitive=new Set(['number','boolean','string']);
const forbidden=new Set(['__proto__','prototype','constructor']);
const plain=key=>/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)&&!forbidden.has(key);
const supported=node=>ts.isArrowFunction(node)||ts.isFunctionExpression(node)||ts.isFunctionDeclaration(node)||
  ts.isMethodDeclaration(node);

function access(node){
  const names=[];
  while(ts.isPropertyAccessExpression(node)&&!node.questionDotToken){
    names.unshift(node.name.text);
    node=node.expression;
  }
  if(ts.isIdentifier(node)&&names.length)return {root:node,path:names};
}
function unwrap(node){
  while(ts.isParenthesizedExpression(node))node=node.expression;
  return node;
}
const emptyObject=node=>ts.isObjectLiteralExpression(node)&&!node.properties.length;
const vectorField=type=>{
  const width=/^number\[([1-9][0-9]*)\]$/.exec(type);
  return width&&+width[1]<=4096;
};

// 'types' entries can be ordinary typed arguments, or a reviewed projection
// of a read-only argument into named primitive fields. Captures must name
// both the declaration expression and the complete list of permitted paths.
export function specializeParameters(fn,{types,captures={}}){
  const file=fn.getSourceFile();
  const fail=message=>{throw new SyntaxError(message+' in '+file.fileName+' at '+fn.getStart(file));};
  if(!supported(fn)||!fn.body||fn.asteriskToken||fn.modifiers?.some(m=>m.kind!==ts.SyntaxKind.ExportKeyword)||fn.parameters.length!==types.length||
     fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.dotDotDotToken))
    fail('Expected a synchronous function with simple typed arguments');
  let serial=0;
  function fresh(){
    let name;
    do{name='ink_binding_'+serial++;}while(file.text.includes(name));
    return name;
  }
  const input=new Map(),layout=[],names=[],slots=new Map(),changes=[],initializers=[];
  const writeEnd=new Map(),checks=[];
  function slot(key,entry,name=fresh()){
    if(slots.has(key))return slots.get(key);
    names.push(name);
    layout.push(entry);
    slots.set(key,name);
    return name;
  }
  function flag(param){
    if(!primitive.has(param.type))fail('Optional input must be a primitive');
    param.slot.optional=true;
    return slot('defined:'+param.index,{kind:'defined',index:param.index,type:'boolean'});
  }
  function fields(group){
    if(group===null||typeof group!=='object'||Array.isArray(group)||!Object.keys(group).length)
      fail('Expected explicit field types');
    for(const [key,type] of Object.entries(group)){
      if(!key.split('.').every(plain)||!(primitive.has(type)||vectorField(type)))fail('Invalid projected field '+key);
    }
    return group;
  }
  for(const [index,param] of fn.parameters.entries()){
    const name=param.name.text,type=types[index];
    if(!plain(name)||Object.hasOwn(captures,name)||input.has(name))fail('Duplicate or unsafe parameter '+name);
    const item={name,index,type};
    input.set(name,item);
    if(typeof type==='object'){
      if(param.initializer){
        if(!emptyObject(unwrap(param.initializer)))fail('Expected an empty options default');
        item.empty='undefined';
      }
      item.fields=fields(type);
    }else{
      const entry={kind:'argument',index,type};
      item.slot=entry;
      const arg=slot('value:'+index,entry,param.initializer?fresh():name);
      if(param.initializer){
        item.defaulted=true;
        initializers.push({name,arg,test:flag(item),node:param.initializer});
      }
    }
  }
  for(const [root,config] of Object.entries(captures)){
    if(!plain(root)||!config||typeof config.source!=='string'||!config.source.length)
      fail('Expected a reviewed immutable capture origin');
    fields(config.fields);
    for(const [property,lookup] of Object.entries(config.lookups??{})){
      if(!property.split('.').every(plain)||!lookup||input.get(lookup.key)?.type!=='string'||
         input.get(lookup.key).defaulted||lookup.fallback!==undefined&&typeof lookup.fallback!=='string'||
         !primitive.has(lookup.type))fail('Invalid capture lookup '+property);
    }
  }
  const patch=(node,text)=>changes.push({begin:node.getStart(file),end:node.end,text});
  const removed=new Set(),localCaptures=new Map();
  if(ts.isBlock(fn.body)){
    let prologue=true;
    for(const statement of fn.body.statements){
      // Normalize the idiom options = options || {}. Only strip a
      // leading assignment, before any code could observe its old value.
      if(prologue&&ts.isExpressionStatement(statement)){
        const expr=unwrap(statement.expression);
        if(ts.isBinaryExpression(expr)&&expr.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isIdentifier(expr.left)){
          const param=input.get(expr.left.text),rhs=unwrap(expr.right);
          if(param?.fields&&!param.empty&&ts.isBinaryExpression(rhs)&&rhs.operatorToken.kind===ts.SyntaxKind.BarBarToken&&
             ts.isIdentifier(rhs.left)&&rhs.left.text===param.name&&emptyObject(unwrap(rhs.right))){
            param.empty='falsy';
            removed.add(statement);
            patch(statement,'');
            continue;
          }
        }
      }
      prologue=false;
      if(!ts.isVariableStatement(statement)||!(statement.declarationList.flags&ts.NodeFlags.Const))continue;
      const [first,next]=statement.declarationList.declarations;
      if(!ts.isIdentifier(first.name)||!Object.hasOwn(captures,first.name.text))continue;
      const key=first.name.text,config=captures[key];
      if(!config.local||!first.initializer||first.initializer.getText(file)!==config.source||
         !access(first.initializer)||localCaptures.has(key))fail('Expected reviewed local capture '+key);
      localCaptures.set(key,first);
      if(next){
        removed.add(first);
        changes.push({begin:first.getStart(file),end:next.getStart(file),text:''});
      }else{
        removed.add(statement);
        patch(statement,'');
      }
    }
  }
  for(const [key,config] of Object.entries(captures))
    if(config.local&&!localCaptures.has(key))fail('Missing local capture '+key);
  function projected(node,use,presence=false){
    const {root,path}=use,key=root.text,property=path.join('.');
    const capture=Object.hasOwn(captures,key)?captures[key]:undefined;
    const param=input.get(key);
    if(!capture&&!param?.fields)return;
    if(ts.isCallExpression(node.parent)&&node.parent.expression===node)fail('Projected methods are not data');
    const allowed=capture?.fields??param.fields;
    if(!Object.hasOwn(allowed,property))fail('Unreviewed field '+key+'.'+property);
    if(capture){
      const declaration=bindingAt(root),alias=localCaptures.get(key);
      if(declaration?.kind!=='value'||declaration.expr.getText(file)!==capture.source||
         (alias&&(declaration.expr!==alias.initializer||node.getStart(file)<alias.end)))
        fail('Capture declaration changed for '+key);
    }
    const entry=capture?{kind:'capture',name:key}:{kind:'field',index:param.index};
    if(param?.empty)entry.empty=param.empty;
    if(presence)entry.presence=true;
    return slot((presence?'present:':'field:')+key+'.'+property,{...entry,path,type:presence?'boolean':allowed[property]});
  }
  function visit(node){
    if(removed.has(node))return;
    if(ts.isVariableDeclaration(node)||ts.isParameter(node)||ts.isBindingElement(node)||
       ts.isClassDeclaration(node)||ts.isFunctionDeclaration(node)||ts.isFunctionExpression(node)){
      if(node.name&&ts.isIdentifier(node.name)&&(input.has(node.name.text)||Object.hasOwn(captures,node.name.text)))
        fail('Shadowed parameter or capture '+node.name.text);
    }
    if(ts.isBinaryExpression(node)){
      const op=node.operatorToken.kind;
      if(op>=ts.SyntaxKind.FirstAssignment&&op<=ts.SyntaxKind.LastAssignment){
        if(!ts.isIdentifier(node.left))fail('Projected data cannot be modified');
        writeEnd.set(node.left.text,Math.min(node.end,writeEnd.get(node.left.text)??Infinity));
      }
      if(op===ts.SyntaxKind.EqualsEqualsEqualsToken||op===ts.SyntaxKind.ExclamationEqualsEqualsToken){
        for(const [left,right] of [[node.left,node.right],[node.right,node.left]]){
          const x=unwrap(left),u=unwrap(right);
          if(!ts.isIdentifier(u)||u.text!=='undefined'||bindingAt(u)!==undefined)continue;
          const field=access(x);
          if(field){
            const test=projected(x,field,true);
            if(test){
              patch(node,op===ts.SyntaxKind.EqualsEqualsEqualsToken?'(!'+test+')':'('+test+')');
              return;
            }
          }
          if(!ts.isIdentifier(x)||!input.has(x.text))continue;
          const item=input.get(x.text);
          if(item.defaulted)fail('Redundant undefined guard on a defaulted parameter');
          checks.push({name:x.text,start:node.getStart(file)});
          patch(node,op===ts.SyntaxKind.EqualsEqualsEqualsToken?'(!'+flag(item)+')':'('+flag(item)+')');
          return;
        }
      }
    }
    if(ts.isElementAccessExpression(node)&&!node.questionDotToken){
      const owner=access(node.expression),key=owner?.root.text,property=owner?.path.join('.');
      const capture=key&&Object.hasOwn(captures,key)?captures[key]:undefined;
      if(capture?.lookups&&Object.hasOwn(capture.lookups,property)){
        const lookup=capture.lookups[property],declaration=bindingAt(owner.root);
        if(capture.local||declaration?.kind!=='value'||declaration.expr.getText(file)!==capture.source||
           ts.isCallExpression(node.parent)&&node.parent.expression===node)
          fail('Invalid dynamic capture origin');
        let selector=unwrap(node.argumentExpression);
        if(lookup.fallback!==undefined){
          if(!ts.isBinaryExpression(selector)||selector.operatorToken.kind!==ts.SyntaxKind.BarBarToken||
             !ts.isStringLiteral(selector.right)||selector.right.text!==lookup.fallback)
            fail('Capture key fallback changed');
          selector=unwrap(selector.left);
        }
        if(!ts.isIdentifier(selector)||selector.text!==lookup.key||writeEnd.get(lookup.key)<=node.getStart(file))
          fail('Expected the original lookup argument');
        const choice={index:input.get(lookup.key).index};
        if(lookup.fallback!==undefined)choice.fallback=lookup.fallback;
        patch(node,slot('lookup:'+key+'.'+property,
          {kind:'capture',name:key,path:owner.path,selector:choice,type:lookup.type}));
        return;
      }
    }
    const use=access(node);
    if(use){
      const name=projected(node,use);
      if(name){
        patch(node,name);
        return;
      }
    }
    if(ts.isIdentifier(node)){
      const name=node.text,parent=node.parent;
      if((ts.isPropertyAccessExpression(parent)||ts.isPropertyAssignment(parent))&&parent.name===node)return;
      if(ts.isShorthandPropertyAssignment(parent)&&['NaN','Infinity'].includes(name))
        fail('Constant shorthand would rename an output field');
      if(input.get(name)?.fields||Object.hasOwn(captures,name))fail('Whole projected value or dynamic lookup '+name);
      if((name==='Infinity'||name==='NaN')&&bindingAt(node)===undefined){
        patch(node,slot('constant:'+name,{kind:'constant',name,type:'number'}));
        return;
      }
    }
    ts.forEachChild(node,visit);
  }
  for(const entry of initializers)visit(entry.node);
  visit(fn.body);
  changes.sort((a,b)=>a.begin-b.begin);
  for(const {name,start} of checks)if(writeEnd.get(name)<=start)fail('Undefined guard after local reassignment');
  function rewrite(node){
    let position=node.getStart(file),source='';
    for(const {begin,end,text} of changes){
      if(begin<position||end>node.end)continue;
      source+=file.text.slice(position,begin)+text;
      position=end;
    }
    return source+file.text.slice(position,node.end);
  }
  const defaults=initializers.map(v=>'let '+v.name+'='+v.test+'?'+v.arg+':('+rewrite(v.node)+');').join('\n');
  const body=ts.isBlock(fn.body)?rewrite(fn.body).slice(1,-1):'return ('+rewrite(fn.body)+');';
  const prefix=ts.isArrowFunction(fn)?'':ts.isMethodDeclaration(fn)?fn.name.getText(file):'function '+(fn.name?.text??'');
  const declaration=(fn.modifiers?.length?'export ':'')+prefix+'('+names.join(',')+')'+(ts.isArrowFunction(fn)?'=>':'')+'{\n'+defaults+'\n'+body+'\n}';
  return {node:rebind(fn,declaration,names.length,fail),layout,types:layout.map(entry=>entry.type)};
}
function rebind(fn,declaration,arity,fail){
  const file=fn.getSourceFile();
  const offset=fn.getStart(file);
  // Reparse in the original file, preserving the lexical environment of
  // local helper calls. Reconstructing a detached expression loses bindings.
  const source=file.text.slice(0,offset)+declaration+file.text.slice(fn.end);
  const parsed=ts.createSourceFile(file.fileName,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  if(parsed.parseDiagnostics.length)fail('Invalid parameter specialization');
  let result;
  function locate(node){
    if(offset<node.pos||offset>=node.end||result)return;
    if(node.kind===fn.kind&&node.getStart(parsed)===offset)result=node;
    else ts.forEachChild(node,locate);
  }
  locate(parsed);
  if(!result||result.parameters.length!==arity)fail('Unable to rebind specialized definition');
  return result;
}

// Some methods write a dense result through their final argument.
// Lift the arithmetic as a tuple and let the host perform the same ordered
// writes. A read from the destination, a skipped index or an interleaved
// user call would make the two operations observably different.
export function specializeDestination(fn,{types,width}){
  const fail=message=>{throw new SyntaxError(message+' at '+fn.getStart());};
  if(!(ts.isMethodDeclaration(fn)||ts.isArrowFunction(fn)||ts.isFunctionDeclaration(fn))||
     !fn.body||!ts.isBlock(fn.body)||fn.asteriskToken||fn.modifiers?.length||
     !ts.isArrowFunction(fn)&&(!fn.name||!ts.isIdentifier(fn.name))||
     !Number.isSafeInteger(width)||width<1||width>4096||
     fn.parameters.length!==types.length+1||types.some(type=>type!=='number')||
     fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))
    fail('Expected numeric arguments followed by a destination');
  const params=fn.parameters.map(p=>p.name.text),destination=params.pop();
  if(new Set([...params,destination]).size!==params.length+1)fail('Duplicate argument');
  const statements=fn.body.statements,last=statements.at(-1);
  if(statements.length<=width||!ts.isReturnStatement(last)||!last.expression||
     !ts.isIdentifier(last.expression)||last.expression.text!==destination)
    fail('Expected a final return of the destination');
  const setup=statements.slice(0,-width-1);
  function guard(node){
    if(ts.isIdentifier(node)&&node.text===destination)fail('Unexpected use of destination');
    if(ts.isFunctionLike(node)||ts.isNewExpression(node)||ts.isAwaitExpression(node)||
       ts.isPrefixUnaryExpression(node)&&(node.operator===ts.SyntaxKind.PlusPlusToken||node.operator===ts.SyntaxKind.MinusMinusToken)||
       ts.isYieldExpression(node)||ts.isPostfixUnaryExpression(node)||
       ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&
         node.operatorToken.kind<=ts.SyntaxKind.LastAssignment)
      fail('Expected pure expressions');
    if(ts.isCallExpression(node)&&(!ts.isPropertyAccessExpression(node.expression)||node.questionDotToken||
       node.expression.questionDotToken||!ts.isIdentifier(node.expression.expression)||
       node.expression.expression.text!=='Math'||bindingAt(node.expression.expression)!==undefined||
       node.expression.name.text==='random'))fail('Expected a pure Math operation');
    ts.forEachChild(node,guard);
  }
  for(const statement of setup){
    if(!ts.isVariableStatement(statement)||!(statement.declarationList.flags&ts.NodeFlags.Const))
      fail('Expected const setup');
    guard(statement);
  }
  const values=statements.slice(-width-1,-1).map((statement,index)=>{
    const expr=ts.isExpressionStatement(statement)&&statement.expression;
    if(!expr||!ts.isBinaryExpression(expr)||expr.operatorToken.kind!==ts.SyntaxKind.EqualsToken||
       !ts.isElementAccessExpression(expr.left)||expr.left.questionDotToken||
       !ts.isIdentifier(expr.left.expression)||expr.left.expression.text!==destination||
       !ts.isNumericLiteral(expr.left.argumentExpression)||Number(expr.left.argumentExpression.text)!==index)
      fail('Expected dense indexed destination writes');
    guard(expr.right);
    return '('+expr.right.getText()+')';
  });
  const prefix=ts.isArrowFunction(fn)?'':ts.isMethodDeclaration(fn)?fn.name.getText():'function '+fn.name.text;
  const text=prefix+'('+params.join(',')+')'+(ts.isArrowFunction(fn)?'=>':'')+'{\n'+
    setup.map(s=>s.getText()).join('\n')+'\nreturn ['+values.join(',')+'];\n}';
  return {node:rebind(fn,text,params.length,fail),types,
    layout:types.map((type,index)=>({kind:'argument',index,type})),destination:{index:params.length,width}};
}

// Extract a pure argument of a reviewed host callback, e.g. the key in
// palette.forEach((color,index)=>lookup.set(packedColor,index)). Only
// the selected argument is lifted. The mutation stays on its host.
export function specializeCallArgument(fn,{types,argument:{callee,index=0}}){
  const fail=message=>{throw new SyntaxError(message+' at '+fn.getStart());};
  const hits=[];
  function visit(node){
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&
       node.expression.getText()===callee)hits.push(node);
    ts.forEachChild(node,visit);
  }
  visit(fn);
  if(hits.length!==1)fail('Expected a unique call to '+callee);
  const call=hits[0],value=call.arguments[index];
  if(call.questionDotToken||call.expression.questionDotToken||!Number.isSafeInteger(index)||index<0||!value||
     call.arguments.some(ts.isSpreadElement))fail('Expected an unconditional positional argument');
  let owner=call.parent;
  if(ts.isExpressionStatement(owner)&&ts.isBlock(owner.parent)&&owner.parent.statements[0]===owner)owner=owner.parent.parent;
  if(!ts.isArrowFunction(owner)||owner.modifiers?.length||owner.parameters.length<types.length||
     owner.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))
    fail('Expected a direct call in an arrow function');
  const names=owner.parameters.slice(0,types.length).map(p=>p.name.text);
  function pure(node){
    if(ts.isNumericLiteral(node)||ts.isIdentifier(node)&&names.includes(node.text))return;
    if(ts.isParenthesizedExpression(node))return pure(node.expression);
    if(ts.isPropertyAccessExpression(node)&&!node.questionDotToken&&plain(node.name.text))return pure(node.expression);
    if(ts.isBinaryExpression(node)&&!ts.isAssignmentOperator(node.operatorToken.kind)){
      pure(node.left);
      return pure(node.right);
    }
    fail('Argument must depend only on selected inputs and numeric constants');
  }
  pure(value);
  const declaration='('+names.join(',')+')=>('+value.getText()+')';
  return {node:rebind(owner,declaration,names.length,fail),types};
}

// Separate an optional early return and fixed sequence of calls to a
// host-owned sampler from the Ink calculation that consumes its vectors.
// All sample times must depend on primitive arguments only. Reading a live
// capture here would hoist a read across the preceding user callback.
export function specializeSamples(fn,{types,captures={},callback}){
  const fail=message=>{throw new SyntaxError(message+' at '+fn.getStart());};
  const match=/^number\[([1-9][0-9]*)\]$/.exec(types[callback]);
  if(!match||+match[1]>4096||!ts.isArrowFunction(fn)||fn.modifiers?.length||!ts.isBlock(fn.body)||
     fn.parameters.length!==types.length||!Number.isInteger(callback)||callback<0||callback>=types.length||
     fn.parameters.some((p,i)=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken||i!==callback&&!primitive.has(types[i])))
    fail('Expected a vector sampler and simple primitive inputs');
  const file=fn.getSourceFile(),params=fn.parameters.map(p=>p.name.text),target=params[callback];
  if(new Set(params).size!==params.length||params.includes('Math'))fail('Ambiguous sampler arguments');
  const names=params.filter((_,i)=>i!==callback),args=types.filter((_,i)=>i!==callback);
  function pure(node){
    if(ts.isIdentifier(node)){
      if(ts.isPropertyAccessExpression(node.parent)&&node.parent.name===node)return;
      if(names.includes(node.text)||node.text==='Math'&&bindingAt(node)===undefined)return;
      fail('Unreviewed dependency in sample point');
    }
    if(ts.isPropertyAccessExpression(node)&&(!ts.isIdentifier(node.expression)||node.expression.text!=='Math'))
      fail('Only Math is available while computing sample points');
    if((ts.isCallExpression(node)&&!ts.isPropertyAccessExpression(node.expression))||
       (ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&
         node.operatorToken.kind<=ts.SyntaxKind.LastAssignment)||
       ts.isPostfixUnaryExpression(node)||ts.isPrefixUnaryExpression(node)&&
         [ts.SyntaxKind.PlusPlusToken,ts.SyntaxKind.MinusMinusToken].includes(node.operator))
      fail('Sample point expressions must be pure');
    ts.forEachChild(node,pure);
  }
  const [first,second]=fn.body.statements;
  const guard=first&&ts.isIfStatement(first)?first:null;
  if(guard){
    if(guard.elseStatement||!ts.isReturnStatement(guard.thenStatement)||!guard.thenStatement.expression)
      fail('Expected a simple early return');
    pure(guard.expression);
  }
  const variables=guard?second:first;
  if(!variables||!ts.isVariableStatement(variables)||!(variables.declarationList.flags&ts.NodeFlags.Const))
    fail('Expected constant sample bindings');
  const calls=[];
  for(const declaration of variables.declarationList.declarations){
    const call=declaration.initializer;
    if(!call||!ts.isCallExpression(call)||!ts.isIdentifier(call.expression)||call.expression.text!==target)break;
    if(call.questionDotToken||call.arguments.length!==1||ts.isSpreadElement(call.arguments[0]))
      fail('Each sample needs one time');
    pure(call.arguments[0]);
    calls.push(call);
  }
  if(!calls.length||calls.length>4095)fail('Expected a bounded sequence of samples');
  function verify(node){
    if(ts.isIdentifier(node)&&node.text===target&&!calls.some(c=>c.expression===node))fail('Sampler escaped its binding');
    if((ts.isVariableDeclaration(node)||ts.isBindingElement(node)||ts.isParameter(node))&&
       ts.isIdentifier(node.name)&&names.includes(node.name.text))fail('Shadowed primitive sample argument');
    ts.forEachChild(node,verify);
  }
  verify(fn.body);
  const inactive=guard?'if('+guard.expression.getText(file)+')return ['+Array(calls.length+1).fill('0').join(',')+'];':'';
  const points='return [1,'+calls.map(c=>'('+c.arguments[0].getText(file)+')').join(',')+'];';
  const plan=rebind(fn,'('+names.join(',')+')=>{'+inactive+points+'}',names.length,fail);
  let body=fn.body.getText(file),prefix='ink_sample_';
  while(file.text.includes(prefix))prefix+='_';
  const slots=calls.map((_,i)=>prefix+i);
  for(let i=calls.length-1;i>=0;i--){
    const offset=fn.body.getStart(file);
    body=body.slice(0,calls[i].getStart(file)-offset)+slots[i]+body.slice(calls[i].end-offset);
  }
  const all=[...names,...slots];
  const final=rebind(fn,'('+all.join(',')+')=>'+body,all.length,fail);
  return {
    sampler:specializeParameters(plan,{types:args}),
    result:specializeParameters(final,{types:[...args,...slots.map(()=>types[callback])],captures}),
    callback,arity:types.length,width:+match[1]
  };
}

// A common one-shot state change is a landing time or a first-contact
// marker. Only accept a single guarded store to the reviewed nullable
// field. Return a write bit so the host never assigns an untouched field.
export function specializeMarker(fn,{types,captures={},marker}){
  const fail=message=>{throw new SyntaxError(message+' at '+fn.getStart());};
  const {index,field}=marker;
  if(!ts.isArrowFunction(fn)||fn.modifiers?.length||!ts.isBlock(fn.body)||!plain(field)||
     !Number.isInteger(index)||index<0||index>=types.length||!Object.hasOwn(types[index]??{},field)||
     types[index][field]!=='number'||fn.parameters.length!==types.length||
     fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))
    fail('Expected a numeric marker and simple arguments');
  const root=fn.parameters[index].name.text,file=fn.getSourceFile();
  const isField=node=>ts.isPropertyAccessExpression(node)&&!node.questionDotToken&&
    ts.isIdentifier(node.expression)&&node.expression.text===root&&node.name.text===field;
  const guards=fn.body.statements.filter(statement=>ts.isIfStatement(statement)&&!statement.elseStatement&&
    ts.isExpressionStatement(statement.thenStatement)&&ts.isBinaryExpression(statement.thenStatement.expression)&&
    statement.thenStatement.expression.operatorToken.kind===ts.SyntaxKind.EqualsToken&&
    isField(statement.thenStatement.expression.left));
  const returned=fn.body.statements.at(-1);
  if(guards.length!==1||!returned||!ts.isReturnStatement(returned)||!returned.expression)
    fail('Expected one guarded store followed by a result');
  const guard=guards[0],rhs=guard.thenStatement.expression.right;
  let prefix='ink_marker_';
  while(file.text.includes(prefix))prefix+='_';
  const input=prefix+'old',present=prefix+'set',written=prefix+'write',value=prefix+'value';
  const edits=[];
  function patch(node,text){edits.push({start:node.getStart(file),end:node.end,text});}
  function visit(node){
    if(ts.isFunctionLike(node)||ts.isReturnStatement(node)&&node!==returned)fail('Marker update requires one exit');
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&
       node.operatorToken.kind<=ts.SyntaxKind.LastAssignment&&isField(node.left)&&node!==guard.thenStatement.expression)
      fail('Unexpected additional marker write');
    const after=node.getStart(file)>=guard.end;
    if(ts.isBinaryExpression(node)&&
       (node.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken||
        node.operatorToken.kind===ts.SyntaxKind.ExclamationEqualsEqualsToken)&&
       (isField(node.left)&&node.right.kind===ts.SyntaxKind.NullKeyword||
        isField(node.right)&&node.left.kind===ts.SyntaxKind.NullKeyword)){
      const test=after?'('+present+'||'+written+')':present;
      patch(node,node.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken?'(!'+test+')':test);
      return;
    }
    if(isField(node)){
      patch(node,after?value:input);
      return;
    }
    ts.forEachChild(node,visit);
  }
  visit(fn.body);
  function rewrite(node){
    let start=node.getStart(file),text='';
    for(const edit of edits){
      if(edit.start<start||edit.end>node.end)continue;
      text+=file.text.slice(start,edit.start)+edit.text;
      start=edit.end;
    }
    return text+file.text.slice(start,node.end);
  }
  const params=[...fn.parameters.map(p=>p.name.text),input,present];
  const statements=fn.body.statements.map(statement=>{
    if(statement===guard)return 'const '+written+'=!!('+rewrite(guard.expression)+'),'+value+'='+written+'?('+rewrite(rhs)+'):'+input+';';
    if(statement===returned)return 'return {result:('+rewrite(returned.expression)+'),written:'+written+',value:'+value+'};';
    return rewrite(statement);
  });
  const transformed=rebind(fn,'('+params.join(',')+')=>{'+statements.join('\n')+'}',params.length,fail);
  const config=specializeParameters(transformed,{types:[...types,'number','boolean'],captures});
  for(const input of config.layout){
    if(input.kind!=='argument'||input.index<types.length)continue;
    input.kind='marker';
    input.index=index;
    input.path=[field];
  }
  return {...config,marker:{index,field}};
}

// Split an unbounded Array.from into a query for the JS length and a pure
// bounded fill. Offsets are added before the callback sees the index, so
// a caller asking for more than one chunk gets a continuous sequence.
export function specializeBatch(fn,{types,captures={},limit=4096}){
  const fail=message=>{throw new SyntaxError(message+' at '+fn.getStart());};
  if(!ts.isArrowFunction(fn)||fn.modifiers?.length||!ts.isBlock(fn.body)||types.length!==fn.parameters.length||
     !Number.isInteger(limit)||limit<1||limit>4096||
     fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))
    fail('Expected a bounded chunk size and simple arguments');
  const file=fn.getSourceFile(),out=fn.body.statements.at(-1);
  const call=out&&ts.isReturnStatement(out)&&out.expression&&unwrap(out.expression);
  if(!call||!ts.isCallExpression(call)||call.questionDotToken||!ts.isPropertyAccessExpression(call.expression)||
     call.expression.questionDotToken||call.expression.name.text!=='from'||
     !ts.isIdentifier(call.expression.expression)||call.expression.expression.text!=='Array'||
     bindingAt(call.expression.expression)!==undefined||call.arguments.length!==2)fail('Expected Array.from');
  const [source,cb]=call.arguments;
  if(!ts.isObjectLiteralExpression(source)||source.properties.length!==1||
     !ts.isPropertyAssignment(source.properties[0])||source.properties[0].name.text!=='length'||
     !ts.isArrowFunction(cb)||cb.modifiers?.length||cb.parameters.length!==2||
     cb.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))
    fail('Expected explicit length and an indexed callback');
  const params=fn.parameters.map(p=>p.name.text),setup=[],measure=[];
  for(const statement of fn.body.statements.slice(0,-1)){
    if(ts.isIfStatement(statement)){
      const then=statement.thenStatement;
      if(statement.elseStatement||!ts.isReturnStatement(then)||!then.expression||
         !ts.isArrayLiteralExpression(then.expression)||then.expression.elements.length)
        fail('Only an early empty result can precede a batch');
      measure.push('if('+statement.expression.getText(file)+')return 0;');
    }else{
      if(!ts.isVariableStatement(statement)&&!ts.isExpressionStatement(statement))fail('Unsupported batch setup');
      measure.push(statement.getText(file));
      setup.push(statement.getText(file));
    }
  }
  const length=source.properties[0].initializer.getText(file);
  measure.push('return Math.max(0,Math.floor(('+length+')||0));');
  const query=rebind(fn,'('+params.join(',')+')=>{'+measure.join('\n')+'}',params.length,fail);
  let prefix='ink_batch_';
  while(file.text.includes(prefix))prefix+='_';
  const offset=prefix+'offset',count=prefix+'count',idx=prefix+'item';
  const [unused,index]=cb.parameters.map(p=>p.name.text);
  const block=ts.isBlock(cb.body)?cb.body.getText(file).slice(1,-1):'return ('+cb.body.getText(file)+');';
  setup.push('return Array.from({length:Math.min('+limit+','+count+')},('+unused+','+idx+')=>{'+
    'const '+index+'='+offset+'+'+idx+';'+block+'\n});');
  const all=[...params,offset,count];
  const fill=rebind(fn,'('+all.join(',')+')=>{'+setup.join('\n')+'}',all.length,fail);
  return {
    query:specializeParameters(query,{types,captures}),
    result:specializeParameters(fill,{types:[...types,'number','number'],captures}),
    limit,arity:types.length
  };
}
