# S0 基线：diagram-read M1 实测（电路 / 几何）

> 测量日期: 2026-11-22
> 代码: `65f41b6`（工作区含上一轮未提交的 wires/junctions/terminals 改动）
> 模型: `zhipu / glm-4.6v`，`thinking=false`，每图 1 次调用
> 关联: `docs/designs/diagram-read-mcp-design.md` §6–§8
> 产物: `.pueblo/diagram-read/`（IR sidecar + overlay PNG，已 gitignore）

---

## 1. 目的与范围

S0 只回答一个问题：**M1（单次整图 VLM + IR 归一化 + 确定性校验）的输出，能否作为 M2 线段检测/net 合成的输入？**

不在范围：M2 像素检测、net 并查集、跨区域切块、数值/题干抽取。

### 1.1 样本（`tests/fixtures/diagrams/`）

| 文件                         | 尺寸      | 体积    | sha256(前 12)  | 类型 | 来源特征                                                                                                                             |
| ---------------------------- | --------- | ------- | -------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `t1.png`                     | 1215×303  | 29 KB   | `6ec77e8d3527` | 几何 | 印刷体，四边形 ABCD + 对角线，∠1–∠4 角标                                                                                             |
| `t2.jpg`                     | 1211×287  | 24 KB   | `c825acbadd9d` | 几何 | 印刷体，A/B/C 共线 + D/E + M/N 交点，含题干“DN=CN=EM=AM，∠D=∠E，求证 AB=BC”                                                          |
| `t3.jpg`                     | 1868×3064 | 3.36 MB | `7e1adf0f7c8f` | 电路 | 拍照（倾斜、装订线反光、含手写答案）：电源 + K + L1/L2/L3 串联 + V1/V2/V3                                                            |
| `h1-hand-right-triangle.png` | 1200×900  | 37 KB   | `5bf8e020207d` | 几何 | 合成手绘风（抖动单线 + 纸纹 + 0.55° 旋转）：等腰 Rt△ABC，CH⊥AB，双刻度 CA/CB、单刻度 AH/HB，C/H 直角方块；GT 见同名 `.expected.json` |
| `h2-hand-parallelogram.png`  | 1200×900  | 40 KB   | `0146dc87eac5` | 几何 | 合成手绘风：平行四边形 ABCD，AB/DC 单箭头、AD/BC 双箭头，对角线 AC 上中点 M + 双刻度，∠1/∠2 角弧；GT 见同名 `.expected.json`         |

**样本量结论：手绘几何已补到 2 张（均为合成手绘风，非真实拍照），电路仍只有 1 张 —— 仍不足以做统计意义的精度基线。** 本文件给出的是“可用性判定 + 失败模式清单”，不是精度报告。手绘图 GT 为人工按可见标记标注，允许 `alternatives`（例如直角在 H 处可由 HA 或 HB 表达），按“标签对”而非模型 id 对齐。

---

## 2. 方法

### 2.1 为什么用“独立进程”跑，而不是直接调会话里的 MCP 工具

发现运行中的 MCP 子进程**早于本轮代码修改**：

```
PID 129564 创建于 21:14:42
mcp/diagram-read/prompts.mjs    修改于 21:18:07
mcp/diagram-read/validate.mjs   修改于 21:19:03
mcp/diagram-read/ir.mjs         修改于 21:21:18
mcp/diagram-read/imaging.mjs    修改于 21:21:28
mcp/diagram-read-bridge.mjs     修改于 21:21:42
```

会话内前 3 次 `read_diagram`（21:34–21:36）因此跑的是**旧模块**：IR 里 `wires`/`junctions` 键缺失、`components[].terminals` 全为 0、prompt 也不含新契约。证据是 sidecar 的键集合：

```
t1/t2/t3 keys = schema,kind,status,source,regions,components,nets,
                crossings_not_connected,points,segments,marks,constraints,
                unknowns,checks,provenance      # 无 wires / junctions
```

而当前 `ir.mjs` 在 IR 初始化时就写了 `wires: []`、`junctions: []`（`ir.mjs:612-614`）。所以**会话内旧进程的测量结果全部作废**，本基线改用独立进程重跑：

```powershell
node .pueblo/diagram-read/_s0_harness.mjs tests/fixtures/diagrams/t1.png geometry
node .pueblo/diagram-read/_s0_harness.mjs tests/fixtures/diagrams/t2.jpg geometry
node .pueblo/diagram-read/_s0_harness.mjs tests/fixtures/diagrams/t3.jpg circuit
node .pueblo/diagram-read/_s0_analyze.mjs   # 无网络的确定性统计
```

`_s0_harness.mjs` 用换行分隔的 JSON-RPC 驱动**当前工作区代码**的 `mcp/diagram-read-bridge.mjs`，走的是与 MCP 工具完全相同的 `tools/call` 路径（`initialize` → `tools/call read_diagram`），因此结果对应当前 HEAD+工作区，而不是长驻进程的快照。

### 2.2 Ground truth 的构造与已知缺陷

GT 由“题面文字 + 逐区域放大复核”得到，**不是人工标注**，且与阅读器同属 GLM 家族，存在同源偏差。实测中已纠正一处：

- 整图描述称 t3 只有 V1、V2，`V3` 疑似编造（precision 7/8）。
- 对原图 `[0.62, 0.85, 0.14, 0.10]` 做 4× 灰度+锐化放大，模型明确回答“圆内字母 V，标注 V3，是电压表”。
- 结论：**V3 真实存在，t3 元件 precision 实际为 8/8**。整图级描述漏报，不能当 GT。

⇒ 真实精度基线必须用人工标注 GT 重做；本文件的元件指标仅在“题面可判定项”上计分。

---

## 3. 实测结果

| 指标                          | t1 (几何)             | t2 (几何)             | t3 (电路)          |
| ----------------------------- | --------------------- | --------------------- | ------------------ |
| 端到端耗时                    | 10.3 s                | 11.5 s                | 52.8 s             |
| components                    | 0                     | 0                     | 8                  |
| points                        | 4                     | 7                     | 0                  |
| segments                      | 6                     | 9                     | 0                  |
| marks                         | 4                     | 0                     | 0                  |
| constraints                   | 0                     | 0                     | 0                  |
| wires                         | 0                     | 0                     | 28                 |
| junctions                     | 0                     | 0                     | 40                 |
| unknowns                      | 2                     | 1                     | 0                  |
| validator ok / fail / unknown | true / 0 / 1          | true / 0 / 1          | true / 0 / 1       |
| 唯一 unknown 规则             | `constraints_present` | `constraints_present` | `topology_present` |

### 3.1 几何 t1：结构完全命中，约束词汇缺失

- 顶点：`A,B,C,D` = GT 4/4。
- 线段：`AB,BC,CD,DA,AC,BD` = GT 6/6（quadrilateral + 两条对角线，无多余段）。
- 角标：4 个 `angle` mark，落在 B/C 两侧，与 ∠1–∠4 位置一致（overlay 复核通过）。
- **约束 0 条**：模型在 `constraints` 中给出了 2 次 `equal_angle`（即 ∠1=∠2、∠3=∠4），但该类型不在 `prompts.mjs` 的约束词汇表（`perpendicular|parallel|equal_length|collinear|concyclic|point_on_segment|point_on_circle|angle_value`）里，被归一化降级为 2 条 `unknowns`。
  - 行为是**正确**的（不猜、不丢、可回问），但代价是“∠1=∠2”这条关键条件从结构化数据里消失了。
  - `angle_value` 要求数值，无法表达“两角相等但无度数” —— 这是词汇表缺口，不是模型问题。

### 3.2 几何 t2：点全中，线段切分与约束不可用

- 顶点：`A,B,C,D,E,M,N` = GT 7/7。
- 线段 9 条：`AB,BC,AC,DM,DN,EM,EN,CN,AM`。
  - 与题面结构（A/B/C 共线，AD/AE/DB/DC/EB/EC 构成主体）相比：**AD 缺失**，AE 与 DC 被 M/N 切成两半，另有 `AB+BC+AC` 三条共线重复。
  - 局部放大复核时，切片裁掉了 A 点，枚举结果自相矛盾（把 M–N 说成一条边），**GT 线集无法可靠建立 ⇒ segment recall 不计分**。
- 约束 0 条，unknown 明确写道：“No visible marks for equal lengths or angles despite problem text stating DN=CN=EM=AM and ∠D=∠E”。
  - 这是**正确的保守行为**：契约只允许 `visible_mark` 证据，图上看不到等长/等角标记就不产出约束；题面给的条件被显式记录为缺失，而不是编造。

### 3.3 电路 t3：契约首次被满足，但结构去重完全缺失

元件（8/8 命中，均带 2 个 terminal，均 `confidence=1`）：

| id   | type      | bbox                        | terminals |
| ---- | --------- | --------------------------- | --------- |
| BAT1 | battery   | `[0.405,0.708,0.052,0.084]` | 2         |
| K    | switch    | `[0.588,0.712,0.042,0.042]` | 2         |
| L1   | lamp      | `[0.522,0.768,0.034,0.034]` | 2         |
| L2   | lamp      | `[0.522,0.822,0.034,0.034]` | 2         |
| L3   | lamp      | `[0.522,0.876,0.034,0.034]` | 2         |
| V1   | voltmeter | `[0.464,0.782,0.042,0.042]` | 2         |
| V2   | voltmeter | `[0.608,0.836,0.042,0.042]` | 2         |
| V3   | voltmeter | `[0.656,0.890,0.042,0.042]` | 2         |

结构自洽性（确定性统计，`_s0_analyze.mjs`）：

| 指标                                                    | 值                                                                | 判读                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| wire 声明数                                             | 28                                                                | —                                                                 |
| 去向后唯一 wire 数                                      | 26                                                                | **2 条重复**                                                      |
| wire 端点 + terminal 聚类节点数（当时用固定 0.02 半径） | 21                                                                | 与元件规模相符                                                    |
| 节点度分布                                              | `{1:3, 2:4, 3:7, 4:2, 5:3, 8:1, 9:1}`                             | 度 ≥5 有 5 个节点，明显偏离该电路的真实支路数                     |
| 度 ≥3 节点                                              | 14 / 21                                                           | 与“16 个元件端子 + 少数真实节点”相比**偏多**，存在过度切分        |
| junction 声明数                                         | 40                                                                | —                                                                 |
| junction 去重后位置数                                   | 21                                                                | **19 条重复（47.5%）**                                            |
| 悬空 wire 端点（度 1）                                  | 3 / 56（5.4%）                                                    | 导线断头，M2 会产生伪 net                                         |
| 重复/共线叠加证据                                       | 节点 `(0.539,0.911)` 度 9，但入射导线只有 6 条、**不同方向 4 个** | 同一走向存在重复导线，端点聚类后自环/伪支路                       |
| terminal 落在某条 wire 端点上                           | 16 / 16（100%）                                                   | 元件已全部接上导线（位置层面）                                    |
| 导线包围盒                                              | x 0.405–0.698，y 0.733–0.911                                      | 与元件包围盒（y 0.708–0.932）重合                                 |
| `value.raw` 非空元件数                                  | 0                                                                 | 图中元件旁无印刷数值；题干里的 12V/6V/3V 不在元件上，不属 M1 范围 |

overlay 复核（2× 放大叠加图，VLM 判读 + V3 单点 4× 复核）：8 个编号框均落在对应符号上，`BAT1` 在左、`K` 在其右、L1/L2/L3 顺次串联、V1/V2/V3 并联位置正确，未见框落空白处。该判读与阅读器同源，只能作为“无粗大错位”的证据。

结论：**M1 的“局部看见了什么”在 3.3 MP 拍照图上可用；但 junctions 有近一半是重复点，wire 也有重复，直接喂给并查集会产出错误的 net 数和 self-loop。** 校验器只按 **id** 查重（`duplicate_*_id`），对“坐标重复的 junction / 同向重复 wire / 悬空端点”零告警，整体只报一条 `topology_present: unknown`。

### 3.4 重复性

同一图两次独立调用（一次旧模块、一次新模块，拓扑契约相同）：

- t1：线段集与 mark 集**完全一致**，但顶点坐标漂移明显 —— A `y 0.331→0.420`、B `y 0.679→0.720`、C `y 0.679→0.720`（Δy 最大 0.09，约 27 px）。
- t2：9 条线段**集合完全一致**，但约束一次 5 条（全部缺 `markId`，触发 4 条 length 矛盾 + 5 条 evidence fail）、一次 0 条 + 1 unknown。
- 判读：**拓扑层稳定，坐标层抖动 ±0.09，约束层不稳定。** 坐标抖动会直接击穿“端点 <1% 才合并”的双源对账阈值；约束层不稳定说明不能依赖单次采样。

---

## 4. 结论

1. **M1 契约在真实图上首次被满足**：t3 的 8 个元件全部带 2 个 terminals，16/16 terminal 落在导线端点上，说明“terminals + wires + junctions”这套契约模型能执行，不是纸面设计。
2. **M1 输出不能直接进 M2**：junction 重复率 47.5%、wire 重复 2 条、悬空端点 5.4%，且校验器对此零告警。M2 前必须补确定性归一化。
3. **几何侧的真实缺口是词汇表**：`equal_angle` 缺失导致∠1=∠2 只能进 unknowns；`angle_value` 强制带数值，无法表达“相等但未知度数”。
4. **精度基线不成立**：n=1 电路图 + 2 印刷几何 + 2 合成手绘（§3.5），且 t3 的 GT 已实测出错一次。任何“召回 100%”的表述都不可信；手绘侧目前是结构召回 1/11、几何一致召回 0/11。

### 3.5 手绘几何 top-up（2026-11-28，P2 样本）

新增 `h1`/`h2` 两张合成手绘风几何图（尺寸/来源见 §1.1），每张连续跑 2 次 `read_diagram`（`zhipu / glm-4.6v`，`temperature=0.1`，无 seed）。GT 在 `.expected.json` 里按点标签对标注，评测脚本见 §5。两种口径分开记：

- **结构召回**：约束的 type + subjects 与 GT 对上，且 subjects 全部解析到已存在的点/线段、非退化。
- **几何一致召回**：在结构召回基础上，该校验不产生 `fail`。

| 指标             | h1 run1            | h1 run2            | h2 run1                 | h2 run2                 |
| ---------------- | ------------------ | ------------------ | ----------------------- | ----------------------- |
| GT 约束数        | 7                  | 7                  | 4                       | 4                       |
| 点 / 线段 / 标记 | 4 / 4 / 5          | 4 / 4 / 5          | 5 / 5 / 4               | 5 / 5 / 4               |
| 结构召回         | **1/7**（E3）      | **0/7**            | **0/4**                 | **0/4**                 |
| 几何一致召回     | 0/7                | 0/7                | 0/4                     | 0/4                     |
| `validation`     | fail 9 / unknown 2 | fail 7 / unknown 2 | ok / fail 0 / unknown 2 | ok / fail 0 / unknown 2 |
| `ir.unknowns`    | 0                  | 0                  | 0                       | 0                       |

逐图判读：

**h1（直角 + 垂线 + 梯度等长）**

- 点 4/4、线段 4/4（`AB, BC, AC, CH`）、标记 5/5 都在，说明**标记层（right_angle ×2、equal_length ×3）是稳的**，两次采样完全一致。
- `right_angle → perpendicular` 展开正常（C、H 两处都产出），**但 `angle_value=90` 两次都没产出**：直角标记只映射成垂直，不映射成角度值（E2/E6 双漏）。
- 模型在标记 subjects 里用了 `AH`/`HB`，却没有声明这两条线段（只声明整条 `AB`）→ `references` fail ×3 + `constraint_subject_unresolved` ×3；E5 结构性不可解析。E4 写的是 `CH ⊥ AH`（应为 `CH ⊥ AB`），因为 `AH` 不存在而降级 unknown。
- 坐标噪声直接击穿容差：AC/BC 长度相对误差 **11.9%**（阈值 1%），垂直残差 0.0254 / 0.0130（阈值 0.001 ≈ 0.057°）。run1 的唯一结构命中 E3 因此仍是几何 fail。
- run2 更糟：双刻度被归成 `equal_length(AC,AC)` / `(BC,BC)`，**退化约束静默通过**（同两条线长度必然相等），`failCount` 从 9 降到 7，但语义没有变好。

**h2（平行四边形 + 中点 + 内错角）**

- 点 5/5、线段 5/5、标记 4/4 都在，`provenance.notes` 还用文字写了“AB ∥ CD、AD ∥ BC”，但**平行约束一条都没产出**。
- 两个等长标记各自只有单个 subject（`equal_length(AC)`），被校验器判 `constraint_subjects: unknown`；`validation.ok = true` 只是在“无 fail”意义下成立，**不代表约束可用**。
- 角度弧归属不稳定：run1 是 `DA,AB` / `BC,CD`，run2 变成 `AB,AC` / `BC,AC`（后者仍不是 ∠ACD 的 `CA,CD`）。两次都没有把 “∠1=∠2” 展开成 `equal_angle`，也没有进 `unknowns` —— **歧义没有被显式承认**。
- 中点 M 有点、有双刻度，但模型把对角线合成单条 `AC`，不拆 `AM`/`MC`，等长约束在结构上就无法表达。

**新增结论（仅这两张样本可支持）**

1. 手绘风的**点/线/标记识别可用**；断点在 **mark → constraint 的展开规则**：`right_angle` 只给 perpendicular，`angle` 标记不产出约束，`equal_length` 单 subject 时产出无效约束。
2. **“模型隐含切分点”与 IR 线段粒度不一致**是主要结构性失败：`AH`/`HB`、`AM`/`MC` 被标记引用，但 IR 只有整段线。要么在归一化时按共线点补拆线段，要么把这类约束降级为 unknown，不能留 `references` fail。
3. **退化约束必须拒绝**：`equal_length(AC,AC)` 现在会让 `validation.ok` 变好，直接污染复测门槛。建议加 `degenerate_constraint_subjects`（fail），并把单 subject 的 equal_length/parallel 等视为 unknown。
4. **手绘坐标噪声与现有容差不匹配**：1% 长度、0.1% 垂直阈值是按印刷图定的；这两张样本分别是 11.9% 与 1.3–2.5%。在决定“放宽阈值 / 标记为主坐标作辅”之前，不应调参——先把失败口径记录在案。
5. **unknown 层未覆盖真实歧义**：两图 `ir.unknowns` 都是 0，但 h2 的角度归属两次不同且都错，说明“模型自己不确定”没有回流到 unknowns；unknown 召回目前接近 0。

### 4.1 对 M2 的直接输入（按优先级）

| #   | 事项                                                                                                                                   | 依据                                    |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| P0  | IR 归一化阶段做端点聚类（半径按图幅自适应，定稿见 4.3）+ junction 去重 + 同向重复 wire 合并                                            | 40→21 junction、28→26 wire              |
| P0  | 新增校验规则：`duplicate_junction_point`（坐标重复）、`duplicate_wire`（端点对重复）、`dangling_wire_end`（前两者 fail，后者 unknown） | 现有 `duplicate_*_id` 只查 id，不查坐标 |
| P1  | 约束词汇补 `equal_angle`（不带数值）；`angle_value.subjects` 校验拒绝 point 作 subject                                                 | t1 丢失 2 条条件；t2 出现 `["D","E"]`   |
| P1  | 采样固定（temperature/seed）或 2 次采样投票，再谈 <1% 对账阈值                                                                         | t1 Δy 0.09                              |
| P1  | 拒绝退化 / 未解析约束：`equal_length(AC,AC)` 当前静默通过；单 subject 标记不得转成约束                                                 | h1 run2 fail 9→7、h2 `ok=true`          |
| P1  | 标记 subjects 按“共线拆分点”归一化（`AH`/`HB` → `AB`），或显式降级 unknown，禁止 `references` fail                                     | h1 3×references fail                    |
| P2  | >3 MP 图先降采样再送 VLM（52.8 s/图）；M2 只对检测到的区域二次裁剪                                                                     | 成本 O(区域数)                          |
| P2  | 题面文字中的条件（∠D=∠E、DN=CN）需要单独的 `problem_text` 证据通道，与图示证据分离                                                     | t2 只有 unknown                         |
| P2  | 手绘输入需要独立容差策略（或“标记存在为主、坐标一致性为 warning”），不要直接复用印刷图阈值                                             | h1 长度误差 11.9% / 垂直 2.5%           |

### 4.2 复测门槛（建议写进 M2 验收）

在人工标注的 **≥5 张电路图 + ≥5 张几何图** 上：

- 元件 recall ≥ 0.9，precision ≥ 0.9（bbox IoU≥0.5 计命中）
- terminal 挂接率 ≥ 0.9
- junction 重复率 < 5%，悬空 wire 端点 < 2%
- 校验器必须对“重复/悬空/矛盾”给出 fail 或 unknown，不得静默 pass

### 4.3 S1 复测：归一化定稿（P0-0 决策 + t3 回放）

**P0-0 决策：容差不得靠"抬到 0.03"来解决。** 最终 S1 采样（25 wires / 26 junctions）回放得到 **28 个簇**覆盖 92 个观测点，簇心落在 **0.020 / 0.025 网格**上（如 0.525/0.550、0.735/0.776），每个点都是真实引脚或节点；`_tol_probe.mjs` 里 p90 0.017–0.033 的"jitter"其实就是这个网格的真实间距。把半径抬到 0.03 会把 42 个点簇成 18 个（实测），即**发明连接**。

因此定稿为：`snap = clamp(0.02 × extent, 0.006, 0.01)`，`dedupe = clamp(0.01 × extent, 0.002, 0.008)`；`snap` 的 cap 小于已测得的最小真实间距 0.020 的一半。未合并的近似点不由 IR 融合，交由校验器报 `unknown`（`wire_endpoint_floating` / `terminal_unconnected`）。

| 指标         | S0 原始 | S1 新采样（当前容差）                     |
| ------------ | ------- | ----------------------------------------- |
| wires        | 28      | **25**（`mergedWires=0`：几何本身已清洁） |
| junctions    | 40      | **26**（`mergedJunctions=0`）             |
| 吸附点       | —       | 0（观测点已重合；无近似抖动需要吸附）     |
| 残留 unknown | —       | 1 个悬空 wire 端点 + 3 个未连接 terminal  |

- 回放脚本 `.pueblo/diagram-read/_s1_replay.mjs`（无网络）。旧 0.02 容差下曾得到 28→18、40→21；该数字是历史参数的结果，当前参数下不做这类激进合并。
- 当前回放：25 wires / 26 junctions 原样保留，92 个观测点自然聚成 28 个节点簇；`ir.topology={snapTolerance:0.00756, dedupeTolerance:0.00378, snappedPoints:0, mergedJunctions:0, mergedWires:0}`。
- 新采样里的 0.025 间距（例如 `W1.from` 与 `BAT1.1`）落在真实节点网格上，大于 snap cap 0.01，因此校验器报 `wire_endpoint_floating` + `terminal_unconnected` 而**没有**强行接上，符合“不发明连接”。
- 单测：diagram-read 四个套件合计 **82 项通过**（含“0.018 间距不得合并”“0.02 现有节点不得合并”“同符号引脚不得合并”“不得折线”四道保护）。

残余风险：3.3 MP 拍照图若出现真实抖动 > 0.01 且节点间距 < 0.02，IR 会保留为未合并点并报 unknown；这是有意的取舍，M2 不得据此静默补线。替换方案是让 VLM 在单次输出中给出更一致的坐标，而不是放大容差。

---

## 5. 复现与限制

```powershell
# 1) 独立进程跑图（不受长驻 MCP 进程版本影响）
node .pueblo/diagram-read/_s0_harness.mjs tests/fixtures/diagrams/t3.jpg circuit
node .pueblo/diagram-read/_s0_harness.mjs tests/fixtures/diagrams/h1-hand-right-triangle.png geometry
node .pueblo/diagram-read/_s0_harness.mjs tests/fixtures/diagrams/h2-hand-parallelogram.png geometry
# 2) 确定性统计（无网络）
node .pueblo/diagram-read/_s0_analyze.mjs
# 3) 手绘样本 strict 召回（读最近 2 次 IR sidecar + 同名 .expected.json）
node .pueblo/diagram-read/_g_eval_hand_samples.mjs
# 4) S1 回放：同一份 S0 输出过新归一化，无网络
node .pueblo/diagram-read/_s1_replay.mjs
# 5) 单测（88 tests / 4 files）
node node_modules/vitest/vitest.mjs run tests/unit/diagram-read-ir.test.ts tests/unit/diagram-read-validate.test.ts tests/unit/diagram-read-bridge.test.ts tests/unit/diagram-read-providers.test.ts
```

手绘样本生成脚本 `.pueblo/diagram-read/_m1_make_hand_samples.mjs`（依赖 `sharp`，已 gitignore）：抖动单线 + 纸纹 + 轻微旋转，固定随机种子，图上的标记就是 GT 里写的那几处；它**不是**真实手写拍照，不能替代真实试卷照片。

限制：

- GT 非人工标注，且与阅读器同源；已实测出现一次漏报（V3）。`h1`/`h2` 的 GT 是人工按可见标记标注，但图本身是合成的，难度低于真实手写。
- 电路样本 1 张；几何样本 2 张印刷 + 2 张合成手绘；**真实手绘拍照样本 0 张**。
- 坐标抖动无法区分“模型采样”与“上一轮代码改动”，因为旧进程加载的模块早于改动；“回放脚本”见 §4.3。
- 本文件不包含任何代码修改。
