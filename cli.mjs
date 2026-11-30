import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readInput } from './input.mjs';
import {
  compileProject, diagnose, reapproveReceipt, replayCertificate, verifyReceipt,
} from './certify.mjs';

const USAGE = `用法：
  node cli.mjs compile    --target <名称> [--edition N] [--fixtures 目录] [--max-steps N] [--max-states N] [--out 文件]
  node cli.mjs verify     (--receipt <ID> | --cert <文件>) [--fixtures 目录] [--control <ID>] [--max-steps N] [--max-states N]
  node cli.mjs reapprove  --receipt <ID> --edition N [--target <名称>] [--fixtures 目录]
  node cli.mjs diagnose   [--edition N] [--target <名称>] [--control <ID>] [--fixtures 目录]

  compile    编译：有界探索全部合法重写，按成本与布局在已证实等价的候选中优选，输出产物与编译凭据
  verify     核验：接收端独立核对回执/凭据——实际装入的图是否由原图合法变换而来
  reapprove  复审：规则包升级或下架后，判断旧产物在新版本下是否仍有独立规则路径支撑
  diagnose   诊断：指出合法重写中的回路、无法调和的分歧、被前提阻挡的规则（附具体图与源规则）`;

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
    } else flags._.push(a);
  }
  return flags;
}

function boundsOf(flags) {
  return {
    maxSteps: flags['max-steps'] ? Number(flags['max-steps']) : undefined,
    maxStates: flags['max-states'] ? Number(flags['max-states']) : undefined,
  };
}

async function emit(data, out) {
  const text = JSON.stringify(data, null, 2) + '\n';
  if (out) await writeFile(out, text);
  else process.stdout.write(text);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  if (!cmd || flags.help) {
    process.stdout.write(USAGE + '\n');
    process.exit(cmd ? 0 : 2);
  }
  const folder = flags.fixtures ?? 'fixtures';
  const { source, records } = await readInput(folder);
  const bounds = boundsOf(flags);

  if (cmd === 'compile') {
    const targetName = flags.target;
    if (!targetName) throw new Error('compile 需要 --target');
    const editionId = flags.edition !== undefined ? Number(flags.edition) : records.editions?.[0]?.id;
    const result = compileProject({ source, records, editionId, targetName, bounds });
    await emit(result, flags.out);
    process.exit(result.ok ? 0 : 2);
  }

  if (cmd === 'verify') {
    let variant = records;
    if (flags.control) {
      const { applyControl } = await import('./certify.mjs');
      const control = (records.controls ?? []).find(c => c.id === flags.control);
      if (!control) throw new Error(`对照 ${flags.control} 不存在`);
      variant = applyControl(records, control);
    }
    if (flags.cert) {
      const raw = JSON.parse(await readFile(flags.cert, 'utf8'));
      const certificate = raw.kind === 'rewrite-certificate' ? raw : raw.certificate;
      if (!certificate) throw new Error('凭据文件中没有 rewrite-certificate');
      const result = replayCertificate({ source, records: variant, certificate });
      await emit(result, flags.out);
      process.exit(result.ok ? 0 : 1);
    }
    const receipt = (records.received ?? []).find(r => r.id === flags.receipt);
    if (!receipt) throw new Error(`回执 ${flags.receipt ?? '(未指定)'} 不存在`);
    const result = verifyReceipt({ source, records: variant, receipt, bounds });
    await emit(result, flags.out);
    process.exit(result.ok ? 0 : 1);
  }

  if (cmd === 'reapprove') {
    const receipt = (records.received ?? []).find(r => r.id === flags.receipt);
    if (!receipt) throw new Error(`回执 ${flags.receipt ?? '(未指定)'} 不存在`);
    if (flags.edition === undefined) throw new Error('reapprove 需要 --edition');
    const result = reapproveReceipt({
      source, records, receipt,
      newEditionId: Number(flags.edition),
      newTargetName: flags.target,
      bounds,
    });
    await emit(result, flags.out);
    process.exit(result.approved ? 0 : 1);
  }

  if (cmd === 'diagnose') {
    const editionId = flags.edition !== undefined ? Number(flags.edition) : records.editions?.[0]?.id;
    const targetName = flags.target ?? Object.keys(records.targets ?? {})[0];
    const result = diagnose({
      source, records, editionId, targetName, controlId: flags.control, bounds,
    });
    await emit(result, flags.out);
    process.exit(0);
  }

  process.stderr.write(`未知命令：${cmd}\n${USAGE}\n`);
  process.exit(2);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(err => {
    process.stderr.write(`错误：${err.message}\n`);
    process.exit(2);
  });
}
