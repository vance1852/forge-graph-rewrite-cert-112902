# 特征图重写规则的合流诊断与产物验签

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

exact_i16 的例程输入由 range 指定，只有每步数学结果在 i16 内才满足 inside_exact。one_use 指匹配所涉节点在整个有向图中的引用数。部署回执只声明实际目标图与规则包版本。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
