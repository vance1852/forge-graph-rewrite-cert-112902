import { I16_MAX, I16_MIN, combineRanges, consumerCounts, rangesOf } from './graph.mjs';

// 匹配：模式树对图节点做结构匹配。同名变量重复出现时必须绑定同一节点；
// 内部节点允许有匹配之外的消费者（物理共享），是否可消去由重写阶段判定。
export function matchRule(rule, graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const ids = graph.nodes.map(n => n.id).sort();
  const out = [];
  for (const id of ids) {
    const bind = {};
    const internal = [];
    if (matchPattern(rule.lhs, id, byId, bind, internal, true)) {
      out.push({ root: id, bind, internal: [...new Set(internal)] });
    }
  }
  return out;
}

function matchPattern(pat, nodeId, byId, bind, internal, isRoot) {
  const node = byId.get(nodeId);
  if (!node) return false;
  if (pat.kind === 'var') {
    if (pat.name in bind) return bind[pat.name] === nodeId; // 同名匹配项必须指同一值
    bind[pat.name] = nodeId;
    return true;
  }
  if (node.op !== pat.op) return false;
  const args = node.args ?? [];
  if (args.length !== pat.args.length) return false;
  if (!isRoot) internal.push(nodeId);
  for (let i = 0; i < pat.args.length; i++) {
    if (!matchPattern(pat.args[i], args[i], byId, bind, internal, false)) return false;
  }
  return true;
}

// 前提求值：inside_exact（每步数学结果在 i16 内）、one_use（全图引用数为 1）、
// portable（目标端不原生支持本规则左手侧所含算子，需要可移植展开）。
export function checkConditions(rule, match, graph, ctx) {
  const failures = [];
  for (const cond of rule.conditions) {
    if (cond.kind === 'inside_exact') checkInsideExact(rule, match, graph, failures);
    else if (cond.kind === 'one_use') checkOneUse(cond, match, graph, failures);
    else if (cond.kind === 'portable') checkPortable(rule, ctx, failures);
    else failures.push({ cond: cond.kind, detail: `未知前提 ${cond.kind}` });
  }
  return { ok: failures.length === 0, failures };
}

function checkInsideExact(rule, match, graph, failures) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const rng = rangesOf(graph);
  const involved = [match.root, ...match.internal];
  for (const id of involved) {
    const r = rng.get(id);
    if (!r || r[0] < I16_MIN || r[1] > I16_MAX) {
      const node = byId.get(id);
      failures.push({
        cond: 'inside_exact',
        detail: `节点 ${id}(${node.op}) 的数学结果 ${r ? `[${r[0]},${r[1]}]` : '无法确定'} 不在 i16 内`,
      });
    }
  }
  // 右手侧实例的每步数学结果同样必须在 i16 内
  const rhsRanges = [];
  const evalPat = pat => {
    if (pat.kind === 'var') return rng.get(match.bind[pat.name]) ?? null;
    const child = pat.args.map(evalPat);
    const r = combineRanges(pat.op, child, null);
    if (pat.kind === 'op') rhsRanges.push({ pat, r });
    return r;
  };
  evalPat(rule.rhs);
  for (const { pat, r } of rhsRanges) {
    if (!r || r[0] < I16_MIN || r[1] > I16_MAX) {
      failures.push({
        cond: 'inside_exact',
        detail: `规则右侧 ${pat.op} 的数学结果 ${r ? `[${r[0]},${r[1]}]` : '无法确定'} 不在 i16 内`,
      });
    }
  }
}

function checkOneUse(cond, match, graph, failures) {
  const counts = consumerCounts(graph);
  for (const v of cond.vars) {
    const id = match.bind[v];
    const c = counts.get(id) ?? 0;
    if (c !== 1) {
      failures.push({
        cond: 'one_use',
        detail: `one_use 要求 ${v}=${id} 在全图引用数为 1，实际为 ${c}（物理共享产生了额外消费者）`,
      });
    }
  }
}

function checkPortable(rule, ctx, failures) {
  const lhsOps = new Set();
  const collect = pat => {
    if (pat.kind !== 'var') { lhsOps.add(pat.op); pat.args.forEach(collect); }
  };
  collect(rule.lhs);
  const native = [...lhsOps].filter(op => ctx.target.ops.includes(op));
  if (native.length > 0) {
    failures.push({
      cond: 'portable',
      detail: `目标 ${ctx.targetName} 原生支持 ${native.join(',')}，无需可移植展开`,
    });
  }
}

// 应用重写（写时复制）：
// - 实例化右手侧（变量 => 绑定的既有节点，重复变量 => 物理共享同一节点）；
// - 匹配根的全部消费者改指新根；
// - 被匹配的内部节点若仍有匹配之外的消费者（物理共享）则保留，绝不静默删除。
export function applyMatch(rule, match, graph, stepTag) {
  const nodes = new Map();
  for (const n of graph.nodes) nodes.set(n.id, { ...n, args: [...(n.args ?? [])] });
  let counter = 0;
  const freshId = () => {
    let id;
    do { id = `~${stepTag}~${counter++}`; } while (nodes.has(id));
    return id;
  };
  const instantiate = pat => {
    if (pat.kind === 'var') return match.bind[pat.name];
    const id = freshId();
    const args = pat.args.map(instantiate);
    nodes.set(id, { id, op: pat.op, args });
    return id;
  };
  const newRoot = instantiate(rule.rhs);
  // 改指消费者（含 roots）
  for (const node of nodes.values()) {
    node.args = node.args.map(a => (a === match.root ? newRoot : a));
  }
  const roots = graph.roots.map(r => (r === match.root ? newRoot : r));
  // 消去判定：匹配到的算子节点中，凡仍有匹配外消费者、被变量绑定或被 roots 引用的，一律保留；
  // 被保留节点引用的匹配节点同样保留（不动点）。
  const matched = new Set([match.root, ...match.internal]);
  const bound = new Set(Object.values(match.bind));
  const rootSet = new Set(roots);
  const kept = new Set();
  for (const id of matched) {
    const external = [...nodes.values()].some(n => !matched.has(n.id) && n.args.includes(id));
    if (external || bound.has(id) || rootSet.has(id)) kept.add(id);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of matched) {
      if (kept.has(id)) continue;
      const usedByKept = [...kept].some(k => nodes.get(k)?.args.includes(id));
      if (usedByKept) { kept.add(id); changed = true; }
    }
  }
  for (const id of matched) if (!kept.has(id)) nodes.delete(id);
  return { nodes: [...nodes.values()], roots };
}
