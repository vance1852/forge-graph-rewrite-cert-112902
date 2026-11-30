import { createHash } from 'node:crypto';

// 图 IR：{ nodes: [{id, op, args?, range?}], roots: [id] }。
// 物理共享通过“同一个 id 被多处引用”表达；消费者计数按引用次数（含 roots）。

export const I16_MIN = -32768;
export const I16_MAX = 32767;

export function validateGraph(graph, sig, { flavor } = {}) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.roots)) {
    throw new Error('图必须是 { nodes: [...], roots: [...] }');
  }
  const byId = new Map();
  for (const node of graph.nodes) {
    if (typeof node.id !== 'string' || node.id.length === 0) throw new Error('节点 id 必须是非空字符串');
    if (node.id.includes('~')) throw new Error(`节点 id 含有保留字符 ~：${node.id}`);
    if (byId.has(node.id)) throw new Error(`节点 id 重复：${node.id}`);
    if (typeof node.op !== 'string' || !sig.has(node.op)) throw new Error(`节点 ${node.id} 使用未声明的算子 ${node.op}`);
    byId.set(node.id, node);
  }
  for (const node of graph.nodes) {
    const args = node.args ?? [];
    const arity = sig.get(node.op);
    if (arity !== null && arity !== undefined && args.length !== arity) {
      throw new Error(`节点 ${node.id} 的算子 ${node.op} 需要 ${arity} 个参数，实际 ${args.length} 个`);
    }
    if (arity === null || arity === undefined) sig.set(node.op, args.length);
    for (const a of args) {
      if (!byId.has(a)) throw new Error(`节点 ${node.id} 引用了未定义的节点 ${a}`);
    }
    if (flavor === 'exact_i16' && node.op === 'input') {
      const r = node.range;
      if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isFinite)) {
        throw new Error(`exact_i16 例程的输入 ${node.id} 必须由 range 指定区间`);
      }
    }
  }
  for (const root of graph.roots) {
    if (!byId.has(root)) throw new Error(`根节点 ${root} 未定义`);
  }
  // 有向无环检查
  const color = new Map();
  const visit = id => {
    const c = color.get(id) ?? 0;
    if (c === 1) throw new Error(`图中存在环，涉及节点 ${id}`);
    if (c === 2) return;
    color.set(id, 1);
    for (const a of byId.get(id).args ?? []) visit(a);
    color.set(id, 2);
  };
  for (const node of graph.nodes) visit(node.id);
  return graph;
}

// 每个节点在全图中的引用次数（含被 roots 引用），按引用次数计（同一父节点引用两次算两次）。
export function consumerCounts(graph) {
  const counts = new Map();
  const bump = id => counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const node of graph.nodes) for (const a of node.args ?? []) bump(a);
  for (const r of graph.roots) bump(r);
  return counts;
}

// 规范形：从 roots 可达的子图做哈希 consing，得到与节点命名无关的规范串。
// 仅用于状态相等/去重/哈希，不参与重写（重写始终在物理图上进行）。
export function canonKey(graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const order = [];
  const seen = new Set();
  const visit = id => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = byId.get(id);
    if (!node) throw new Error(`图中引用了未定义的节点 ${id}`);
    for (const a of node.args ?? []) visit(a);
    order.push(id);
  };
  for (const r of graph.roots) visit(r);
  const keyOf = new Map();
  const keyToCode = new Map();
  let next = 0;
  for (const id of order) {
    const node = byId.get(id);
    const attr = node.range ? `@[${node.range[0]},${node.range[1]}]` : '';
    const key = `${node.op}(${(node.args ?? []).map(a => keyOf.get(a)).join(',')})${attr}`;
    if (!keyToCode.has(key)) keyToCode.set(key, `c${next++}`);
    keyOf.set(id, keyToCode.get(key));
  }
  const entries = [...keyToCode.entries()].map(([k, c]) => `${c}=${k}`);
  return `roots:${graph.roots.map(r => keyOf.get(r)).join(',')}|${entries.join(';')}`;
}

export function graphHash(graph) {
  return createHash('sha256').update(canonKey(graph)).digest('hex');
}

export function reachable(graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const keep = new Set();
  const visit = id => {
    if (keep.has(id)) return;
    keep.add(id);
    for (const a of byId.get(id).args ?? []) visit(a);
  };
  for (const r of graph.roots) visit(r);
  return { nodes: graph.nodes.filter(n => keep.has(n.id)), roots: [...graph.roots] };
}

// 回执图允许省略源图中未改动的节点；用源图把缺失的引用补全后再校验。
export function closeGraph(declared, source) {
  const srcById = new Map(source.nodes.map(n => [n.id, n]));
  const nodes = new Map();
  for (const n of declared.nodes ?? []) {
    nodes.set(n.id, { ...n, args: [...(n.args ?? [])] });
  }
  const fill = id => {
    if (nodes.has(id)) return;
    const src = srcById.get(id);
    if (!src) throw new Error(`回执图引用了未定义的节点 ${id}（源图中也不存在）`);
    nodes.set(id, { ...src, args: [...(src.args ?? [])] });
    for (const a of src.args ?? []) fill(a);
  };
  for (const n of [...nodes.values()]) for (const a of n.args ?? []) fill(a);
  for (const r of declared.roots ?? []) fill(r);
  return { nodes: [...nodes.values()], roots: [...(declared.roots ?? [])] };
}

export function unreachableNodes(graph) {
  return graph.nodes.length - reachable(graph).nodes.length;
}

// 区间传播：每个节点的数学结果区间；无法确定的算子得 null（前提按不满足处理）。
export function combineRanges(op, childRanges, node) {
  if (op === 'input') return node?.range ? [node.range[0], node.range[1]] : null;
  if (op === 'zero') return [0, 0];
  if (childRanges.some(r => r === null)) return null;
  if (op === 'add') return [childRanges[0][0] + childRanges[1][0], childRanges[0][1] + childRanges[1][1]];
  if (op === 'scale2') return [2 * childRanges[0][0], 2 * childRanges[0][1]];
  if (op === 'identity') return [childRanges[0][0], childRanges[0][1]];
  if (op === 'fuse2') {
    return [2 * (childRanges[0][0] + childRanges[1][0]), 2 * (childRanges[0][1] + childRanges[1][1])];
  }
  return null;
}

export function rangesOf(graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const memo = new Map();
  const visiting = new Set();
  const rangeOf = id => {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return null;
    visiting.add(id);
    const node = byId.get(id);
    const r = combineRanges(node.op, (node.args ?? []).map(rangeOf), node);
    visiting.delete(id);
    memo.set(id, r);
    return r;
  };
  for (const node of graph.nodes) rangeOf(node.id);
  return memo;
}

// 布局指标：从根出发的最长路径深度（关键路径）。
export function layoutDepth(graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const memo = new Map();
  const depth = id => {
    if (memo.has(id)) return memo.get(id);
    const node = byId.get(id);
    const d = 1 + Math.max(0, ...(node.args ?? []).map(depth));
    memo.set(id, d);
    return d;
  };
  return Math.max(0, ...graph.roots.map(depth));
}
