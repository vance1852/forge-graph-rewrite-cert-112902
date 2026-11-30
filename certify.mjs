import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  canonKey, closeGraph, graphHash, reachable, unreachableNodes, validateGraph,
} from './graph.mjs';
import {
  buildSignature, linkProgram, parseProgram, programHash, ruleHash,
} from './lang.mjs';
import { explore, pathTo, selectProduct } from './explore.mjs';
import { applyMatch, checkConditions, matchRule } from './rewrite.mjs';

export function loadProject(source, records) {
  const parsed = parseProgram(source);
  const sig = buildSignature(parsed, records);
  const program = linkProgram(parsed, sig);
  return { program, sig, flavor: program.types[0]?.flavor };
}

function resolveEdition(records, program, editionId) {
  const edition = (records.editions ?? []).find(e => e.id === editionId);
  if (!edition) throw new Error(`规则包版本 ${editionId} 不存在`);
  const rules = edition.rules.map(name => {
    const rule = program.rules.find(r => r.name === name);
    if (!rule) throw new Error(`版本 ${editionId} 引用了源声明中不存在的规则 ${name}`);
    return rule;
  });
  return { edition, rules };
}

function resolveTarget(records, targetName) {
  const target = records.targets?.[targetName];
  if (!target) throw new Error(`目标端 ${targetName} 不存在`);
  return target;
}

function sourceGraphOf(records) {
  return { nodes: records.nodes, roots: records.roots };
}

function cycleReport(cycle) {
  return {
    type: 'cycle',
    rules: cycle.rules,
    states: cycle.states.map(s => shortHash(s)),
    graphs: cycle.graphs.map(g => reachable(g)),
    detail: `合法重写存在回路：${cycle.rules.join(' → ')} 后回到先前状态`,
  };
}

function shortHash(key) {
  return createHash('sha256').update(key).digest('hex');
}

function summarizeBlocked(blocked) {
  const seen = new Map();
  for (const b of blocked) {
    for (const f of b.failures) {
      const k = `${b.rule}|${f.cond}`;
      if (!seen.has(k)) {
        seen.set(k, {
          rule: b.rule, cond: f.cond, at: b.at, detail: f.detail, occurrences: 0,
        });
      }
      seen.get(k).occurrences += 1;
    }
  }
  return [...seen.values()];
}

// ---------- 编译 ----------

export function compileProject({ source, records, editionId, targetName, bounds }) {
  const { program, sig, flavor } = loadProject(source, records);
  const { edition, rules } = resolveEdition(records, program, editionId);
  const target = resolveTarget(records, targetName);
  const sourceGraph = validateGraph(sourceGraphOf(records), sig, { flavor });
  const ctx = { target, targetName };
  const ex = explore(sourceGraph, rules, ctx, bounds);
  const selection = selectProduct(ex, target);
  const diagnostics = {
    cycles: dedupeCycles(ex.cycles).map(cycleReport),
    divergences: ex.divergences,
    blocked: summarizeBlocked(ex.blocked),
    truncated: ex.truncated,
  };
  if (!selection.chosen) {
    return {
      ok: false,
      reason: `目标 ${targetName} 下没有可装载的合法产物（所有范式都含有目标不支持的算子，或探索被截断）`,
      diagnostics,
    };
  }
  const path = pathTo(ex, selection.chosen.key);
  const steps = path.map((e, i) => ({
    step: i + 1, rule: e.rule, at: e.at, bind: e.bind,
    before: shortHash(e.from), after: shortHash(e.to),
  }));
  const product = selection.chosen.graph;
  const certificate = {
    kind: 'rewrite-certificate',
    version: 1,
    programHash: programHash(source),
    edition: {
      id: edition.id,
      rules: rules.map(r => r.name),
      ruleHashes: Object.fromEntries(rules.map(r => [r.name, ruleHash(r)])),
    },
    target: targetName,
    sourceHash: graphHash(sourceGraph),
    steps,
    productHash: graphHash(product),
    product,
    selection: {
      candidates: selection.candidates.map(c => ({
        hash: graphHash(c.graph), cost: c.cost, depth: c.depth, nodes: c.nodes,
      })),
      chosen: graphHash(product),
    },
    diagnostics,
  };
  // 编译自检：独立重放凭据，保证发出的凭据可被接收端复核
  const check = replayCertificate({ source, records, certificate });
  if (!check.ok) throw new Error(`编译自检失败：${check.reasons.join('；')}`);
  return { ok: true, product, certificate, diagnostics };
}

function dedupeCycles(cycles) {
  const seen = new Set();
  const out = [];
  for (const c of cycles) {
    const key = `${[...new Set(c.rules)].sort().join('|')}#${c.states.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
    if (out.length >= 8) break;
  }
  return out;
}

// ---------- 凭据重放（编译自检 / 接收端核验编译凭据） ----------

export function replayCertificate({ source, records, certificate }) {
  const reasons = [];
  try {
    const { program, sig, flavor } = loadProject(source, records);
    if (certificate.programHash !== programHash(source)) {
      reasons.push('凭据记录的源声明哈希与当前源声明不符');
    }
    const target = records.targets?.[certificate.target];
    if (!target) reasons.push(`目标端 ${certificate.target} 不存在`);
    const rules = [];
    for (const name of certificate.edition.rules) {
      const rule = program.rules.find(r => r.name === name);
      if (!rule) { reasons.push(`凭据引用的规则 ${name} 不在源声明中`); continue; }
      if (ruleHash(rule) !== certificate.edition.ruleHashes?.[name]) {
        reasons.push(`规则 ${name} 的当前内容与凭据记录的版本不符`);
      }
      rules.push(rule);
    }
    if (reasons.length) return { ok: false, reasons };
    let graph = validateGraph(sourceGraphOf(records), sig, { flavor });
    if (graphHash(graph) !== certificate.sourceHash) reasons.push('原图哈希与凭据不符');
    const ctx = { target, targetName: certificate.target };
    for (const step of certificate.steps) {
      const rule = rules.find(r => r.name === step.rule);
      if (!rule) { reasons.push(`第 ${step.step} 步的规则 ${step.rule} 不在凭据版本规则集中`); break; }
      const candidates = matchRule(rule, graph)
        .filter(m => m.root === step.at && isDeepStrictEqual(m.bind, step.bind));
      if (candidates.length !== 1) {
        reasons.push(`第 ${step.step} 步（${step.rule}）在节点 ${step.at} 无可行匹配`);
        break;
      }
      const chk = checkConditions(rule, candidates[0], graph, ctx);
      if (!chk.ok) {
        reasons.push(`第 ${step.step} 步（${step.rule}）前提不满足：${chk.failures.map(f => f.detail).join('；')}`);
        break;
      }
      graph = applyMatch(rule, candidates[0], graph, step.step - 1);
      if (graphHash(graph) !== step.after) {
        reasons.push(`第 ${step.step} 步（${step.rule}）的结果与凭据记录不符`);
        break;
      }
    }
    if (reasons.length) return { ok: false, reasons };
    if (graphHash(reachable(graph)) !== certificate.productHash) {
      reasons.push('重放最终产物与凭据记录不符');
    }
    const reach = reachable(graph);
    const bad = reach.nodes.map(n => n.op).filter(op => !target.ops.includes(op));
    if (bad.length) reasons.push(`产物包含目标 ${certificate.target} 不支持的算子：${[...new Set(bad)].join(',')}`);
    return { ok: reasons.length === 0, reasons };
  } catch (err) {
    return { ok: false, reasons: [...reasons, err.message] };
  }
}

// ---------- 接收端核验部署回执 ----------

export function verifyReceipt({ source, records, receipt, bounds }) {
  const reasons = [];
  try {
    const { program, sig, flavor } = loadProject(source, records);
    let rules, target;
    try {
      ({ rules } = resolveEdition(records, program, receipt.edition));
    } catch (err) {
      return { ok: false, reasons: [err.message], stepReport: [] };
    }
    try {
      target = resolveTarget(records, receipt.target);
    } catch (err) {
      return { ok: false, reasons: [err.message], stepReport: [] };
    }
    const sourceGraph = validateGraph(sourceGraphOf(records), sig, { flavor });
    let declared;
    try {
      declared = validateGraph(closeGraph(receipt.graph, sourceGraph), sig, { flavor });
    } catch (err) {
      return { ok: false, reasons: [`回执图不合法：${err.message}`], stepReport: [] };
    }
    const stray = unreachableNodes(declared);
    if (stray > 0) reasons.push(`回执图包含 ${stray} 个从根不可达的节点`);
    const declaredKey = canonKey(declared);
    const ctx = { target, targetName: receipt.target };
    // 独立核对：不轻信声明步骤，自行搜索一条从原图到回执图的合法变换路径
    const found = searchPath(sourceGraph, rules, ctx, declaredKey, bounds);
    if (!found) {
      reasons.push(`在规则包版本 ${receipt.edition} 下找不到从原图到回执图的合法变换路径`);
    }
    const reach = reachable(declared);
    const bad = reach.nodes.map(n => n.op).filter(op => !target.ops.includes(op));
    if (bad.length) {
      reasons.push(`回执图包含目标 ${receipt.target} 不支持的算子：${[...new Set(bad)].join(',')}`);
    }
    if (receipt.rootOps) {
      const actual = declared.roots.map(r => reach.nodes.find(n => n.id === r)?.op
        ?? declared.nodes.find(n => n.id === r)?.op);
      if (!isDeepStrictEqual(actual, receipt.rootOps)) {
        reasons.push(`回执声明的根算子 [${receipt.rootOps}] 与实际图 [${actual}] 不一致`);
      }
    }
    const stepReport = replayClaimedSteps(receipt.steps ?? [], rules, ctx, sourceGraph, declaredKey);
    return {
      ok: reasons.length === 0,
      reasons,
      path: found?.path ?? null,
      stepReport,
      declaredHash: graphHash(reach),
    };
  } catch (err) {
    return { ok: false, reasons: [...reasons, err.message], stepReport: [] };
  }
}

// 有界 BFS：寻找从原图到目标规范形的一条合法路径。
function searchPath(sourceGraph, rules, ctx, goalKey, bounds = {}) {
  const maxSteps = bounds.maxSteps ?? 32;
  const maxStates = bounds.maxStates ?? 2048;
  const startKey = canonKey(sourceGraph);
  if (startKey === goalKey) return { found: true, path: [] };
  const seen = new Set([startKey]);
  let frontier = [{ graph: sourceGraph, path: [] }];
  for (let depth = 0; depth < maxSteps && frontier.length; depth++) {
    const next = [];
    for (const { graph, path } of frontier) {
      for (const rule of rules) {
        for (const m of matchRule(rule, graph)) {
          const chk = checkConditions(rule, m, graph, ctx);
          if (!chk.ok) continue;
          const g2 = applyMatch(rule, m, graph, depth);
          const k2 = canonKey(g2);
          if (seen.has(k2)) continue;
          const p2 = [...path, { rule: rule.name, at: m.root, bind: { ...m.bind } }];
          if (k2 === goalKey) return { found: true, path: p2 };
          seen.add(k2);
          if (seen.size > maxStates) return null;
          next.push({ graph: g2, path: p2 });
        }
      }
    }
    frontier = next;
  }
  return null;
}

// 按回执声明的步骤逐步重放，定位无法批准的具体步骤。
function replayClaimedSteps(steps, rules, ctx, sourceGraph, goalKey) {
  const report = [];
  let graph = sourceGraph;
  for (let i = 0; i < steps.length; i++) {
    const name = steps[i];
    const rule = rules.find(r => r.name === name);
    if (!rule) {
      report.push({ step: i + 1, rule: name, ok: false, detail: `规则 ${name} 不在该版本规则集中` });
      return { ok: false, report };
    }
    const matches = matchRule(rule, graph);
    if (matches.length === 0) {
      report.push({ step: i + 1, rule: name, ok: false, detail: '当前图中没有可匹配的位置' });
      return { ok: false, report };
    }
    const failures = [];
    let applied = null;
    for (const m of matches) {
      const chk = checkConditions(rule, m, graph, ctx);
      if (chk.ok) { applied = m; break; }
      failures.push(...chk.failures);
    }
    if (!applied) {
      report.push({
        step: i + 1, rule: name, ok: false,
        detail: `前提不满足：${failures.map(f => f.detail).join('；')}`,
      });
      return { ok: false, report };
    }
    graph = applyMatch(rule, applied, graph, i);
    report.push({ step: i + 1, rule: name, ok: true, at: applied.root });
  }
  if (canonKey(graph) !== goalKey) {
    report.push({ step: 'final', ok: false, detail: '按声明步骤重放的结果与回执图不一致' });
    return { ok: false, report };
  }
  return { ok: true, report };
}

// ---------- 复审：规则包升级/下架后，旧产物在新版本下能否再批准 ----------

export function reapproveReceipt({ source, records, receipt, newEditionId, newTargetName, bounds }) {
  try {
    const { program, sig, flavor } = loadProject(source, records);
    const targetName = newTargetName ?? receipt.target;
    let rules, target;
    try {
      ({ rules } = resolveEdition(records, program, newEditionId));
      target = resolveTarget(records, targetName);
    } catch (err) {
      return { approved: false, failure: { step: 0, reason: err.message }, checkedSteps: [] };
    }
    const sourceGraph = validateGraph(sourceGraphOf(records), sig, { flavor });
    let declared;
    try {
      declared = validateGraph(closeGraph(receipt.graph, sourceGraph), sig, { flavor });
    } catch (err) {
      return { approved: false, failure: { step: 0, reason: `回执图不合法：${err.message}` }, checkedSteps: [] };
    }
    const declaredKey = canonKey(declared);
    const ctx = { target, targetName };
    // 新批准的关键问题：是否还有独立规则路径支撑相同结果
    const found = searchPath(sourceGraph, rules, ctx, declaredKey, bounds);
    if (found) {
      return {
        approved: true,
        basis: `规则包版本 ${newEditionId} 下仍存在独立规则路径支撑相同结果`,
        path: found.path,
        checkedSteps: found.path.map((p, i) => ({ step: i + 1, rule: p.rule, ok: true, at: p.at })),
      };
    }
    // 逐一定位：按旧路径（回执声明的步骤）在新版本下重放到哪一步为止
    const claimed = receipt.steps ?? [];
    const checkedSteps = [];
    let graph = sourceGraph;
    for (let i = 0; i < claimed.length; i++) {
      const name = claimed[i];
      const rule = rules.find(r => r.name === name);
      if (!rule) {
        return {
          approved: false,
          failure: {
            step: i + 1, rule: name,
            reason: `规则 ${name} 不在规则包版本 ${newEditionId} 中（已下架或更名），且不存在其他独立规则路径支撑相同结果`,
          },
          checkedSteps,
        };
      }
      const matches = matchRule(rule, graph);
      let applied = null;
      const failures = [];
      for (const m of matches) {
        const chk = checkConditions(rule, m, graph, ctx);
        if (chk.ok) { applied = m; break; }
        failures.push(...chk.failures);
      }
      if (!applied) {
        return {
          approved: false,
          failure: {
            step: i + 1, rule: name,
            reason: `前提或匹配失败：${failures.map(f => f.detail).join('；') || '当前图中没有可匹配的位置'}，且不存在其他独立规则路径支撑相同结果`,
          },
          checkedSteps,
        };
      }
      graph = applyMatch(rule, applied, graph, i);
      checkedSteps.push({ step: i + 1, rule: name, ok: true, at: applied.root });
    }
    if (canonKey(graph) === declaredKey) {
      return { approved: true, basis: '旧路径在新版本下仍可逐步批准', path: claimed, checkedSteps };
    }
    return {
      approved: false,
      failure: {
        step: claimed.length,
        reason: '旧路径重放结果与回执图不一致，且不存在其他独立规则路径支撑相同结果',
      },
      checkedSteps,
    };
  } catch (err) {
    return { approved: false, failure: { step: 0, reason: err.message }, checkedSteps: [] };
  }
}

// ---------- 诊断：回路 / 分歧 / 被前提阻挡的规则 ----------

export function applyControl(records, control) {
  const variant = structuredClone(records);
  if (control?.range) {
    for (const node of variant.nodes) {
      if (node.op === 'input') node.range = [...control.range];
    }
  }
  return variant;
}

export function diagnose({ source, records, editionId, targetName, controlId, bounds }) {
  const notes = [];
  let variant = records;
  let control = null;
  if (controlId) {
    control = (records.controls ?? []).find(c => c.id === controlId);
    if (!control) throw new Error(`对照 ${controlId} 不存在`);
    variant = applyControl(records, control);
    if (control.target) targetName = control.target;
    notes.push(`已应用对照 ${controlId}`);
  }
  const { program, sig, flavor } = loadProject(source, variant);
  const { rules } = resolveEdition(variant, program, editionId);
  const target = resolveTarget(variant, targetName);
  const ctx = { target, targetName };
  const sourceGraph = validateGraph(sourceGraphOf(variant), sig, { flavor });

  const exSource = explore(sourceGraph, rules, ctx, bounds);
  // 除源图外，再从每条规则左手侧实例化出的最小见证图探索，
  // 以便指出“哪份具体图 + 哪些源规则”会构成回路或分歧。
  const seedRuns = rules.map(rule => ({
    rule: rule.name,
    ex: explore(seedGraphFromLhs(rule), rules, ctx, bounds),
  }));
  const allCycles = dedupeCycles([
    ...exSource.cycles,
    ...seedRuns.flatMap(s => s.ex.cycles),
  ]);
  const divergences = [...exSource.divergences];
  const seenPairs = new Set(divergences.map(d => [...d.rules].sort().join('|')));
  for (const d of seedRuns.flatMap(s => s.ex.divergences)) {
    const k = [...d.rules].sort().join('|');
    if (!seenPairs.has(k)) { seenPairs.add(k); divergences.push(d); }
  }
  const blocked = summarizeBlocked([
    ...exSource.blocked,
    ...seedRuns.flatMap(s => s.ex.blocked),
  ]);
  if (exSource.truncated || seedRuns.some(s => s.ex.truncated)) {
    notes.push('探索在给定范围内被截断，分歧/回路结论仅限于该范围');
  }
  return {
    target: targetName,
    control: controlId ?? null,
    notes,
    cycles: allCycles.map(cycleReport),
    divergences,
    blocked,
  };
}

// 由规则左手侧实例化最小见证图：变量 => 新的 input 节点（区间 [0,0]，使 inside_exact 可判），
// 同名变量共享同一节点。
export function seedGraphFromLhs(rule) {
  const nodes = [];
  const varNodes = new Map();
  let constCount = 0;
  let opCount = 0;
  const build = pat => {
    if (pat.kind === 'var') {
      if (!varNodes.has(pat.name)) {
        const id = `p${varNodes.size}`;
        nodes.push({ id, op: 'input', range: [0, 0] });
        varNodes.set(pat.name, id);
      }
      return varNodes.get(pat.name);
    }
    if (pat.kind === 'const') {
      const id = `c${constCount++}`;
      nodes.push({ id, op: pat.op, args: [] });
      return id;
    }
    const args = pat.args.map(build);
    const id = `n${opCount++}`;
    nodes.push({ id, op: pat.op, args });
    return id;
  };
  const root = build(rule.lhs);
  return { nodes, roots: [root] };
}
