import { canonKey, layoutDepth, reachable } from './graph.mjs';
import { applyMatch, checkConditions, matchRule } from './rewrite.mjs';

// 有界探索：从初始图出发枚举全部合法重写序列（每条边都经前提检查）。
// 产出：状态图、范式列表、回路见证、分歧见证、被前提阻挡的匹配。
export function explore(startGraph, rules, ctx, bounds = {}) {
  const maxSteps = bounds.maxSteps ?? 32;
  const maxStates = bounds.maxStates ?? 2048;
  const states = new Map(); // key -> { graph, depth }
  const edges = []; // { from, to, rule, at, bind }
  const normals = [];
  const cycles = [];
  const blocked = [];
  const parent = new Map(); // key -> { from, edge }
  const appByState = new Map(); // key -> [{ rule, match, to }]
  let truncated = false;

  const startKey = canonKey(startGraph);
  states.set(startKey, { graph: startGraph, depth: 0 });
  const stackKeys = [];
  const stackEdges = [];
  const onStack = new Set();

  function dfs(key, depth) {
    if (states.size > maxStates) { truncated = true; return; }
    const { graph } = states.get(key);
    const applic = [];
    for (const rule of rules) {
      for (const m of matchRule(rule, graph)) {
        const chk = checkConditions(rule, m, graph, ctx);
        if (chk.ok) applic.push({ rule, match: m });
        else blocked.push({ state: key, rule: rule.name, at: m.root, failures: chk.failures });
      }
    }
    if (applic.length === 0) { normals.push(key); appByState.set(key, []); return; }
    if (depth >= maxSteps) { truncated = true; appByState.set(key, []); return; }
    onStack.add(key);
    stackKeys.push(key);
    const entries = [];
    for (const { rule, match } of applic) {
      const next = applyMatch(rule, match, graph, depth);
      const nextKey = canonKey(next);
      const edge = { from: key, to: nextKey, rule: rule.name, at: match.root, bind: { ...match.bind } };
      edges.push(edge);
      entries.push({ rule, match, to: nextKey });
      if (onStack.has(nextKey)) {
        const idx = stackKeys.indexOf(nextKey);
        cycles.push({
          rules: [...stackEdges.slice(idx).map(e => e.rule), rule.name],
          states: [...stackKeys.slice(idx), nextKey],
          graphs: [...stackKeys.slice(idx).map(k => states.get(k).graph), next],
        });
        continue;
      }
      if (!states.has(nextKey)) {
        states.set(nextKey, { graph: next, depth: depth + 1 });
        parent.set(nextKey, { from: key, edge });
        stackEdges.push(edge);
        dfs(nextKey, depth + 1);
        stackEdges.pop();
      }
    }
    appByState.set(key, entries);
    onStack.delete(key);
    stackKeys.pop();
  }
  dfs(startKey, 0);

  const divergences = findDivergences(states, edges, normals, appByState);
  return { states, edges, normals, cycles, divergences, blocked, truncated, parent, startKey };
}

// 分歧（临界对）：同一位置有两条可用规则且匹配重叠；
// 若两个分支的后代集合相交则可收敛（冲突保留，不报告），否则给出具体图与源规则。
function findDivergences(states, edges, normals, appByState) {
  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  const descCache = new Map();
  const descendants = start => {
    if (descCache.has(start)) return descCache.get(start);
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const k = queue.pop();
      for (const to of adj.get(k) ?? []) {
        if (!seen.has(to)) { seen.add(to); queue.push(to); }
      }
    }
    descCache.set(start, seen);
    return seen;
  };
  const normalSet = new Set(normals);
  const out = [];
  const reported = new Set();
  for (const [key, apps] of appByState) {
    for (let i = 0; i < apps.length; i++) {
      for (let j = i + 1; j < apps.length; j++) {
        const A = apps[i], B = apps[j];
        if (A.rule.name === B.rule.name) continue;
        const nodesA = new Set([A.match.root, ...A.match.internal]);
        const overlap = [B.match.root, ...B.match.internal].some(id => nodesA.has(id));
        if (!overlap) continue;
        const dA = descendants(A.to);
        const dB = descendants(B.to);
        if ([...dA].some(k => dB.has(k))) continue; // 可收敛的冲突保留
        const pairKey = [A.rule.name, B.rule.name].sort().join('|');
        if (reported.has(pairKey)) continue;
        reported.add(pairKey);
        out.push({
          type: 'divergence',
          rules: [A.rule.name, B.rule.name],
          state: key,
          graph: states.get(key).graph,
          branches: [
            { rule: A.rule.name, normals: [...dA].filter(k => normalSet.has(k)) },
            { rule: B.rule.name, normals: [...dB].filter(k => normalSet.has(k)) },
          ],
          detail: `规则 ${A.rule.name} 与 ${B.rule.name} 在同一位置重叠，两个分支在给定范围内无法重新汇合`,
        });
      }
    }
  }
  return out;
}

// 产物优选：候选全部是经合法重写到达的范式（已证实等价），
// 只比较布局与成本；平局时按规范串字典序，保证两次构建选择一致。
export function selectProduct(exploration, target) {
  const candidates = [];
  for (const key of new Set(exploration.normals)) {
    const graph = exploration.states.get(key).graph;
    const reach = reachable(graph);
    const ops = reach.nodes.map(n => n.op);
    if (!ops.every(op => target.ops.includes(op))) continue; // 目标端算子受限
    const cost = ops.reduce((sum, op) => sum + (target.costs?.[op] ?? 0), 0);
    candidates.push({ key, graph: reach, cost, depth: layoutDepth(reach), nodes: reach.nodes.length });
  }
  candidates.sort((a, b) =>
    a.cost - b.cost || a.depth - b.depth || a.nodes - b.nodes || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { chosen: candidates[0] ?? null, candidates };
}

// 从父指针重建到指定状态的重写路径（边序列）。
export function pathTo(exploration, key) {
  const path = [];
  let cur = key;
  while (exploration.parent.has(cur)) {
    const { from, edge } = exploration.parent.get(cur);
    path.push(edge);
    cur = from;
  }
  return path.reverse();
}
