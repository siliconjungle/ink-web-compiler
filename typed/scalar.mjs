// Adapted from Ink Web packages/web-compiler/scalar.mjs, 752cdca8d6e539048b458508a8f48ec424bd0450.
// Copyright (c) 2026 Ink contributors. See LICENSE. Only reviewed kernels
// with explicit argument domains are exposed through a guarded interface.
import {ts} from '@ink/web-syntax';
import {stringExpression,stringBinary,emitSwitch,stringTruth} from './strings.mjs';
import {bindingAt,intrinsic,resolvedFunction} from './bindings.mjs';
import {vectorInkType,vectorExpression,vectorShape,bindPattern,bindingNames} from './vectors.mjs';
import {recordTypes,recordExpression} from './records.mjs';
import {recordShape} from './record-shapes.mjs';
const bits = value => {
  const storage = new ArrayBuffer(8), view = new DataView(storage);
  view.setFloat64(0, value, true);
  return view.getBigUint64(0, true).toString();
};

export function emitScalarInk(fn, name, {types,math=true,link=false,components=false,environment}={}) {
  if(!/^[A-Za-z][a-zA-Z0-9_]*$/.test(name))throw Error('Invalid Ink name');
  const file=fn.getSourceFile();
  const fail=(node,message)=>{throw new SyntaxError(message+' in '+file.fileName+' at '+(node?.getStart(file)??0));};
  if(!fn.body||fn.asteriskToken||fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))fail(fn,'Expected synchronous function');
  const records=recordTypes(name);
  const inkType=type=>type==='number'?'f64':type==='boolean'?'Bool':type==='string'?'String':
    vectorInkType(type,inkType)??records.declare(type,inkType);
  types??=fn.parameters.map(()=>'number');
  if(types.some(t=>!inkType(t)))fail(fn,'Expected explicit number or boolean type');
  const functions=new Map([[name,fn]]),dependencyText=new Map(),constants=new Set();
  function depend(node,text){
    const prev=dependencyText.get(node.text);
    if(prev!==undefined&&prev!==text)fail(node,'Ambiguous capture '+node.text);
    dependencyText.set(node.text,text);
  }
  const global=(node,key)=>ts.isIdentifier(node)&&node.text===key&&bindingAt(node)===undefined;
  const generated = [], cache = new Map(), active = new Set();
  let fresh = 0;
  const binding = () => 'web_local_' + fresh++;
  function specialize(name, types) {
    const key = JSON.stringify([name, types]);
    if (active.has(key)) fail(functions.get(name), 'Recursive JavaScript needs the pending general execution machinery');
    if (cache.has(key)) return cache.get(key);
    const fn = functions.get(name);
    if(!fn?.body||fn.asteriskToken||fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)
       ||fn.parameters.length<types.length||(!active.size&&fn.parameters.length!==types.length))
      fail(fn,'Unsupported function call or argument count');
    const local = new Map(),defaults=[];
    const entry=!active.size;
    if(active.size>24||cache.size>96)fail(fn,'Helper chain too deep');
    active.add(key);
    const params = fn.parameters.map((parameter, i) => {
      if(entry&&parameter.initializer||parameter.dotDotDotToken)fail(parameter,'Default and rest parameters need explicit bindings');
      for(const n of bindingNames(parameter.name,fail))if(local.has(n))fail(parameter,'Duplicate parameter '+n);
      // A linked call has a statically known arity. Only omitted arguments
      // run their defaults, once, in order and before any body mutation.
      if(i>=types.length){
        if(!parameter.initializer)fail(parameter,'Missing required helper argument');
        const initial=expression(parameter.initializer,local);
        const value={type:initial.type,code:binding(),parameter:ts.isIdentifier(parameter.name)};
        defaults.push('let '+value.code+':'+inkType(value.type)+'='+initial.code+';');
        bindPattern(parameter.name,value,local,fail,inkType);
        return null;
      }
      const value={type:types[i],code:binding(),parameter:ts.isIdentifier(parameter.name)};
      // At an explicitly selected entry, pass small fixed vectors as
      // scalars. Literal projections can read the corresponding parameter
      // directly. Other operations still see the same complete list.
      const shape=components&&entry&&vectorShape(value.type);
      if(shape?.element==='number'&&shape.length>0&&shape.length<=4){
        value.slots=Array.from({length:shape.length},binding);
        value.code='['+value.slots.join(',')+']';
        bindPattern(parameter.name,value,local,fail,inkType);
        return value.slots.map(s=>s+':f64').join(',');
      }
      bindPattern(parameter.name,value,local,fail,inkType);
      return `${value.code}:${inkType(value.type)}`;
    }).filter(p=>p!==null);
    if(entry&&environment){
      for(const [key,type] of Object.entries(environment)){
        if(local.has(key)||!inkType(type))fail(fn,'Invalid closure input '+key);
        const code=binding();
        local.set(key,{code,type});
        params.push(code+':'+inkType(type));
      }
    }
    const id = name;
    // Reserve an identity before nested specialisations.
    const pending = {id, type: null};
    cache.set(key, pending);
    const result=ts.isBlock(fn.body)?block(fn.body.statements,local):returned(expression(fn.body,local));
    if(defaults.length)result.code=defaults.join('\n')+'\n'+result.code;
    pending.type = result.type;
    generated.push(`pub fn ${id}(${params.join(',')})->${inkType(result.type)} {\n${result.code}\n}`);
    active.delete(key);
    return pending;
  }
  function truth(value) {
    if(value.type==='string')return stringTruth(value);
    if(vectorShape(value.type)||recordShape(value.type))return 'true';
    return value.type === 'boolean' ? value.code : `number.truthy(${value.code})`;
  }
  function returned(value){return {type:value.type,code:'return '+value.code+';'};}
  function expression(node, env) {
    if(ts.isTypeOfExpression(node)){
      const {type}=expression(node.expression,env);
      return {type:'string',code:JSON.stringify(vectorShape(type)||recordShape(type)?'object':type)};
    }
    if(ts.isPropertyAccessExpression(node)&&!node.questionDotToken&&global(node.expression,'Number')&&
       Object.hasOwn(Number,node.name.text)&&node.name.text!=='length'&&typeof Number[node.name.text]==='number')
      return {type:'number',code:'f64_from_bits('+bits(Number[node.name.text])+')'};
    const text=stringExpression(node,env,{expression,fail,inkType,binding});
    if(text)return text;
    const array=vectorExpression(node,env,{expression,fail,inkType,truth,binding});
    if(array)return array;
    if(math&&!env.has('Math')){
      if(ts.isPropertyAccessExpression(node)&&global(node.expression,'Math')&&
          Object.hasOwn(Math,node.name.text)&&typeof Math[node.name.text]==='number')
        return {type:'number',code:'f64_from_bits('+bits(Math[node.name.text])+')'};
      const target=ts.isCallExpression(node)&&!node.questionDotToken?node.expression:undefined;
      const method=target&&ts.isPropertyAccessExpression(target)&&!target.questionDotToken&&global(target.expression,'Math');
      const localAlias=target&&ts.isIdentifier(target)&&env.get(target.text)?.math;
      const alias=localAlias||(link&&target&&ts.isIdentifier(target)&&!env.has(target.text)?intrinsic(target):undefined);
      if(method||alias){
        const op=method?target.name.text:alias;
        if(alias&&!localAlias)depend(target,'Math.'+alias);
        const args=node.arguments.map(x=>expression(x,env));
        if(args.some(x=>x.type!=='number'))fail(node,'Math requires scalar numbers');
        const values=args.map(x=>x.code);
        if(op==='hypot')return {type:'number',code:'numeric.hypot_all(['+values.join(',')+'])'};
        if(['min','max'].includes(op)&&args.length===1)return args[0];
        if(['min','max'].includes(op)&&args.length>=2)
          return {type:'number',code:values.reduce((a,b)=>'numeric.'+op+'('+a+','+b+')')};
        const direct=['floor','ceil','trunc','sqrt'];
        const custom=['abs','sin','cos','acos','asin','atan','exp','log','log2','sign','log10','log1p','tan','expm1','cbrt','sinh','cosh','tanh','asinh','acosh','atanh','fround','clz32'];
        const binary=['atan2','pow','imul'];
        const receiver=direct.includes(op)?'':op==='round'?'number.':'numeric.';
        if(!(args.length===1&&(direct.includes(op)||custom.includes(op)||op==='round')||args.length===2&&binary.includes(op)))
          fail(node,'Unsupported Math operation '+op);
        return {type:'number',code:receiver+op+'('+values.join(',')+')'};
      }
    }
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&
       global(node.expression.expression,'Number')&&node.arguments.length===1){
      const arg=expression(node.arguments[0],env);
      const method=node.expression.name.text;
      if(['isNaN','isFinite','isInteger','isSafeInteger'].includes(method)){
        if(arg.type!=='number')return {type:'boolean',code:'false'};
        const x=arg.code;
        if(method==='isNaN')return {type:'boolean',code:'is_nan('+x+')'};
        const checks=['is_finite('+x+')'];
        if(method!=='isFinite')checks.push('trunc('+x+')=='+x);
        if(method==='isSafeInteger')checks.push('numeric.abs('+x+')<=9007199254740991f64');
        return {type:'boolean',code:'('+checks.join('&&')+')'};
      }
    }
    const record=recordExpression(node,env,{expression,fail,inkType});
    if(record)return record;
    if (ts.isParenthesizedExpression(node)) return expression(node.expression, env);
    if (ts.isNumericLiteral(node)) return {type: 'number', code: `f64_from_bits(${bits(Number(node.text))})`};
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return {type: 'boolean', code: node.kind === ts.SyntaxKind.TrueKeyword ? 'true' : 'false'};
    if (ts.isIdentifier(node)) {
      if (env.has(node.text)) {
        const value = env.get(node.text);
        if(value.math)fail(node,'Only direct calls to a Math alias are supported');
        if (value.tdz) fail(node, 'Temporal dead-zone access requires general environment semantics');
        return value;
      }
      if((node.text==='Infinity'||node.text==='NaN')&&global(node,node.text))
        return {type:'number',code:'f64_from_bits('+bits(node.text==='NaN'?NaN:Infinity)+')'};
      if(link){
        const alias=intrinsic(node);
        if(math&&alias&&typeof Math[alias]==='number'){
          depend(node,'Math.'+alias);
          return {type:'number',code:'f64_from_bits('+bits(Math[alias])+')'};
        }
        const binding=bindingAt(node);
        if(binding?.kind==='value'){
          if(constants.has(binding)||constants.size>20)fail(node,'Cyclic or deep constant capture');
          constants.add(binding);
          const value=expression(binding.expr,new Map());
          constants.delete(binding);
          depend(node,binding.expr.getText());
          return value;
        }
      }
      fail(node, 'Unresolved or not-yet-supported JavaScript binding: ' + node.text);
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const a = expression(node.operand, env);
      if(a.type==='number'&&node.operator===ts.SyntaxKind.TildeToken)return {type:'number',code:'number.complement('+a.code+')'};
      if (node.operator === ts.SyntaxKind.ExclamationToken) return {type: 'boolean', code: `!(${truth(a)})`};
      if (a.type === 'number' && node.operator === ts.SyntaxKind.MinusToken) return {type: 'number', code: `number.negate(${a.code})`};
      if (a.type === 'number' && node.operator === ts.SyntaxKind.PlusToken) return a;
      fail(node, 'Unary operation needs general JavaScript coercion/update semantics');
    }
    if (ts.isConditionalExpression(node)) {
      const c = expression(node.condition, env), a = expression(node.whenTrue, env), b = expression(node.whenFalse, env);
      if (a.type !== b.type) fail(node, 'Mixed conditional values need the pending JsValue representation');
      return {type: a.type, code: `choose(${truth(c)},${a.code},${b.code})`};
    }
    if(ts.isCallExpression(node)){
      if(link&&!node.questionDotToken&&ts.isIdentifier(node.expression)&&!env.has(node.expression.text)){
        const helper=resolvedFunction(node.expression);
        if(helper){
          const args=node.arguments.map(a=>expression(a,env));
          const id=name+'_aux_'+helper.getStart()+'_'+args.map(a=>a.type.replace(/[^a-z0-9]/gi,'_')).join('_');
          functions.set(id,helper);
          const result=specialize(id,args.map(a=>a.type));
          depend(node.expression,helper.getText());
          return {type:result.type,code:id+'('+args.map(a=>a.code).join(',')+')'};
        }
      }
      fail(node,'Free calls require explicit bindings');
    }
    if (ts.isBinaryExpression(node)) {
      const a = expression(node.left, env), b = expression(node.right, env), op = node.operatorToken.kind;
      const text=stringBinary(node,a,b,op,{fail,truth});
      if(text)return text;
      if(a.type==='number'&&b.type==='number'){
        const ops={AmpersandToken:'bit_and',BarToken:'bit_or',CaretToken:'bit_xor',LessThanLessThanToken:'left',
          GreaterThanGreaterThanToken:'right',GreaterThanGreaterThanGreaterThanToken:'unsigned_right'};
        const binary=ops[ts.SyntaxKind[op]];
        if(binary)return {type:'number',code:'number.'+binary+'('+a.code+','+b.code+')'};
        if(op===ts.SyntaxKind.AsteriskAsteriskToken)return {type:'number',code:'numeric.pow('+a.code+','+b.code+')'};
        if(op===ts.SyntaxKind.BarBarToken||op===ts.SyntaxKind.AmpersandAmpersandToken){
          const or=op===ts.SyntaxKind.BarBarToken;
          return {type:'number',code:'(if '+truth(a)+' {'+(or?a.code:b.code)+'} else {'+(or?b.code:a.code)+'})'};
        }
      }
      const arithmetic = new Map([[ts.SyntaxKind.PlusToken, 'add'], [ts.SyntaxKind.MinusToken, 'subtract'], [ts.SyntaxKind.AsteriskToken, 'multiply'], [ts.SyntaxKind.SlashToken, 'divide']]);
      if(a.type==='number'&&b.type==='number'&&op===ts.SyntaxKind.PercentToken)return {type:'number',code:'number.remainder('+a.code+','+b.code+')'};
      if (a.type === 'number' && b.type === 'number' && arithmetic.has(op)) return {type: 'number', code: `number.${arithmetic.get(op)}(${a.code},${b.code})`};
      const comparison = new Map([[ts.SyntaxKind.LessThanToken, '<'], [ts.SyntaxKind.LessThanEqualsToken, '<='], [ts.SyntaxKind.GreaterThanToken, '>'], [ts.SyntaxKind.GreaterThanEqualsToken, '>='], [ts.SyntaxKind.EqualsEqualsEqualsToken, '=='], [ts.SyntaxKind.ExclamationEqualsEqualsToken, '!=']]);
      if (a.type === b.type && comparison.has(op) && (a.type === 'number' || a.type==='boolean' && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(op))) return {type: 'boolean', code: `(${a.code}${comparison.get(op)}${b.code})`};
      if (a.type === 'boolean' && b.type === 'boolean' && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(op)) return {type: 'boolean', code: `(${a.code}${op === ts.SyntaxKind.AmpersandAmpersandToken ? '&&' : '||'}${b.code})`};
      fail(node, 'Binary operation needs pending coercion, mixed-value or operator semantics');
    }
    fail(node, 'JavaScript syntax has no executable Ink translation yet: ' + ts.SyntaxKind[node.kind]);
  }
  // Math function values are compiler bindings only, never reified as Ink data.
  function mathAliases(d){
    if(!link||!math||!(d.parent.flags&ts.NodeFlags.Const)||!d.initializer)return;
    const init=d.initializer,valid=key=>Object.hasOwn(Math,key)&&typeof Math[key]==='function';
    if(ts.isIdentifier(d.name)&&ts.isPropertyAccessExpression(init)&&!init.questionDotToken&&
        global(init.expression,'Math')&&valid(init.name.text))return [[d.name.text,init.name.text]];
    if(ts.isObjectBindingPattern(d.name)&&global(init,'Math')){
      return d.name.elements.map(item=>{
        const key=item.propertyName??item.name;
        if(item.initializer||item.dotDotDotToken||!ts.isIdentifier(item.name)||!ts.isIdentifier(key)||!valid(key.text))
          fail(item,'Unsupported Math binding');
        return [item.name.text,key.text];
      });
    }
  }
  function block(statements, incoming, nested=false) {
    const env = new Map(incoming), lines = [];
    function incomingAfter(index){
      const next=new Map(env);
      // The continuation re-enters its own lexical declarations.
      for(const [key,value] of env)if(value.tdz)next.delete(key);
      return next;
    }
    const lexical = new Set();
    for (const statement of statements) if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const aliasList=mathAliases(declaration);
        for(const n of aliasList?aliasList.map(([key])=>key):bindingNames(declaration.name,fail)){
          if(lexical.has(n)||!nested&&env.has(n))fail(declaration,'Duplicate or shadowed binding '+n);
          lexical.add(n);
          env.set(n,{tdz:true});
        }
      }
    }
    for (let i = 0; i < statements.length; ++i) {
      const statement = statements[i];
      if (ts.isVariableStatement(statement)) {
        if (!(statement.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) fail(statement, 'var hoisting needs general environment semantics');
        for (const declaration of statement.declarationList.declarations) {
          if (!declaration.initializer) fail(declaration, 'This declaration requires general binding/TDZ/shadowing semantics');
          const aliases=mathAliases(declaration);
          if(aliases){
            for(const [key,math] of aliases)env.set(key,{math});
            continue;
          }
          // Keep the original spelling unavailable during its initializer.
          const value = expression(declaration.initializer, env), name = binding();
          bindPattern(declaration.name,{type:value.type,code:name},env,fail,inkType);
          if((statement.declarationList.flags&ts.NodeFlags.Let)&&ts.isIdentifier(declaration.name))env.get(declaration.name.text).mutable=true;
          lines.push(`let ${name}:${inkType(value.type)}=${value.code};`);
        }
      } else if(ts.isExpressionStatement(statement)&&ts.isBinaryExpression(statement.expression)){
        const e=statement.expression;
        if(!ts.isIdentifier(e.left))fail(e,'Expected simple local assignment');
        const target=e.left.text,previous=env.get(target);
        if(!previous?.parameter&&!previous?.mutable)fail(e,'Only initialized locals and parameters can be assigned');
        const next=expression(e.right,env),op=e.operatorToken.kind;
        if(previous.type!==next.type)fail(e,'Assignment changes type');
        const update=new Map([[ts.SyntaxKind.PlusEqualsToken,'add'],[ts.SyntaxKind.MinusEqualsToken,'subtract'],
          [ts.SyntaxKind.AsteriskEqualsToken,'multiply'],[ts.SyntaxKind.SlashEqualsToken,'divide'],
          [ts.SyntaxKind.PercentEqualsToken,'remainder']]);
        let rhs=next.code;
        if(op!==ts.SyntaxKind.EqualsToken){
          if(next.type!=='number'||!update.has(op))fail(e,'Unsupported local update');
          rhs='number.'+update.get(op)+'('+previous.code+','+next.code+')';
        }
        const code=binding();
        lines.push('let '+code+':'+inkType(next.type)+'='+rhs+';');
        env.set(target,{...previous,code,slots:undefined});
      } else if(ts.isSwitchStatement(statement)){
        const result=emitSwitch(statement,env,statements.slice(i+1),incomingAfter(i),{expression,block,fail,binding,inkType,truth});
        return {type:result.type,code:[...lines,result.code].join('\n')};
      } else if(ts.isIfStatement(statement)){
        const condition=expression(statement.expression,env);
        const branch=stmt=>ts.isBlock(stmt)?stmt.statements:[stmt];
        const yes=block(branch(statement.thenStatement),env,ts.isBlock(statement.thenStatement));
        if(statement.elseStatement&&i+1!==statements.length)fail(statement,'Control flow follows two returns');
        const no=statement.elseStatement?block(branch(statement.elseStatement),env,ts.isBlock(statement.elseStatement)):
          block(statements.slice(i+1),incomingAfter(i));
        if(yes.type!==no.type)fail(statement,'Branches return different types');
        return {type:yes.type,code:[...lines,'if '+truth(condition)+' {',yes.code,'}',no.code].join('\n')};
      } else if (ts.isReturnStatement(statement) && statement.expression) {
        if (i !== statements.length - 1) fail(statements[i + 1], 'Unreachable declarations need complete hoisting/early-error handling');
        const value = expression(statement.expression, env);
        return {type: value.type, code: [...lines, `return ${value.code};`].join('\n')};
      } else fail(statement, 'Statement needs general JavaScript control-flow semantics');
    }
    fail(null, 'Implicit undefined return needs the pending JsValue representation');
  }
  const root=specialize(name,types);
  if(environment)for(const key of Object.keys(environment)){
    if(dependencyText.has(key))fail(fn,'A linked helper also captures '+key);
  }
  const captures=[...dependencyText].map(([id,body])=>'const '+id+'=('+body+');').join('\n');
  return {source:[...records.declarations,...generated].join('\n'),result:root.type,types:environment?[...types,...Object.values(environment)]:types,captures};
}
