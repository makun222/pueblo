# 设计：diagram-read MCP —— 分层识图（电路 / 几何）

> 设计日期: 2026-11-22
> 状态: 已评审，M1 已实现（47 + 11 项单测、tsc 零错误、sharp 真实冒烟通过）
> 关联: `docs/designs/deepseek-vision-mcp-design.md`、`docs/designs/deepseek-ocr-mcp-design.md`
> 代码: `mcp/diagram-read-bridge.mjs` + `mcp/diagram-read/*.mjs`
> 定位: 独立 stdio MCP server，主链（provider / 消息结构 / 工具注册）零改动

---

## 1. 问题与结论

### 1.1 现状

- `describe_image` 只做 `readFile → base64 → VLM`，没有缩放、裁剪、灰度、切块。
- 直接把整张手绘电路图交给 VLM，会稳定产出**不可机检的自由文本**；实测 `glm-4.6v` 的网表存在节点合并、电源悬空、bbox 越界。
- OCR 能读字，但读不出「哪根线连到哪个端子」；几何题能读出文字，但读不出直角标记、等长标记的归属。

### 1.2 核心结论

**VLM 只负责「局部看见了什么」，拓扑/几何关系由确定性算法和约束校验器负责。**

```
原图
  → L1 本地预处理（sharp：旋正/缩放/裁剪/增强）
  → 区域枚举（M1：整图或显式 focus；M2：重叠切块）
  → 逐区域 VLM（一次一张 crop，一次一个窄问题，thinking 默认关闭）
  → 严格 JSON + 本地 schema 校验（失败只修 JSON，不重读图）
  → Diagram IR（归一化坐标 + evidence + unknowns）
  → 确定性校验（电路网表 / 几何约束）
  → overlay 回显 PNG（人工确认）
  → 固化 IR sidecar（JSON）
```

三条硬规则：

1. **看不清就进 `unknowns`**，禁止用「大概」补值。
2. **`constraints` 只来自图中可见标记或题面文字**，不能从「看起来像直角」推断。
3. **坐标统一为 0–1 归一化**，像素只在工具入参/出参边界出现；VLM 返回像素坐标时必须显式换算，越界即拒绝。

---

## 2. 工具契约

Server id: `diagram-read`，stdio JSON-RPC（`2024-11-05`），与现有 bridge 同构。

| 工具                | 作用                                           | M1 状态 |
| ------------------- | ---------------------------------------------- | ------- |
| `read_diagram`      | 整图/焦点区域结构化识图，产出 Diagram IR       | ✅      |
| `zoom_region`       | 裁剪 + 放大 + 可选增强；可选直接对 crop 调 VLM | ✅      |
| `render_overlay`    | 把 IR 的 bbox / 编号 / 节点画回图片，产出 PNG  | ✅      |
| `validate_circuit`  | 纯函数校验电路 IR（端子、net、短路）           | ✅      |
| `validate_geometry` | 纯函数校验几何 IR（引用、直角、等长、证据）    | ✅      |

### 2.1 `read_diagram`

```json
{
  "filePath": "abs/or/workspace-relative.png",
  "kind": "circuit",
  "focus": [0.1, 0.1, 0.4, 0.3],
  "provider": "zhipu",
  "maxTokens": 4096,
  "thinking": false
}
```

- `kind`: `circuit | geometry`，必填。不做自动分类（错误分类的代价高于多问一句）。
- `focus`: 归一化 `[x, y, w, h]`，可选；给了就只分析该区域，IR 坐标仍映射回整图。
- `provider`: `zhipu`（默认，`glm-4.6v`）| `deepseek`（第二意见，`deepseek-flash`）。
- 返回：`{ irPath, overlayPath?, ir, notes[] }` 的文本 JSON。不返回 base64。
- `ir.status` 在 M1 恒为 `draft`；只有校验全部通过且无 `unknowns` 才允许调用方升级为 `validated`。

### 2.2 `zoom_region`

```json
{
  "filePath": "circuit.jpg",
  "bbox": [0.42, 0.18, 0.2, 0.15],
  "unit": "normalized",
  "scale": 2,
  "grayscale": false,
  "sharpen": true,
  "describe": true,
  "kind": "circuit",
  "prompt": "只读这个区域的元件与数值"
}
```

- `bbox` 支持 `normalized`（默认）与 `pixel`；像素必须落在原图内。
- `scale` 1–4，默认 2；输出长边上限 4096。
- `describe=true` 时对 crop 调一次 VLM，返回 `text`（自由文本或 JSON 字符串），**不自动并入 IR**。
- 产物写入 `<cwd>/.pueblo/diagram-read/`，文件名含 `sha256(原图 + bbox + 参数)`，天然缓存；返回 `{ path, width, height, cached }`。

### 2.3 `render_overlay`

```json
{ "ir": { "schema": "diagram-ir/v1", "...": "..." }, "showUnknowns": true }
```

- 也接受 `{ "irPath": "..." }`（二选一，同时给以 `ir` 为准）。
- 只做可视化：元件 bbox + 编号、`unknowns` 红色虚框、`nets` 端子圆点；不改 IR。
- 输出 `<cwd>/.pueblo/diagram-read/<source>-overlay-<hash>.png`。

### 2.4 `validate_circuit` / `validate_geometry`

- 入参 `{ ir }` 或 `{ irPath }`。
- 只读，不写文件，不调模型。
- 返回 `{ ok, checks[], contradictions[] }`；`checks[].status ∈ pass | fail | unknown`。

---

## 3. Diagram IR v1

### 3.1 公共结构

```json
{
  "schema": "diagram-ir/v1",
  "kind": "circuit",
  "status": "draft",
  "source": {
    "path": "D:/ws/circuit.jpg",
    "width": 3024,
    "height": 4032,
    "sha256": "..."
  },
  "regions": [
    {
      "id": "R0",
      "bbox": [0, 0, 1, 1],
      "cropPath": null,
      "provider": "zhipu",
      "model": "glm-4.6v",
      "thinking": false
    }
  ],
  "components": [],
  "nets": [],
  "wires": [],
  "junctions": [],
  "topology": {
    "snapTolerance": 0.0076,
    "dedupeTolerance": 0.0038,
    "minWireLength": 0.0151,
    "extent": 0.378,
    "snappedPoints": 0,
    "rejectedSnaps": 0,
    "mergedJunctions": 0,
    "mergedWires": 0,
    "nodeCandidates": []
  },
  "crossings_not_connected": [],
  "points": [],
  "segments": [],
  "marks": [],
  "constraints": [],
  "unknowns": [],
  "checks": [],
  "provenance": {
    "createdAt": "2026-11-22T...",
    "tool": "read_diagram",
    "m1": true
  }
}
```

坐标一律 `[x, y, w, h]` 或 `[x, y]`，单位归一化。`evidence` 必须指向 `regionId` 或题面文本。

### 3.2 电路

```json
{
  "components": [
    {
      "id": "R1",
      "type": "resistor",
      "label": "R1",
      "value": { "raw": "10 Ω", "value": 10, "unit": "ohm" },
      "bbox": [0.31, 0.42, 0.08, 0.03],
      "orientation": "horizontal",
      "terminals": [
        { "id": "R1.1", "point": [0.31, 0.435], "role": "passive" },
        { "id": "R1.2", "point": [0.39, 0.435], "role": "passive" }
      ],
      "confidence": 0.92,
      "evidence": { "regionId": "R0" }
    }
  ],
  "nets": [],
  "wires": [
    { "id": "W1", "from": [0.39, 0.435], "to": [0.48, 0.435], "note": null }
  ],
  "junctions": [{ "id": "J1", "point": [0.48, 0.435] }],
  "crossings_not_connected": [{ "point": [0.52, 0.61], "note": "no dot" }],
  "topology": {
    "snapTolerance": 0.0076,
    "dedupeTolerance": 0.0038,
    "minWireLength": 0.0151,
    "extent": 0.378,
    "snappedPoints": 2,
    "rejectedSnaps": 0,
    "mergedJunctions": 1,
    "mergedWires": 0,
    "nodeCandidates": [
      {
        "id": "C1",
        "point": [0.48, 0.435],
        "observations": 3,
        "wires": 1,
        "junctions": 2,
        "terminals": 0
      }
    ]
  }
}
```

**M1 只观测，不合成。** `wires` 是模型看到的导线段，`junctions` 是明确画出的圆点；`nets` 由 M2 从「端点聚类 + 线段连通」推出，因此 M1 阶段恒为 `[]`。模型对同一根导线/同一个圆点常给出多次观测，`normalizeCircuitTopology()` 在 IR 落地前做一次纯几何消重（见 5.1 的 `topology` 规则），把「合并了什么」留在 `ir.topology` 里供审计；它**只合并已有观测**，不会因为两点靠近就判定它们电气相连。

M1 的 `terminals` / `nets` 允许为空：M2 才由线段检测 + 端点聚类填充。缺拓扑时 `validate_circuit` 返回 `unknown`，不返回 `pass`。

元件类型封闭集合（`type` 不在集合内 → `unknown` 元件，不猜）：

`resistor | capacitor | inductor | battery | dc_source | ac_source | lamp | switch | ammeter | voltmeter | galvanometer | rheostat | diode | motor | fuse | unknown`

### 3.3 几何

```json
{
  "points": [{ "id": "A", "label": "A", "point": [0.2, 0.3] }],
  "segments": [{ "id": "AB", "from": "A", "to": "B" }],
  "marks": [
    {
      "id": "M1",
      "type": "right_angle",
      "at": [0.42, 0.37],
      "subjects": ["AB", "BC"],
      "evidence": { "kind": "visible_mark", "regionId": "R0" }
    }
  ],
  "constraints": [
    {
      "type": "perpendicular",
      "subjects": ["AB", "BC"],
      "evidence": { "kind": "visible_mark", "markId": "M1" }
    }
  ]
}
```

`mark.type` 封闭集合：`right_angle | equal_length | parallel | angle | midpoint | tangent | circle_center`。
`constraint.type` 封闭集合：`perpendicular | parallel | equal_length | collinear | concyclic | point_on_segment | point_on_circle | angle_value`。

**没有 evidence 的 constraint 直接被校验器判 `fail`（`missing_evidence`），不是警告。**

---

## 4. 实现分层

| 文件                             | 职责                                                           |
| -------------------------------- | -------------------------------------------------------------- |
| `mcp/diagram-read-bridge.mjs`    | MCP 生命周期、工具 schema、入参校验、结果格式化、错误边界      |
| `mcp/diagram-read/ir.mjs`        | JSON 提取/修围栏、IR 构造、bbox 归一化、ID 分配、跨区域去重    |
| `mcp/diagram-read/imaging.mjs`   | sharp 封装：metadata / zoom / overlay；缓存与尺寸上限          |
| `mcp/diagram-read/providers.mjs` | 智谱 / DeepSeek OpenAI 兼容调用；thinking 默认关闭；空正文诊断 |
| `mcp/diagram-read/validate.mjs`  | 电路 / 几何纯函数校验器                                        |
| `mcp/diagram-read/prompts.mjs`   | 两种 kind 的窄 prompt + 输出 JSON schema 说明                  |

### 4.1 依赖

- 唯一新增运行依赖：**sharp**（Windows 官方预编译，无原生编译链要求）。
- 不引入 OpenCV / Tesseract / ONNX：M1 不需要；M2 的线段检测用 raw buffer + 自写投影/Hough，避免 wasm 体积。
- 公式转 LaTeX：继续复用 `deepseek-ocr`；本 server 不重复实现。

### 4.2 VLM 调用约束

- 单请求**单图**；多图行为在 GLM/DeepSeek 上均不可靠。
- 默认 `thinking: { type: "disabled" }`；`thinking=true` 时 `maxTokens` 下限 16384（防思维链吃光正文）。
- `temperature: 0.1`；`max_tokens` 默认 4096。
- 返回必须是 JSON；先剥 ```围栏，再取首个`{`到末个`}`。仍解析失败 → 一次「只修 JSON，不重读图」的文本重试；再失败 → `ToolFailure`，附 `finish_reason` 与 content 长度。
- 绝不把 `reasoning_content` 当答案。

### 4.3 预处理参数

| 项            | 值                                     | 理由                                |
| ------------- | -------------------------------------- | ----------------------------------- |
| 输入上限      | 32 MiB / 40 MP                         | 与 vision bridge 对齐，防解码炸弹   |
| 长边上限      | 2048（送 VLM 前）                      | 超过后模型内部缩放，细节反而更差    |
| zoom 默认倍率 | 2（lanczos3）                          | 小字/细线的主要增益                 |
| 输出长边上限  | 4096                                   | 控制内存与文件大小                  |
| 灰度          | 仅 `grayscale=true` 或线段检测内部使用 | 颜色可能是电路线色/标记色，默认保留 |
| 旋转          | `sharp().rotate()` 读 EXIF             | 手机照片必需                        |

---

## 5. 校验规则

### 5.1 电路（M1 可执行部分）

| 规则                            | 判定                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------- | ---- | ---- | ----- | --- | --- | --- | ----- | --- | ---- | ------ | ------------ |
| `duplicate_component_id`        | 组件 id 重复 → fail                                                          |
| `duplicate_terminal_id`         | 端子 id 重复 → fail                                                          |
| `net_references`                | net 引用了不存在的端子 → fail                                                |
| `terminal_single_net`           | 同一端子在 ≥2 个 net → fail；未出现在任何 net 且无 `unknowns` 覆盖 → unknown |
| `voltage_source_short`          | `battery/dc_source/ac_source` 两端在同一 net → fail                          |
| `value_unit`                    | `value.value` 非有限数 / `unit` 不在 `ohm                                    | kohm | mohm | farad | uf  | nf  | pf  | henry | mh  | volt | ampere | watt` → fail |
| `wire_id` / `duplicate_wire_id` | wire id 缺失 / 重复 → fail                                                   |
| `wire_endpoint`                 | `from`/`to` 不是归一化点 → fail                                              |
| `duplicate_wire`                | 两条 wire 端点 key（1e-4 精度）相同 → fail（归一化后不应出现，属于回归护栏） |
| `duplicate_junction_point`      | 两个 junction 坐标重合 → fail                                                |
| `wire_endpoint_floating`        | wire 端点不落在任何端子/圆点/线段上 → unknown                                |
| `junction_off_wire`             | 圆点不在任何已观测导线上 → unknown                                           |
| `terminal_unconnected`          | 端子既不在 net 上也没有 wire 端点 → unknown                                  |
| `topology_present`              | `nets` 为空 → unknown（M1 常态）                                             |
| `power_reachable`               | M2：从电源端子做连通性搜索，未覆盖组件 → fail                                |

**归一化规则（`normalizeCircuitTopology`，纯几何，不合成电气连接）**

| 项                | 规则                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapTolerance`   | `clamp(0.02 × extent, 0.006, 0.01)`。cap 小于实测最小真实节点间距 0.020 的一半；S1 样本（extent 0.378）得到 0.0076                          |
| `dedupeTolerance` | `clamp(0.01 × extent, 0.002, 0.008)`，只用于“被更长 wire 包含”判定，从不移动坐标                                                            |
| `snappedPoints`   | wire 端点 + junction + component terminal 在 `snapTolerance` 内做 complete-linkage 聚类，成员吸附到簇质心                                   |
| `rejectedSnaps`   | 吸附被硬保护拒绝的次数：同符号两引脚不得合一、吸附会把真实 wire 折成 `< minWireLength` 的残段                                               |
| `mergedJunctions` | 吸附后同坐标的 junction 合并为一个（首个 id 保留，其余进 `mergedFrom`）                                                                     |
| `mergedWires`     | 端点相同的重复 wire、被更长 wire 完全包含的 wire、吸附后退化为零长度的 wire 被丢弃（进 `mergedFrom`）                                       |
| 不做              | 不因两点靠近而判定相连；不跨容差拉线；近似但超过 `snapTolerance` 的点保留原坐标并由校验器报 `unknown`；`crossings_not_connected` 不参与聚类 |

### 5.2 几何

| 规则                  | 判定                                                 |
| --------------------- | ---------------------------------------------------- |
| `references`          | `segments.from/to`、`marks.subjects` 必须存在 → fail |
| `zero_length`         | 线段两端点距离 < 1e-6 → fail                         |
| `constraint_evidence` | 无 `evidence` / evidence 指向不存在的 mark → fail    |
| `perpendicular`       | 两向量点积 /（模长积）绝对值 > 1e-3 → fail           |
| `parallel`            | 叉积 /（模长积）绝对值 > 1e-3 → fail                 |
| `equal_length`        | 相对误差 > 1% → fail                                 |
| `collinear`           | 三点面积 / 最长边² > 1e-3 → fail                     |
| `point_on_segment`    | 点到线段距离 > 图宽 × 0.005 → fail                   |
| `concyclic`           | 四点行列式/尺度 > 1e-3 → fail                        |

所有阈值都是**图宽比例**或无量纲量，不依赖分辨率。

---

## 6. M1 范围与验收

### 6.1 本轮交付

- [x] `sharp` 依赖
- [x] 5 个 MCP 工具 + stdio 生命周期
- [x] IR 构造 / 归一化 / 去重 / JSON 容错
- [x] 智谱 + DeepSeek 双 provider，thinking 默认关闭
- [x] 电路/几何校验器（纯函数）
- [x] overlay PNG
- [x] `.pueblo/mcp-servers.json` 注册
- [x] 单元测试：IR、校验器、provider 请求契约、bridge 契约（零网络）

### 6.2 明确不做

- 不自动判定 `kind`。
- 不做整图自动切块与跨块融合（M2；M1 用 `focus`/`zoom_region` 人工指定）。
- 不做线段检测、端子聚类、net 自动生成（M2）。
- 不做 YOLO/ONNX 元件检测（P2）。
- 不做 SPICE/MNA 求值（M2，接 `eecircuit-engine` 或自写 20 行 MNA）。
- 不做自动修图/去手写。

### 6.3 验收命令

```powershell
npx vitest run tests/unit/diagram-read-ir.test.ts tests/unit/diagram-read-validate.test.ts tests/unit/diagram-read-providers.test.ts tests/unit/diagram-read-bridge.test.ts
npx tsc --noEmit
```

人工验收（需真实 Key）：

```text
zoom_region(circuit.jpg, bbox=[...], scale=2, describe=true)
read_diagram(circuit.jpg, kind="circuit")
render_overlay(irPath=...)
```

判定标准：overlay 上每个编号都能在图上找到对应元件；`unknowns` 覆盖所有看不清的值；校验器不把缺拓扑判成 `pass`。

---

## 7. 里程碑

| 阶段 | 内容                                                                            | 状态   |
| ---- | ------------------------------------------------------------------------------- | ------ |
| M1   | 预处理 + 单 crop VLM + IR + overlay + 校验器 + 注册                             | 已完成 |
| M1.5 | 观测点聚类、junction/重复 wire 消重（`normalizeCircuitTopology`，只合并不合成） | 已完成 |
| M2   | 从归一化后的 wires/junctions 构建连通分量（union-find）、net 命名、MNA 自洽校验 | 待排   |
| M3   | 几何约束反推与矛盾回问、跨区域去重、自动切块                                    | 待排   |
| P2   | 元件检测 ONNX（SchemDraw 合成 + 真实图微调）                                    | 待评估 |

## 8. 风险

- **手绘交叉/擦除**：M1 无法可靠区分「交叉」与「连接」，因此 `crossings_not_connected` 只记录 VLM 明确看到的无圆点交叉，宁缺勿猜。
- **模型 grounding 漂移**：GLM 可能返回像素坐标。IR 层强制归一化 + 越界裁剪，越界超过 20% 的 bbox 直接丢弃并记 `unknown`。
- **隐私**：图片会发往智谱/DeepSeek。涉密/人脸/证件图不应调用；离线替换需换 Qwen3-VL/InternVL 本地权重，IR 与校验代码不动。
- **成本**：M1 单图 1 次调用；M2 成本 O(区域数)，按 crop hash 缓存。
