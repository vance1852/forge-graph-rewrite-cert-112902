import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("图中的 n 有多处消费者，两代规则包并不相同。", async () => {
  const { records } = await readInput();
  assert.equal(records.nodes.filter(n=>n.args?.includes("n")).length,2);
  assert.ok(records.targets.fast.ops.includes("fuse2"));
  assert.ok(!records.editions[1].rules.includes("pack"));
});
