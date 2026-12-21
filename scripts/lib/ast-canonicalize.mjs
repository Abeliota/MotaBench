// 把 ES5 风格的 JS 源码解析为 AST，并做"与压缩无关"的规范化：
//  - 局部绑定（函数参数、var、函数声明名、catch 参数）按声明顺序 α-改名为 _vN
//  - 字面量只保留值（忽略引号风格、数字写法）；对象字面量的键排序
//  - 丢弃位置信息与原始文本
// 规范化后的每条顶层语句序列化为字符串，用于比较"可读源码"与"实际执行的压缩文件"是否等价。
import * as acorn from 'acorn';

function canonicalizeAst(program) {
  const scopes = [];

  function newScope() {
    const scope = { bindings: new Map(), parent: scopes[scopes.length - 1] };
    scopes.push(scope);
    return scope;
  }
  function endScope() {
    scopes.pop();
  }
  function declare(name) {
    if (name == null) return;
    const scope = scopes[scopes.length - 1];
    if (!scope.bindings.has(name)) scope.bindings.set(name, `_v${scope.bindings.size + 1}`);
  }
  function resolve(name) {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const b = scopes[i].bindings.get(name);
      if (b) return b;
    }
    return null;
  }

  // 收集函数体内 var 提升的声明名（按出现顺序；不进入嵌套函数）
  function hoistedDeclarations(body) {
    const names = [];
    const visit = (node) => {
      if (!node || typeof node.type !== 'string') return;
      if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') return;
      if (node.type === 'VariableDeclaration' && node.kind === 'var') {
        for (const d of node.declarations) if (d.id.type === 'Identifier') names.push(d.id.name);
      }
      for (const key of Object.keys(node)) {
        if (key === 'start' || key === 'end' || key === 'type') continue;
        const v = node[key];
        if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && visit(c));
        else if (v && typeof v.type === 'string') visit(v);
      }
    };
    for (const stmt of body) visit(stmt);
    return names;
  }

  const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  // 属性访问统一为一种写法：合法标识符用 .name，其余用 ["literal"]
  function memberProperty(computed, property) {
    if (property.type === 'Literal' && typeof property.value === 'string') {
      // 同时覆盖 {"a": 1} 与 x["a"]
      if (IDENT.test(property.value)) return { computed: false, property: { type: 'Identifier', name: property.value } };
      return { computed: true, property: { type: 'Literal', value: property.value, regex: null } };
    }
    if (!computed) return { computed: false, property: { type: 'Identifier', name: property.name } };
    return { computed: true, property: transform(property) };
  }

  function keyOf(p) {
    const { property } = memberProperty(p.computed, p.key);
    return property;
  }

  // 单语句块与裸语句等价（压缩器会给 if/for/while 的分支补花括号）
  function body(node) {
    const t = transform(node);
    if (t.type === 'BlockStatement' && t.body.length === 1) return t.body[0];
    return t;
  }

  function transform(node) {
    if (!node || typeof node.type !== 'string') return null;
    switch (node.type) {
      case 'Program':
        return { type: 'Program', body: node.body.map(transform) };
      case 'FunctionDeclaration':
      case 'FunctionExpression': {
        newScope();
        if (node.id) declare(node.id.name); // 具名函数表达式在自身作用域可见
        for (const p of node.params) if (p.type === 'Identifier') declare(p.name);
        for (const name of hoistedDeclarations(node.body.body)) declare(name);
        const out = {
          type: 'Function',
          id: node.id ? resolve(node.id.name) : null,
          params: node.params.map(transform),
          body: { type: 'BlockStatement', body: node.body.body.map(transform) },
        };
        endScope();
        return out;
      }
      case 'IfStatement':
        return {
          type: 'IfStatement',
          test: transform(node.test),
          consequent: body(node.consequent),
          alternate: node.alternate ? body(node.alternate) : null,
        };
      case 'ForStatement':
        return { type: 'ForStatement', init: transform(node.init), test: transform(node.test), update: transform(node.update), body: body(node.body) };
      case 'ForInStatement':
        return { type: 'ForInStatement', left: transform(node.left), right: transform(node.right), body: body(node.body) };
      case 'WhileStatement':
        return { type: 'WhileStatement', test: transform(node.test), body: body(node.body) };
      case 'DoWhileStatement':
        return { type: 'DoWhileStatement', body: body(node.body), test: transform(node.test) };
      case 'SwitchCase': {
        // case 内的单个块语句与裸语句等价
        let consequent = node.consequent.map(transform);
        if (consequent.length === 1 && consequent[0].type === 'BlockStatement') consequent = consequent[0].body;
        return { type: 'SwitchCase', test: node.test ? transform(node.test) : null, consequent };
      }
      case 'BinaryExpression':
        if (node.operator === '+') {
          // 常量字符串拼接折叠："a" + "b" === "ab"
          const l = transform(node.left);
          const r = transform(node.right);
          if (l.type === 'Literal' && r.type === 'Literal' && typeof l.value === 'string' && typeof r.value === 'string') {
            return { type: 'Literal', value: l.value + r.value, regex: null };
          }
          return { type: 'BinaryExpression', operator: node.operator, left: l, right: r };
        }
        break;
      case 'Identifier':
        return { type: 'Identifier', name: resolve(node.name) || node.name };
      case 'Literal':
        return { type: 'Literal', value: node.value, regex: node.regex || null };
      case 'ObjectExpression': {
        const props = node.properties.map((p) => ({ key: keyOf(p), value: transform(p.value), kind: p.kind, computed: !!p.computed }));
        props.sort((a, b) => JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)));
        return { type: 'ObjectExpression', properties: props };
      }
      case 'Property':
        return { type: 'Property', key: keyOf(node), value: transform(node.value), kind: node.kind, computed: !!node.computed };
      case 'MemberExpression': {
        const { computed, property } = memberProperty(node.computed, node.property);
        return { type: 'MemberExpression', object: transform(node.object), property, computed };
      }
      case 'CatchClause': {
        newScope();
        if (node.param && node.param.type === 'Identifier') declare(node.param.name);
        const out = { type: 'CatchClause', param: transform(node.param), body: transform(node.body) };
        endScope();
        return out;
      }
      case 'VariableDeclarator':
        return { type: 'VariableDeclarator', id: transform(node.id), init: transform(node.init) };
      case 'LabeledStatement':
        return { type: 'LabeledStatement', label: { type: 'Identifier', name: node.label.name }, body: transform(node.body) };
      case 'BreakStatement':
      case 'ContinueStatement':
        return { type: node.type, label: node.label ? { type: 'Identifier', name: node.label.name } : null };
      default:
        break;
    }
    // 其余节点：递归转换所有子节点
    const out = { type: node.type };
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range' || key === 'raw' || key === 'rawValue') continue;
      const v = node[key];
      if (Array.isArray(v)) out[key] = v.map((c) => (c && typeof c.type === 'string' ? transform(c) : c));
      else if (v && typeof v.type === 'string') out[key] = transform(v);
      else out[key] = v;
    }
    return out;
  }

  return transform(program);
}

/** 把源码解析为顶层语句的规范化字符串数组。 */
export function canonicalProgram(source) {
  const program = acorn.parse(source, { ecmaVersion: 5, allowReserved: true });
  const canon = canonicalizeAst(program);
  return program.body.map((stmt, index) => {
    const head = source.slice(stmt.start, Math.min(stmt.end, stmt.start + 160));
    let label = head.slice(0, 60);
    let m = /^function\s+([\w$]+)/.exec(head);
    if (m) label = `function ${m[1]}`;
    else if ((m = /^((?:[\w$]+\.)*[\w$]+)\s*=\s*function/.exec(head))) label = m[1];
    else if ((m = /^((?:[\w$]+\.)*[\w$]+)\s*=/.exec(head))) label = `${m[1]} (data)`;
    return { index, label, canonical: JSON.stringify(canon.body[index]) };
  });
}
