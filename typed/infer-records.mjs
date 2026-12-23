// Discovery hypotheses only. A caller must still review a shape and its
// argument guards, including key order, before publishing a binding.
import {ts} from '@ink/web-syntax';
import {recordKey,recordShape} from './record-shapes.mjs';

const scalar=n=>ts.isStringLiteralLike(n)?'string':
  n.kind===ts.SyntaxKind.TrueKeyword||n.kind===ts.SyntaxKind.FalseKeyword?'boolean':
  ts.isNumericLiteral(n)?'number':undefined;
function field(node,name){
  if(!recordKey(name))return;
  node.members??=new Map();
  if(!node.members.has(name))node.members.set(name,{});
  return node.members.get(name);
}
function pattern(node,name){
  if(!ts.isObjectBindingPattern(name))return;
  for(const part of name.elements){
    const key=part.propertyName??part.name;
    if(part.dotDotDotToken||!ts.isIdentifier(key)&&!ts.isStringLiteral(key))continue;
    const item=field(node,key.text);
    if(item)pattern(item,part.name);
  }
}
function spell(node,depth=0){
  if(depth>24)return '';
  if(node.members){
    if(node.type||node.width)return '';
    return '{'+[...node.members].map(([k,v])=>k+':'+spell(v,depth+1)).join(',')+'}';
  }
  return node.width?'number['+node.width+']':node.type??'number';
}
export function inferRecordTypes(fn,base=fn.parameters.map(()=>'number')){
  const names=new Map(),roots=fn.parameters.map(p=>{
    const root={};
    if(ts.isIdentifier(p.name))names.set(p.name.text,root);
    else pattern(root,p.name);
    return root;
  });
  function resolve(node){
    if(ts.isIdentifier(node))return names.get(node.text);
    if(ts.isParenthesizedExpression(node))return resolve(node.expression);
    if(node.questionDotToken)return;
    if(ts.isPropertyAccessExpression(node)||ts.isElementAccessExpression(node)){
      const obj=resolve(node.expression);
      if(!obj)return;
      const arg=node.argumentExpression;
      if(arg&&ts.isNumericLiteral(arg)){
        const n=+arg.text;
        if(Number.isInteger(n)&&n>=0&&n<4096)obj.width=Math.max(obj.width??0,n+1);
        return;
      }
      if(arg&&!ts.isStringLiteral(arg))return;
      const key=(node.name??arg).text;
      if(key==='length'||ts.isCallExpression(node.parent)&&node.parent.expression===node)return;
      return field(obj,key);
    }
  }
  function visit(node){
    if(ts.isFunctionLike(node))return;
    if(ts.isPropertyAccessExpression(node)||ts.isElementAccessExpression(node)){
      const item=resolve(node),expr=node.parent;
      if(item&&ts.isBinaryExpression(expr)&&[ts.SyntaxKind.EqualsEqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(expr.operatorToken.kind)){
        const type=scalar(expr.left===node?expr.right:expr.left);
        if(type)item.type=item.type&&item.type!==type?'conflict':type;
      }
    }else if(ts.isVariableDeclaration(node)&&node.initializer&&ts.isObjectBindingPattern(node.name)){
      const item=resolve(node.initializer);
      if(item)pattern(item,node.name);
    }
    ts.forEachChild(node,visit);
  }
  if(fn.body)visit(fn.body);
  return roots.map((node,i)=>{
    if(!node.members||base[i]!=='number')return base[i];
    const shape=spell(node);
    return recordShape(shape)?shape:base[i];
  });
}
