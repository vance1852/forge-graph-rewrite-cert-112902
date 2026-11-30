# 特征图重写规则的合流诊断与产物验签

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

exact_i16 的例程输入由 range 指定，只有每步数学结果在 i16 内才满足 inside_exact。one_use 指匹配所涉节点在整个有向图中的引用数。部署回执只声明实际目标图与规则包版本。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。

## 规则语言（lang.mjs）

```
type Vec[4] exact_i16
rule unpack: scale2(add(a,b)) => add(scale2(a),scale2(b)) if inside_exact
```

- 节点按算子签名表定型：元数由业务记录图、目标端算子表与规则共同确定，图中算子元数不一致即拒绝。
- 模式里重复出现的同名变量必须绑定到同一个节点（非线性模式）；裸标识符若已知是零元算子（如 zero）则为常量模式，否则为变量。
- 前提条件：`inside_exact`（匹配实例与右手侧实例的每步数学结果都在 i16 内）、`one_use(v,...)`（绑定节点在全图的引用数为 1，物理共享产生的额外消费者必须计入）、`portable`（目标端不原生支持本规则左手侧所含算子，需要可移植展开）。

## 重写语义（rewrite.mjs）

- 匹配允许命中被多处共享的子图；重写采用写时复制：匹配根的全部消费者改指新根，仍有匹配外消费者的内部节点一律保留，绝不静默删除而使他人悬空。
- 右手侧的同名变量复用同一绑定节点，产物中保持物理共享。

## 编译（explore.mjs / certify.mjs）

- 有界探索（--max-steps / --max-states）枚举全部合法重写序列，每条边都经前提检查；不会为选快实现越过规则前提。
- 同一位置有两条可用规则且匹配重叠时，两个分支都保留；后代能重新汇合的冲突不报告，无法在给定范围内调和的分歧以“具体图 + 源规则 + 两分支范式”指出。
- 合法重写出现回路时，以“具体图序列 + 源规则”指出；诊断还会从每条规则左手侧实例化最小见证图来暴露潜在回路（如 tiny 端 unpack→pack→lower_fuse）。
- 产物优选只在经合法重写到达的范式（已证实等价的候选）中比较成本与布局（关键路径深度、节点数），平局按规范串字典序，保证两次构建为同一特征选中同一实现。
- 编译输出编译凭据：源声明哈希、规则包版本与逐规则哈希、目标端、每步规则/位置/绑定/前后状态哈希、产物哈希与候选清单；发出前经独立重放自检。

## 核验与复审（certify.mjs）

- `verify`：接收端拿到回执（实际目标图 + 规则包版本）后独立核对——回执图可用源图补全且合法、算子都在目标端能力内，并自行搜索一条从原图到回执图的合法变换路径；同时按声明步骤逐步重放，定位无法满足前提的具体步骤。`--cert` 可改为核验编译凭据。
- `reapprove`：规则包升级或供应商下架规则后，旧产物仍可按当时版本核验；新批准判断新版本下是否还有独立规则路径支撑相同结果，否则定位无法再批准的具体步骤（如版本 2 已下架 unpack）。
- `diagnose`：汇总回路、分歧与被前提阻挡的规则；`--control range-outside` 演示输入越界时 inside_exact 阻挡 unpack，`--control portable-cycle` 演示 tiny 端的重写回路。

## 命令行（cli.mjs）

```
node cli.mjs compile   --target tiny [--edition 1] [--out cert.json]
node cli.mjs verify    --receipt A | --cert cert.json [--control range-outside]
node cli.mjs reapprove --receipt A --edition 2
node cli.mjs diagnose  [--control portable-cycle] [--edition 1] [--target tiny]
```

退出码：核验/复审不通过为 1，用法或编译无产物为 2。工程师导入下一组规则与后端能力（records.json 中的 editions/targets）后，重新 compile、verify、reapprove 即可定位无法再批准的具体步骤。

