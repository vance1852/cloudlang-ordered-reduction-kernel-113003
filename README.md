# 跨后端浮点归约的精度契约与可复算分派

离线评估用同一份表达式在多个端上算一批合成分数。一端用普通 f64 数值，另一端把数据压成 f32 并可能融合多路乘加、重排加法。加法顺序与精度改变后，临界并列的项会互换名次。本项目用 Node.js 与 JavaScript 实现一个小型归约表达式语言、编译器与异构本地执行，纪律是：

- **误差界小 ≠ 名次可承诺**。只有两项参考分差严格大于各自误差界之和，该对次序才可证稳定；否则登记为不稳定对并给出依据。
- **一条界只归属一个 (精度, 布局, FMA) 组合**。禁止用一种布局/精度的上界覆盖另一个。
- **缺结果绝不按零处理**。未覆盖组原样进入补算范围。
- **重排只在可证时采用**。`rank-stable` 契约下，替代布局必须在当前数据上精确可证才会被选中，否则保守退回原顺序。

## 资料与读取

`fixtures/program.txt` 保存源声明（规程）。`fixtures/records.json` 保存端能力、数据行与分片事件。`fixtures/wire.json` 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON；分片边界没有消息含义。`manifest.json` 保存规程和记录原件的 SHA-256。

`input.mjs` 是读取入口，校验原始字节并接受同结构的资料目录。

## 规程语言

```text
score row = reduce add each product(row.value, row.weight);
contract score numeric f64;
allow reorder if rank-stable;
rank top 2 by score desc, key asc;
missing incomplete;
nan reject;
signed-zero equal;
```

- **定义**：`<name> <rowArg> = <expr>;`。表达式支持字面量、`row.字段`、四则、负号、内建 `sum(x)`、`product(a,b)`、`fma(a,b,c)`，以及归约 `reduce add each <expr>` / `reduce mul each <expr>`。
- **契约**：`contract <name> numeric <f64|f32>;`，可跟 `allow reorder if rank-stable;`、`allow fused;`、`layout <seq|pair|any>;`、`nan <reject|propagate|ordered>;`、`signed-zero <equal|distinct>;`。
- **排名**：`rank top <k> by <score> <desc|asc>, key <asc|desc>;`，可跟 `missing <incomplete|zero>;` 及 nan/负零条款。
- 注释以 `#` 开头。

数据行支持扁平数组（`row.value` 取数组、`row.weight` 默认全 1）或对象 `{ value: [...], weight: [...] }`。

## 语义与判定

- **参考分数**：宿主 f64、原声明顺序求值，作为排名事实基线。
- **端精度算术**：f32 用经 fuzz 校验的宿主 `Math.fround`（IEEE ties-to-even），f64 为恒等；FMA 只做一次舍入，区别于先乘后加的两次舍入。
- **布局**：`seq` 原顺序左结合；`pair` 平衡成对归约（加法树重排）；`fma-seq` 乘积与累加融合。每个布局独立求值、独立给界。
- **误差界**：前向一阶界，逐步登记溯源（精度、布局、FMA 标志、单位舍入 u、局部/累计误差、操作数）。输入折算按实际残差记界。
- **精确性**：f64 原顺序非融合为结构性精确；其它布局在当前数据上逐位/策略相等时标数据相关精确（换数据需重新判定）。
- **名次稳定性**：每端按自己的近似值观察排名，再用参考差与端界判定。给出每项最好/最坏名次、保证进入/出局集合、边界项，以及每条不稳定次序（含“已真实翻名次”标记）的依据。

## 异构执行与重试

端能力声明 `{ precision, fused, ops, maxGroup }`。编译器对不支持的运算标记不可行并交另一条路径；`maxGroup` 把归约切成可证子归约，片间按声明顺序拼接并累计界。

执行引擎消费分片事件：`partial` 校验端的归约叶子次序与编译布局一致，浮点按端精度经十六进制字节传输（f32 四字节、f64 八字节），每片保留值、精度、界与来源（device/shard/event）；`missing` 只登记未覆盖。次序不符直接拒绝拼接。

重试计划取编译期缺口（不可行/边界项）与执行期缺口（missing/未覆盖）的并集，只补最小范围，且消解临界并列必须走 f64 顺序路径。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/precision.mjs` | f64/f32 舍入算术、FMA、NaN/负零策略、浮点 hex 传输 |
| `src/lexer.mjs`, `src/parser.mjs` | 规程语言词法/语法 → AST 与规范化 Program |
| `src/bounds.mjs` | 带溯源的前向误差界与全局登记册 |
| `src/evaluate.mjs` | f64 参考求值与端精度项映射 |
| `src/layouts.mjs` | seq/pair/fma-seq 归约、能力门控、子归约切分、精确性判定 |
| `src/rank.mjs` | 定序键、稳定性判定、边界证据、最小补算范围 |
| `src/compile.mjs` | 编译产物：每端计划、每端独立排名、综合补算范围 |
| `src/execute.mjs` | 分片执行、保序拼接、缺项隔离、重试与交付 |
| `cli.mjs` | 可执行产物报告 |

## 使用

```bash
node --test          # 全部测试（含 30 万次 f32 舍入 fuzz、翻名次、缺项、次序校验等）
node cli.mjs         # 对默认 fixtures 输出完整编译/执行/重试报告
node input.mjs       # 输入摘要
```

维护人员更换规程或端能力后，重新运行即可得到可执行产物、每条不稳定次序的依据，以及需要补算的最小范围。使用 Node.js 24.22.2 与标准库，零外部依赖。
