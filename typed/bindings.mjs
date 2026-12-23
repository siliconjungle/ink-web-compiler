// Lexical lookup for immutable captures in a single source file. A mutable,
// ambiguous, shadowed or nonlocal binding never turns into a guessed import.
import {ts} from '@ink/web-syntax';

const cache=new WeakMap();
function scope(node){
  if(cache.has(node))return cache.get(node);
  const table=new Map();
  function define(name,value=null){
    if(!name)return;
    if(ts.isIdentifier(name))table.set(name.text,table.has(name.text)?null:value);
    else if(ts.isObjectBindingPattern(name)||ts.isArrayBindingPattern(name)){
      for(const el of name.elements)if(ts.isBindingElement(el)){
        const key=el.propertyName??el.name;
        if(ts.isIdentifier(el.name)&&ts.isIdentifier(key)&&!el.dotDotDotToken&&!el.initializer&&
          value?.kind==='value'&&ts.isIdentifier(value.expr)&&value.expr.text==='Math'){
          define(el.name,{kind:'math',name:key.text,origin:value.expr});
        }else define(el.name);
      }
    }
  }
  if(ts.isFunctionLike(node)){
    for(const p of node.parameters)define(p.name);
    if(ts.isFunctionExpression(node)||ts.isFunctionDeclaration(node))define(node.name);
  }
  if(ts.isCatchClause(node))define(node.variableDeclaration?.name);
  if(ts.isForOfStatement(node)||ts.isForInStatement(node)||ts.isForStatement(node)){
    if(node.initializer&&ts.isVariableDeclarationList(node.initializer))
      for(const declaration of node.initializer.declarations)define(declaration.name);
  }
  if(ts.isSourceFile(node)||ts.isBlock(node)){
    for(const statement of node.statements){
      if(ts.isVariableStatement(statement)){
        const fixed=!!(statement.declarationList.flags&ts.NodeFlags.Const);
        for(const d of statement.declarationList.declarations)
          define(d.name,fixed&&d.initializer?{kind:'value',expr:d.initializer}:null);
      }else if(ts.isFunctionDeclaration(statement))define(statement.name,{kind:'helper',expr:statement});
      else if(ts.isClassDeclaration(statement))define(statement.name);
      else if(ts.isImportDeclaration(statement)){
        const clause=statement.importClause;
        if(!clause)continue;
        define(clause.name);
        const more=clause.namedBindings;
        if(more&&ts.isNamedImports(more))for(const el of more.elements)define(el.name);
        else if(more)define(more.name);
      }
    }
  }
  cache.set(node,table);
  return table;
}

export function bindingAt(node){
  if(!ts.isIdentifier(node))return null;
  for(let parent=node.parent;parent;parent=parent.parent){
    const table=scope(parent);
    if(table.has(node.text))return table.get(node.text);
  }
  return undefined;
}
export function intrinsic(node){
  if(!ts.isIdentifier(node))return;
  const item=bindingAt(node);
  if(item?.kind==='math'&&bindingAt(item.origin)===undefined)return item.name;
  if(item?.kind==='value'){
    const expr=item.expr;
    if(ts.isPropertyAccessExpression(expr)&&ts.isIdentifier(expr.expression)&&expr.expression.text==='Math'&&
       bindingAt(expr.expression)===undefined)return expr.name.text;
  }
}
export function resolvedFunction(node){
  const item=bindingAt(node);
  if(!item?.expr)return;
  const fn=item.expr;
  if(ts.isFunctionDeclaration(fn)||ts.isFunctionExpression(fn)||ts.isArrowFunction(fn))return fn;
}

// Return a direct enclosing parameter or lexical data binding. A declaration
// local to the kernel, imports, globals and functions are not extra inputs.
export function outerData(node,fn){
  if(!ts.isIdentifier(node))return;
  let outside=false;
  for(let parent=node.parent;parent;parent=parent.parent){
    if(scope(parent).has(node.text)){
      if(!outside)return;
      const named=d=>ts.isIdentifier(d.name)&&d.name.text===node.text;
      if(ts.isFunctionLike(parent))return parent.parameters.find(named);
      if(ts.isBlock(parent)||ts.isSourceFile(parent)){
        for(const statement of parent.statements){
          if(!ts.isVariableStatement(statement))continue;
          if(!(statement.declarationList.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const)))continue;
          const d=statement.declarationList.declarations.find(named);
          if(d&&!(d.initializer&&ts.isFunctionLike(d.initializer)))return d;
        }
      }
      return;
    }
    if(parent===fn)outside=true;
  }
}
