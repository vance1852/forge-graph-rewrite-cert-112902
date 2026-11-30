import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';
import { buildSignature, linkProgram, parseProgram } from './lang.mjs';
import { canonKey, consumerCounts, validateGraph } from './graph.mjs';
import { applyMatch, checkConditions, matchRule } from './rewrite.mjs';
import {
  applyControl, compileProject, diagnose, loadProject, reapproveReceipt,
  replayCertificate, seedGraphFromLhs, verifyReceipt,
} from './certify.mjs';

async function project() {
  const { source, records } = await readInput();
  return { source, records, ...loadProject(source, records) };
}

const sourceGraphOf = records => ({ nodes: records.nodes, roots: records.roots });

test('规则语言：解析类型声明、规则与前提条件', async () => {
  const { program } = await project();
  assert.equal(program.types[0].flavor, 'exact_i16');
  assert.deepEqual(program.types[0].dims, [4]);
  assert.equal(program.rules.length, 4);
  const [unpack, pack, simplify, lower] = program.rules;
  assert.deepEqual(unpack.conditions.map(c => c.kind), ['inside_exact']);
  assert.deepEqual(pack.conditions, [{ kind: 'one_use', vars: ['a', 'b'] }]);
  assert.equal(simplify.conditions.length, 0);
  assert.deepEqual(lower.conditions.map(c => c.kind), ['portable']);
  // simplify 左手侧的 zero 必须解析为零元算子常量，而不是变量
  const consts = [];
  const walk = p => { if (p.kind === 'const') consts.push(p.op); (p.args ?? []).forEach(walk); };
  walk(simplify.lhs);
  assert.deepEqual(consts, ['zero']);
});

test('非线性模式：重复同名匹配项必须指同一值', async () => {
  const { records } = await readInput();
  const parsed = parseProgram('type Vec[4] exact_i16\nrule dup: add(a,a) => a\n');
  const sig = buildSignature(parsed, records);
  const program = linkProgram(parsed, sig);
  const rule = program.rules[0];
  const shared = { nodes: [{ id: 'x', op: 'input', range: [0, 1] }, { id: 'n', op: 'add', args: ['x', 'x'] }], roots: ['n'] };
  const plain = { nodes: [{ id: 'x', op: 'input', range: [0, 1] }, { id: 'y', op: 'input', range: [0, 1] }, { id: 'n', op: 'add', args: ['x', 'y'] }], roots: ['n'] };
  assert.equal(matchRule(rule, shared).length, 1, 'add(x,x) 物理共享同一节点，应匹配');
  assert.equal(matchRule(rule, plain).length, 0, 'add(x,y) 两个不同节点，不应匹配');
});

test('物理共享：unpack 折叠子图时保留 n 的其他消费者', async () => {
  const { records, program, sig, flavor } = await project();
  const graph = validateGraph(sourceGraphOf(records), sig, { flavor });
  const unpack = program.rules.find(r => r.name === 'unpack');
  const [m] = matchRule(unpack, graph);
  assert.equal(m.root, 's');
  const after = applyMatch(unpack, m, graph, 0);
  const byId = new Map(after.nodes.map(n => [n.id, n]));
  assert.ok(byId.has('n'), 'n 仍被 t 消费，重写后必须保留');
  assert.deepEqual(byId.get('t').args, ['n'], 't 仍指向 n，不允许悬空');
  const counts = consumerCounts(after);
  assert.equal(counts.get('x'), 2, 'x 被新 scale2 与遗留的 n 共同消费');
});

test('one_use：物理共享产生的额外消费者使 pack 前提不成立', async () => {
  const { records, program, sig, flavor } = await project();
  const graph = validateGraph(sourceGraphOf(records), sig, { flavor });
  const ctx = { target: records.targets.fast, targetName: 'fast' };
  const unpack = program.rules.find(r => r.name === 'unpack');
  const pack = program.rules.find(r => r.name === 'pack');
  const after = applyMatch(unpack, matchRule(unpack, graph)[0], graph, 0);
  const matches = matchRule(pack, after);
  assert.equal(matches.length, 1, 'unpack 之后 pack 在结构上可匹配');
  const chk = checkConditions(pack, matches[0], after, ctx);
  assert.equal(chk.ok, false);
  assert.match(chk.failures[0].detail, /one_use/);
  assert.match(chk.failures[0].detail, /实际为 2/);
});

test('inside_exact：输入区间越界时不得越过规则前提选取快实现', async () => {
  const { source, records } = await readInput();
  const control = records.controls.find(c => c.id === 'range-outside');
  const variant = applyControl(records, control);
  const { program, sig, flavor } = loadProject(source, variant);
  const graph = validateGraph(sourceGraphOf(variant), sig, { flavor });
  const unpack = program.rules.find(r => r.name === 'unpack');
  const ctx = { target: records.targets.fast, targetName: 'fast' };
  const chk = checkConditions(unpack, matchRule(unpack, graph)[0], graph, ctx);
  assert.equal(chk.ok, false);
  assert.match(chk.failures.map(f => f.detail).join(' '), /i16/);
});

test('编译：tiny 上选出 simplify 路径的产物，且两次构建结果一致', async () => {
  const { source, records } = await readInput();
  const r1 = compileProject({ source, records, editionId: 1, targetName: 'tiny' });
  const r2 = compileProject({ source, records, editionId: 1, targetName: 'tiny' });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.product.nodes.map(n => n.op).sort(), ['identity', 'input', 'scale2']);
  assert.deepEqual(r1.certificate.steps.map(s => s.rule), ['simplify']);
  assert.equal(r1.certificate.productHash, r2.certificate.productHash, '同一特征不得因构建次数选中不同实现');
  assert.deepEqual(r1.certificate, r2.certificate);
  // 候选均来自合法重写，优选只比较成本与布局
  const costs = r1.certificate.selection.candidates.map(c => c.cost);
  assert.deepEqual(costs, [...costs].sort((a, b) => a - b));
  assert.equal(r1.certificate.selection.chosen, r1.certificate.productHash);
});

test('编译：fast 上同样得不到 fuse2（one_use 阻挡），诊断指出分歧与被阻挡的规则', async () => {
  const { source, records } = await readInput();
  const r = compileProject({ source, records, editionId: 1, targetName: 'fast' });
  assert.equal(r.ok, true);
  assert.ok(!r.product.nodes.some(n => n.op === 'fuse2'), 'one_use 不满足时不得产出 fuse2');
  const div = r.diagnostics.divergences.find(d => d.rules.includes('simplify') && d.rules.includes('unpack'));
  assert.ok(div, '应报告 simplify 与 unpack 的分歧');
  assert.ok(div.graph.nodes.some(n => n.id === 'n'), '分歧须附具体图');
  const blocked = r.diagnostics.blocked.find(b => b.rule === 'pack' && b.cond === 'one_use');
  assert.ok(blocked, '应记录 pack 被 one_use 阻挡');
});

test('核验：回执 B 合法（simplify），回执 A 拒绝并定位到 pack 步', async () => {
  const { source, records } = await readInput();
  const [a, b] = records.received;
  const vb = verifyReceipt({ source, records, receipt: b });
  assert.equal(vb.ok, true, vb.reasons.join('；'));
  assert.deepEqual(vb.path.map(p => p.rule), ['simplify']);
  assert.equal(vb.stepReport.ok, true);
  const va = verifyReceipt({ source, records, receipt: a });
  assert.equal(va.ok, false);
  assert.ok(va.reasons.some(r => /合法变换路径/.test(r)), '应说明找不到合法路径');
  const step2 = va.stepReport.report.find(s => s.step === 2);
  assert.equal(step2.ok, false);
  assert.match(step2.detail, /one_use/, '应定位到 pack 步的 one_use 前提');
});

test('核验：越界输入下任何 fuse2 回执都不得通过（不得越过前提选快实现）', async () => {
  const { source, records } = await readInput();
  const control = records.controls.find(c => c.id === 'range-outside');
  const variant = applyControl(records, control);
  const fake = {
    id: 'fake', edition: 1, target: 'fast',
    rootOps: ['fuse2', 'identity'],
    steps: ['unpack', 'pack'],
    graph: records.received[0].graph,
  };
  const v = verifyReceipt({ source, records: variant, receipt: fake });
  assert.equal(v.ok, false);
  const step1 = v.stepReport.report.find(s => s.step === 1);
  assert.equal(step1.ok, false);
  assert.match(step1.detail, /i16/);
});

test('凭据：编译凭据可独立重放，篡改即失败', async () => {
  const { source, records } = await readInput();
  const { certificate } = compileProject({ source, records, editionId: 1, targetName: 'tiny' });
  const ok = replayCertificate({ source, records, certificate });
  assert.equal(ok.ok, true, ok.reasons.join('；'));
  const tampered = structuredClone(certificate);
  tampered.steps[0].rule = 'unpack';
  assert.equal(replayCertificate({ source, records, certificate: tampered }).ok, false);
  const tampered2 = structuredClone(certificate);
  tampered2.productHash = '0'.repeat(64);
  assert.equal(replayCertificate({ source, records, certificate: tampered2 }).ok, false);
});

test('复审：版本 2 下架 unpack/pack 后，B 仍有独立路径，A 定位到具体步骤', async () => {
  const { source, records } = await readInput();
  const [a, b] = records.received;
  const rb = reapproveReceipt({ source, records, receipt: b, newEditionId: 2 });
  assert.equal(rb.approved, true, rb.failure?.reason);
  assert.deepEqual(rb.path.map(p => p.rule), ['simplify']);
  const ra = reapproveReceipt({ source, records, receipt: a, newEditionId: 2 });
  assert.equal(ra.approved, false);
  assert.equal(ra.failure.step, 1, '版本 2 中 unpack 已下架，第一步即无法批准');
  assert.match(ra.failure.reason, /unpack/);
  assert.match(ra.failure.reason, /版本 2/);
});

test('旧产物依据当时有效的版本核验：版本 2 存在不影响版本 1 的回执', async () => {
  const { source, records } = await readInput();
  const b = records.received[1];
  const v = verifyReceipt({ source, records, receipt: b });
  assert.equal(v.ok, true);
  assert.equal(b.edition, 1);
});

test('诊断：portable-cycle 对照下指出具体图与构成回路的源规则', async () => {
  const { source, records } = await readInput();
  const d = diagnose({ source, records, editionId: 1, targetName: 'tiny', controlId: 'portable-cycle' });
  const cyc = d.cycles.find(c => ['unpack', 'pack', 'lower_fuse'].every(r => c.rules.includes(r)));
  assert.ok(cyc, '应检出 unpack/pack/lower_fuse 回路');
  assert.ok(cyc.graphs.length >= 3, '回路须附具体图');
  assert.match(cyc.detail, /回路/);
  // fast 目标原生支持 fuse2，portable 不成立，不应出现该回路
  const dFast = diagnose({ source, records, editionId: 1, targetName: 'fast' });
  assert.equal(dFast.cycles.length, 0);
});

test('诊断：range-outside 对照下 unpack 被 inside_exact 阻挡', async () => {
  const { source, records } = await readInput();
  const d = diagnose({ source, records, editionId: 1, targetName: 'fast', controlId: 'range-outside' });
  const blocked = d.blocked.find(b => b.rule === 'unpack' && b.cond === 'inside_exact');
  assert.ok(blocked, '应记录 unpack 被 inside_exact 阻挡');
  assert.match(blocked.detail, /i16/);
});

test('诊断：可收敛的冲突保留不报告，无法调和的分歧才报告', async () => {
  // 合成规则包：r1 与 r3 在 f 上重叠，但 g(a) 可经 r2 汇合到 h(a) —— 可收敛
  const conv = 'type Vec[4] exact_i16\nrule r1: f(a) => g(a)\nrule r2: g(a) => h(a)\nrule r3: f(a) => h(a)\n';
  const recordsConv = {
    nodes: [{ id: 'x', op: 'input', range: [0, 0] }, { id: 'u', op: 'f', args: ['x'] }],
    roots: ['u'],
    targets: { t: { ops: ['input', 'f', 'g', 'h'], costs: {} } },
    editions: [{ id: 1, rules: ['r1', 'r2', 'r3'] }],
  };
  const d = diagnose({ source: conv, records: recordsConv, editionId: 1, targetName: 't' });
  assert.equal(d.divergences.length, 0, '可收敛的冲突不应报告为分歧');
  // 无法调和的合成分歧：r4/r5 把同一 f 推向两个不同范式
  const div = 'type Vec[4] exact_i16\nrule r4: f(a) => g(a)\nrule r5: f(a) => h(a)\n';
  const recordsDiv = {
    nodes: [{ id: 'x', op: 'input', range: [0, 0] }, { id: 'u', op: 'f', args: ['x'] }],
    roots: ['u'],
    targets: { t: { ops: ['input', 'f', 'g', 'h'], costs: {} } },
    editions: [{ id: 1, rules: ['r4', 'r5'] }],
  };
  const d2 = diagnose({ source: div, records: recordsDiv, editionId: 1, targetName: 't' });
  assert.equal(d2.divergences.length, 1);
  assert.deepEqual(d2.divergences[0].rules.sort(), ['r4', 'r5']);
  assert.ok(d2.divergences[0].graph.nodes.some(n => n.id === 'u'), '分歧须附具体图');
});

test('种子见证图：同名变量共享同一输入节点', async () => {
  const { program } = await project();
  const pack = program.rules.find(r => r.name === 'pack');
  const seed = seedGraphFromLhs(pack);
  const inputs = seed.nodes.filter(n => n.op === 'input');
  assert.equal(inputs.length, 2, 'a、b 各一个输入');
  const scale2s = seed.nodes.filter(n => n.op === 'scale2');
  assert.notEqual(scale2s[0].args[0], scale2s[1].args[0]);
});

test('版本 2 重新编译：不含 unpack/pack 时产物仍为 simplify 路径', async () => {
  const { source, records } = await readInput();
  const r = compileProject({ source, records, editionId: 2, targetName: 'tiny' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.certificate.steps.map(s => s.rule), ['simplify']);
  const r1 = compileProject({ source, records, editionId: 1, targetName: 'tiny' });
  assert.equal(r.certificate.productHash, r1.certificate.productHash, '两代规则包在该图上得到同一产物');
});

test('canonKey 与节点命名无关（同构图同键）', async () => {
  const { records, sig, flavor } = await project();
  const g = validateGraph(sourceGraphOf(records), sig, { flavor });
  const renamed = {
    nodes: g.nodes.map(n => ({ ...n, id: `r_${n.id}`, args: (n.args ?? []).map(a => `r_${a}`) })),
    roots: g.roots.map(r => `r_${r}`),
  };
  assert.equal(canonKey(g), canonKey(renamed));
});
