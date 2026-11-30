import { createHash } from 'node:crypto';

// 规则语言：类型声明 + 局部图重写规则。
//   type Vec[4] exact_i16
//   rule unpack: scale2(add(a,b)) => add(scale2(a),scale2(b)) if inside_exact
// 模式中重复出现的同名变量必须绑定到同一个节点（非线性模式）；
// 裸标识符是变量还是零元算子，由算子签名表在 link 阶段决定。

export function parseProgram(source) {
  const text = String(source);
  const types = [];
  const rules = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('type ')) types.push(parseTypeLine(line, i + 1));
    else if (line.startsWith('rule ')) rules.push(parseRuleLine(line, i + 1));
    else throw new Error(`第 ${i + 1} 行无法解析：${line}`);
  }
  if (rules.length === 0) throw new Error('源声明中没有任何规则');
  const seen = new Set();
  for (const rule of rules) {
    if (seen.has(rule.name)) throw new Error(`规则 ${rule.name} 重复定义`);
    seen.add(rule.name);
  }
  return { types, rules, source: text };
}

function parseTypeLine(line, lineNo) {
  const m = /^type\s+([A-Za-z_]\w*)\s*((?:\[\d+\])*)\s+([A-Za-z_]\w*)$/.exec(line);
  if (!m) throw new Error(`第 ${lineNo} 行类型声明无法解析：${line}`);
  const dims = [...m[2].matchAll(/\[(\d+)\]/g)].map(x => Number(x[1]));
  if (dims.some(d => !Number.isInteger(d) || d <= 0)) {
    throw new Error(`第 ${lineNo} 行类型维度必须为正整数：${line}`);
  }
  return { name: m[1], dims, flavor: m[3], line: lineNo };
}

function parseRuleLine(line, lineNo) {
  const m = /^rule\s+([A-Za-z_]\w*)\s*:\s*(.+?)\s*=>\s*(.+)$/.exec(line);
  if (!m) throw new Error(`第 ${lineNo} 行规则无法解析：${line}`);
  let rhsText = m[3];
  let condText = null;
  const splitAt = topLevelIf(rhsText);
  if (splitAt >= 0) {
    condText = rhsText.slice(splitAt).replace(/^\s*if\s+/, '');
    rhsText = rhsText.slice(0, splitAt);
  }
  const lhs = parsePattern(m[2], lineNo);
  const rhs = parsePattern(rhsText.trim(), lineNo);
  const conditions = condText ? parseConditions(condText, lineNo) : [];
  return { name: m[1], lhs, rhs, conditions, line: lineNo };
}

// 找到顶层（不在括号内）的 " if " 分隔位置。
function topLevelIf(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && /\s/.test(ch) && text.slice(i + 1, i + 3) === 'if' && /\s/.test(text[i + 3] ?? ' ')) {
      return i;
    }
  }
  return -1;
}

function parsePattern(text, lineNo) {
  let i = 0;
  const fail = msg => { throw new Error(`第 ${lineNo} 行模式解析失败：${msg}（${text}）`); };
  function skip() { while (i < text.length && /\s/.test(text[i])) i++; }
  function ident() {
    skip();
    const m = /^[A-Za-z_]\w*/.exec(text.slice(i));
    if (!m) fail('应为标识符');
    i += m[0].length;
    return m[0];
  }
  function pattern() {
    const name = ident();
    skip();
    if (text[i] === '(') {
      i++;
      const args = [];
      skip();
      if (text[i] !== ')') {
        args.push(pattern());
        skip();
        while (text[i] === ',') { i++; args.push(pattern()); skip(); }
      }
      if (text[i] !== ')') fail('缺少 )');
      i++;
      return { kind: 'op', op: name, args };
    }
    return { kind: 'ref', name };
  }
  const result = pattern();
  skip();
  if (i !== text.length) fail(`存在多余内容（位置 ${i}）`);
  return result;
}

function parseConditions(text, lineNo) {
  return splitTopLevel(text, ',').map(part => {
    const t = part.trim();
    let m = /^one_use\(\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*\)$/.exec(t);
    if (m) return { kind: 'one_use', vars: m[1].split(',').map(v => v.trim()) };
    m = /^(inside_exact|portable)$/.exec(t);
    if (m) return { kind: m[1] };
    throw new Error(`第 ${lineNo} 行未知前提条件：${t}`);
  });
}

function splitTopLevel(text, sep) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === sep && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

// 算子签名表：op -> 元数（null 表示名称已知、元数待图中出现时确定）。
export function buildSignature(parsed, records) {
  const sig = new Map();
  const learn = (op, arity, from) => {
    const cur = sig.get(op);
    if (cur === undefined || cur === null) sig.set(op, arity);
    else if (cur !== arity) throw new Error(`算子 ${op} 的元数不一致：${from} 给出 ${arity}，此前为 ${cur}`);
  };
  for (const node of records.nodes ?? []) learn(node.op, (node.args ?? []).length, '业务记录图');
  for (const [name, target] of Object.entries(records.targets ?? {})) {
    for (const op of target.ops ?? []) if (!sig.has(op)) sig.set(op, null);
    void name;
  }
  for (const rule of parsed.rules) {
    for (const pat of [rule.lhs, rule.rhs]) {
      walkPattern(pat, p => { if (p.kind === 'op') learn(p.op, p.args.length, `规则 ${rule.name}`); });
    }
  }
  return sig;
}

export function walkPattern(pat, fn) {
  fn(pat);
  if (pat.kind === 'op') for (const a of pat.args) walkPattern(a, fn);
}

// 解析裸标识符：已知零元算子 => 常量模式；否则 => 变量。并做规则级校验。
export function linkProgram(parsed, sig) {
  const resolve = (pat, where) => {
    if (pat.kind === 'ref') {
      if (sig.has(pat.name)) {
        const arity = sig.get(pat.name);
        if (arity !== 0 && arity !== null) {
          throw new Error(`${where}：算子 ${pat.name} 需要 ${arity} 个参数，不能作为值引用`);
        }
        sig.set(pat.name, 0);
        return { kind: 'const', op: pat.name, args: [] };
      }
      return { kind: 'var', name: pat.name };
    }
    return { kind: 'op', op: pat.op, args: pat.args.map(a => resolve(a, where)) };
  };
  const rules = parsed.rules.map(rule => {
    const lhs = resolve(rule.lhs, `规则 ${rule.name} 左手侧`);
    const rhs = resolve(rule.rhs, `规则 ${rule.name} 右手侧`);
    const lhsVars = new Set();
    walkPattern(lhs, p => { if (p.kind === 'var') lhsVars.add(p.name); });
    walkPattern(rhs, p => {
      if (p.kind === 'var' && !lhsVars.has(p.name)) {
        throw new Error(`规则 ${rule.name} 右手侧出现未在左手侧绑定的变量 ${p.name}`);
      }
    });
    for (const cond of rule.conditions) {
      if (cond.kind === 'one_use') {
        for (const v of cond.vars) {
          if (!lhsVars.has(v)) throw new Error(`规则 ${rule.name} 的 one_use 引用了未绑定变量 ${v}`);
        }
      }
    }
    return { ...rule, lhs, rhs };
  });
  return { ...parsed, rules };
}

export function serializePattern(pat) {
  if (pat.kind === 'var') return pat.name;
  if (pat.kind === 'const') return pat.op;
  return `${pat.op}(${pat.args.map(serializePattern).join(',')})`;
}

export function canonicalRule(rule) {
  const conds = rule.conditions.map(c => c.kind === 'one_use' ? `one_use(${c.vars.join(',')})` : c.kind);
  const suffix = conds.length ? ` if ${conds.join(', ')}` : '';
  return `rule ${rule.name}: ${serializePattern(rule.lhs)} => ${serializePattern(rule.rhs)}${suffix}`;
}

export function ruleHash(rule) {
  return createHash('sha256').update(canonicalRule(rule)).digest('hex');
}

export function programHash(source) {
  return createHash('sha256').update(String(source)).digest('hex');
}
