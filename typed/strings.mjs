// String parameters are explicitly typed. Reviewed signatures never
// call a conversion hook on an arbitrary value or evaluate a source string.
import {ts} from '@ink/web-syntax';

const text=code=>({type:'string',code});
const bool=code=>({type:'boolean',code});
const primitive=new Set(['number','boolean','string']);
export const stringTruth=value=>'('+value.code+'!="")';
function literal(value,node,fail){
  // Ink strings are Unicode scalar sequences. A lone JS surrogate would be
  // replaced during UTF-8 encoding, so never emit a lossy literal.
  if(/[\ud800-\udfff]/u.test(value))fail(node,'Unpaired surrogate in string literal');
  return text(JSON.stringify(value));
}
const concat=(a,b)=>text('string_concat('+a.code+','+b.code+')');

function codeUnits(source,binding){
  // String.length counts UTF-16 code units. Ink offsets are UTF-8 bytes:
  // a leading byte contributes one unit, except a four-byte scalar uses two.
  const i=binding(),n=binding(),ch=binding();
  const read='string_byte_at('+source+','+i+')';
  const count='(if '+ch+'>=240 {2} else {if '+ch+'<128||'+ch+'>=192 {1} else {0}})';
  const step=read+'.fold(fn('+ch+')=>'+n+'+'+count+',fn(unit)=>'+n+')';
  return {type:'number',code:'f64_from_u32(repeat_until(string_byte_len('+source+'),0,fn('+n+')=>false,fn('+i+')=>fn('+n+')=>'+step+'))'};
}
export function stringExpression(node,env,{expression,fail,binding}){
  if(ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node))return literal(node.text,node,fail);
  if(ts.isTemplateExpression(node)){
    let value=literal(node.head.text,node.head,fail);
    for(const span of node.templateSpans){
      const item=expression(span.expression,env);
      if(item.type!=='string')fail(span,'Template conversion requires a string operand');
      value=concat(value,item);
      if(span.literal.text)value=concat(value,literal(span.literal.text,span.literal,fail));
    }
    return value;
  }
  if(ts.isPropertyAccessExpression(node)&&node.name.text==='length'){
    const value=expression(node.expression,env);
    if(value.type!=='string')return;
    if(node.questionDotToken)fail(node,'Optional access requires nullable types');
    return codeUnits(value.code,binding);
  }
  if(!ts.isCallExpression(node)||!ts.isPropertyAccessExpression(node.expression))return;
  const member=node.expression,name=member.name.text;
  if(!['startsWith','endsWith','includes','concat'].includes(name))return;
  const source=expression(member.expression,env);
  if(source.type!=='string')return;
  if(node.questionDotToken||member.questionDotToken)fail(node,'Optional calls require nullable types');
  const args=node.arguments.map(a=>expression(a,env));
  if(args.some(a=>a.type!=='string'))fail(node,'String methods require explicit string arguments');
  if(name==='concat')return args.reduce(concat,source);
  if(args.length!==1)fail(node,'Expected one literal or typed string argument');
  const haystack=source.code,needle=args[0].code,match=binding();
  if(name==='includes'||name==='startsWith'){
    return bool('string_find('+haystack+','+needle+',0).fold(fn('+match+')=>'+
      (name==='includes'?'true':match+'==0')+',fn(unit)=>false)');
  }
  const n='string_byte_len('+haystack+')',k='string_byte_len('+needle+')';
  return bool('(if '+k+'>'+n+' {false} else {string_slice('+haystack+','+n+'-'+k+','+n+').fold(fn('+match+')=>'+
    match+'=='+needle+',fn(unit)=>false)})');
}
export function stringBinary(node,a,b,op,{fail,truth}){
  if(a.type!=='string'&&b.type!=='string')return;
  if(a.type!==b.type)fail(node,'Mixed string operands require coercion semantics');
  if(op===ts.SyntaxKind.PlusToken)return concat(a,b);
  if(op===ts.SyntaxKind.EqualsEqualsEqualsToken||op===ts.SyntaxKind.ExclamationEqualsEqualsToken)
    return bool('('+a.code+(op===ts.SyntaxKind.EqualsEqualsEqualsToken?'==':'!=')+b.code+')');
  if(op===ts.SyntaxKind.BarBarToken||op===ts.SyntaxKind.AmpersandAmpersandToken){
    const or=op===ts.SyntaxKind.BarBarToken;
    return text('(if '+truth(a)+' {'+(or?a.code:b.code)+'} else {'+(or?b.code:a.code)+'})');
  }
  fail(node,'String operation requires UTF-16 comparison or conversion semantics');
}

const assignments=new Map([
  [ts.SyntaxKind.PlusEqualsToken,'add'],[ts.SyntaxKind.MinusEqualsToken,'subtract'],
  [ts.SyntaxKind.AsteriskEqualsToken,'multiply'],[ts.SyntaxKind.SlashEqualsToken,'divide'],
  [ts.SyntaxKind.PercentEqualsToken,'remainder']
]);

// Every entry has its own lexical environment. Local assignments create
// fresh Ink bindings. Only assignments to outer let bindings survive a
// break. No hidden mutation of a parameter, capture or object is permitted.
export function emitSwitch(node,env,continuation,after,{expression,block,fail,binding,inkType}){
  const key=expression(node.expression,env),value=binding();
  if(!primitive.has(key.type))fail(node.expression,'Switch discriminant must be a primitive');
  const clauses=node.caseBlock.clauses;
  const scope=new Map(env);
  function reserve(statements,local){
    const names=[];
    for(const s of statements)if(ts.isVariableStatement(s)){
      if(!(s.declarationList.flags&(ts.NodeFlags.Const|ts.NodeFlags.Let)))fail(s,'Unsupported switch var binding');
      for(const d of s.declarationList.declarations){
        if(!ts.isIdentifier(d.name)||!d.initializer||local.has(d.name.text))fail(d,'Unsupported or shadowed switch binding');
        names.push(d.name.text);
        local.set(d.name.text,{tdz:true});
      }
    }
    return names;
  }
  for(const c of clauses)reserve(c.statements,scope);
  const labels=clauses.map(c=>{
    if(ts.isDefaultClause(c))return;
    const label=expression(c.expression,scope);
    if(label.type!==key.type)fail(c,'Mismatched switch discriminant and case types');
    return label;
  });
  const defaults=clauses.map((c,i)=>ts.isDefaultClause(c)?i:-1).filter(i=>i>=0);
  if(defaults.length>1)fail(node,'Duplicate default branch');
  const branches=new Map();
  function body(start){
    const local=new Map(scope),lines=[];
    function set(name,v,mutable){
      const code=binding();
      lines.push('let '+code+':'+inkType(v.type)+'='+v.code+';');
      local.set(name,{code,type:v.type,mutable});
    }
    function assign(e){
      if(!ts.isBinaryExpression(e)||!ts.isIdentifier(e.left))fail(e,'Only local assignments are supported in switch branches');
      const name=e.left.text,old=local.get(name),op=e.operatorToken.kind;
      if(!old?.mutable||old.tdz)fail(e.left,'Assignment requires an initialized let binding');
      const rhs=expression(e.right,local);
      if(rhs.type!==old.type)fail(e,'Assignment changes the binding type');
      if(op===ts.SyntaxKind.EqualsToken)return set(name,rhs,true);
      if(old.type==='string'&&op===ts.SyntaxKind.PlusEqualsToken)return set(name,concat(old,rhs),true);
      if(old.type!=='number'||!assignments.has(op))fail(e,'Unsupported switch assignment');
      const code='number.'+assignments.get(op)+'('+old.code+','+rhs.code+')';
      set(name,{type:'number',code},true);
    }
    function run(statements){
      for(let i=0;i<statements.length;i++){
        const s=statements[i];
        if(ts.isEmptyStatement(s))continue;
        if(ts.isVariableStatement(s)){
          for(const d of s.declarationList.declarations)
            set(d.name.text,expression(d.initializer,local),!!(s.declarationList.flags&ts.NodeFlags.Let));
          continue;
        }
        if(ts.isExpressionStatement(s)){assign(s.expression);continue;}
        if(ts.isBlock(s)){
          const names=reserve(s.statements,local);
          const result=run(s.statements);
          for(const name of names)local.delete(name);
          if(!result)continue;
          if(i!==statements.length-1)fail(s,'Unreachable code after switch block');
          return result;
        }
        if(ts.isIfStatement(s)||ts.isSwitchStatement(s))
          return block(statements.slice(i),local);
        if(i!==statements.length-1)fail(s,'Unreachable or unsupported switch statements');
        if(ts.isBreakStatement(s)&&!s.label)return {stop:true};
        if(ts.isReturnStatement(s)&&s.expression){
          const v=expression(s.expression,local);
          return {type:v.type,code:'return '+v.code+';'};
        }
        fail(s,'Unsupported control flow in switch branch');
      }
    }
    let result;
    for(let i=start;i<clauses.length&&!result;i++)result=run(clauses[i].statements);
    if(!result||result.stop){
      const outgoing=new Map(after);
      for(const [name,old] of after)if(old.mutable)outgoing.set(name,local.get(name));
      result=block(continuation,outgoing);
    }
    return {type:result.type,code:[...lines,result.code].join('\n')};
  }
  function branch(i){
    // Adjacent labels without intervening statements share a body.
    while(i<clauses.length&&!clauses[i].statements.length)i++;
    if(!branches.has(i))branches.set(i,body(i));
    return branches.get(i);
  }
  const fallback=branch(defaults[0]??clauses.length);
  const lines=['let '+value+':'+inkType(key.type)+'='+key.code+';'];
  for(let i=0;i<labels.length;){
    if(!labels[i]){i++;continue;}
    const current=branch(i),tests=[];
    if(current.type!==fallback.type)fail(clauses[i],'Switch branches return different types');
    do{
      tests.push('('+value+'=='+labels[i].code+')');
      i++;
    }while(i<labels.length&&labels[i]&&branch(i)===current);
    lines.push('if '+tests.join('||')+' {',current.code,'}');
  }
  lines.push(fallback.code);
  return {type:fallback.type,code:lines.join('\n')};
}

// Discovery hints for the differential corpus only. Live exports still
// require a reviewed signature and a bridge that checks each actual value.
export function inferStringTypes(fn,fallbackTypes){
  const out=fallbackTypes?.slice()??fn.parameters.map(()=>'number');
  const args=new Map();
  fn.parameters.forEach((p,i)=>{if(ts.isIdentifier(p.name))args.set(p.name.text,i);});
  const stringLike=n=>ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n);
  const mark=n=>{
    while(ts.isParenthesizedExpression(n))n=n.expression;
    if(ts.isIdentifier(n)&&args.has(n.text))out[args.get(n.text)]='string';
  };
  function visit(node){
    if(ts.isFunctionLike(node))return;
    if(ts.isSwitchStatement(node)){
      const labels=node.caseBlock.clauses.filter(ts.isCaseClause);
      if(labels.length&&labels.every(c=>stringLike(c.expression)))mark(node.expression);
    }
    if(ts.isBinaryExpression(node)&&
      [ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)){
      if(stringLike(node.left))mark(node.right);
      if(stringLike(node.right))mark(node.left);
    }
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
      const member=node.expression;
      if(['startsWith','endsWith','includes'].includes(member.name.text)&&node.arguments.length===1&&stringLike(node.arguments[0]))
        mark(member.expression);
    }
    ts.forEachChild(node,visit);
  }
  visit(fn.body);
  return out;
}
export function stringSamples(fn){
  const values=new Set();
  function visit(node){
    if(ts.isFunctionLike(node))return;
    if(ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node))values.add(node.text);
    ts.forEachChild(node,visit);
  }
  visit(fn.body);
  return [...new Set([...values,'','unmatched','雪','e\u0301','🌳'])];
}
