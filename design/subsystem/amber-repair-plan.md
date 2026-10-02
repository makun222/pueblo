# Amber 修复方案 — 契约收敛与物料能力设计

> 📝 草稿 — 撰写中（初稿）
> 撰写日期: 2026-09-25
> 关联文档: [amber-init.md](./amber-init.md) · [../INDEX.md](../INDEX.md)

## 1. 背景

amber 主链路为：**需求文本 → Meta-Pipeline（analyze → generate）→ `pipeline.yaml` → `amber run` 逐 Phase 驱动 CamelAgent → artifacts**。Phase 间靠相对 `process.cwd()` 的字符串路径约定（`.amber/init/*`）串联。

排查发现主流程失败**不是单点 Bug，而是"契约只实现了一半"**：

- **设计层模型丰富**（`PipelineConfig` 含 `input/output/artifactTemplates`），**运行层只消费极小子集**；
- **入口由自研手写 YAML 解析器把守**，字段在类型转换中被静默丢弃；
- **Phase 靠路径约定串联**，上游产物缺失时**无失败信号**，只报 `could not read`。

因此按"**先治架构契约，再治局部代码**"的顺序组织本方案。

### 1.1 关键既有事实（本方案的设计约束）

| 事实 | 含义 |
|---|---|
| 仓库**已有** `src/agent/material-injector.ts`（消费 `.pueblo/material-manifest.json` 与 `<workspace>/materials/`） | 现有"物料"是**图片物料 / vision**；新物料能力应**复用而非另起炉灶** |
| **已有** `.amber/artifacts/{prd,design-spec,task-decomposition,test-plan}-template.md` | 产物模板基座已存在，契约层应引用而非硬编码 |
| **已有** `.amber/agent-template/{architect,code-master,debugger,philosopher,writer}` 与 `.amber/shared-standards.md` | Agent 模板与共享规范已落地，"物料注入"的槽位应挂在此处 |
| `package.json` **已有 `zod@^4`，无任何 YAML 库** | 校验层零新增依赖可行；解析器替换需新依赖决策 |

---

## 2. 归类判据

| 归档 | 判据（改什么才算架构） |
|---|---|
| **架构** | 跨模块边界 / 契约定义 / 数据流拓扑 / 生命周期 / 单一事实源 / 测试与验收基线 |
| **代码** | 局部实现、防御细节、字段补全、冗余清理、接口形参形式 |

---

## 3. 判断 A–G 归类表

| 编号 | 问题 | 归档 | 证据锚点 |
|---|---|---|---|
| **A** | 手写 YAML 解析器 = 契约唯一入口的单点脆弱；`unwrapNested` / `unwrapStrings` 是 workaround | **架构**（入口契约层） | `src/amber/pipeline.ts`（解析段）、`pipeline-generator.ts` |
| **B** | 双契约漂移：`PipelineConfig`（富）→ `PipelineDefinition`（窄），`input.sources/text`、`agentTemplate`、`skillTemplate`、`description` 被静默丢弃 | **架构**（契约统一） | `src/amber/amber-types.ts` vs `meta-pipeline.ts` / `pipeline-generator.ts` |
| **C** | Phase 串联靠隐式文件路径，物料缺失仅 `could not read`，**无失败信号** | **架构**（数据流 / 失败语义） | `amber-context.ts`（读物料段）、`pipeline.ts`（Phase 驱动） |
| **D** | `buildPhaseAgentInput` 重载靠 `(arg1 as Phase).id !== undefined && arg4 === undefined` 判别 | **代码**（接口形式） | `src/amber/amber-context.ts` |
| **E** | 无端到端集成测试；探针难跑、多分支无法验证 | **架构**（测试策略 / 验收基线） | `__probe.test.ts` 受阻记录 |
| **F** | 模块臃肿、职责混杂 | **架构**（模块边界） | `amber-context.ts`（~401 行）、`cli.ts`（~326 行） |
| **G** | 文档↔实现漂移；运行态产物污染 | **代码 / 工程**（清洁度） | `.amber/init/*` 残留、`amber-cli-test-*` 目录、探针文件、快照残留 |

> **共同根因**：契约只实现了一半——设计层模型丰富，运行层只消费极小子集，入口由自研解析器把守、Phase 靠路径约定串联。

---

## 4. 架构层修复（P0，先做）

### A-1 收敛为单一契约 + 单一事实源（治 B）

- 删除 `PipelineDefinition` 与 `PipelineConfig` 的漂移：**只保留一个 `PipelineConfig`**，`toYaml` / `parsePipelineYaml` 都围绕它读写。
- 用 **zod（已在依赖中）** 定义 `PipelineConfigSchema`，`parsePipelineYaml` 的输出即 `PipelineConfig`，**编译期与运行期同源**。
- `PhaseConfig` 补齐 `agentTemplate` / `skillTemplate` / `description` / `input.sources` / `input.text`。
- `toYaml` 必须**无损序列化**全部字段（含多行 `goal`、含引号/冒号的字符串），产物可被自身解析器 round-trip。
- **验收**：任意字段 round-trip（`parse(toYaml(x))` deepEqual `x`）有单测。

### A-2 契约入口层替换（治 A）

- 移除自研 `parseSimpleYaml`，改用成熟解析器。**决策点**：
  - **推荐**：引入 `yaml`（eemeli，~1 依赖、typed、错误定位好），解析结果过 `PipelineConfigSchema`。
  - **备选**（若"amber 零依赖"为硬约束）：保留严格子集解析器，但必须**补齐 zod 校验 + 边界/模糊测试**，并删除 `unwrapNested`（改为解析器直接产出正确结构）。
- **`unwrapNested` / `unwrapStrings` 不再需要** —— 它们是解析器缺陷的补偿，属于要删除的 workaround。
- **验收**：YAML 边界用例集全绿（空数组、多行字符串、含引号/冒号 goal、深层嵌套、Windows CRLF）。

### A-3 数据流显式化 + 失败信号（治 C）

- Phase 间依赖从"字符串路径约定"升级为**声明式**：
  - `input.materials[]` —— **用户物料**（见第 6 节）；
  - `input.sources[]` —— **上游 phase 产物**（引用 phase id 而非裸路径）。
  - 引擎负责解析、存在性校验与注入。
- **失败语义**：
  - `required` 物料缺失 → **pipeline 失败**，给出明确错误（缺失项 id、期望路径、所属 phase）与非零退出码；
  - 可选物料缺失 → **WARN 并继续**，在 phase 日志与汇总中标注。
- **验收**：删除上游产物后运行 → 失败并在 ≤1 条信息内定位缺失项；可选物料缺失 → 成功且日志含 WARN。

### A-4 测试策略与验收基线（治 E）

- 建立**端到端集成测试**：`requirement → 生成 pipeline.yaml → 执行 → 校验 artifacts`，使用固定 fixture 与临时目录，不污染仓库。
- 提供**可测性钩子**：解析器 / 契约 / phase 驱动均以纯函数暴露，探针可单测运行，替代此前"探针跑不起来"的困境。
- 建立**验收基线清单**（见第 7 节），作为后续所有改动的回归门。

### A-5 模块边界拆分（治 F）

- `amber-context.ts`（~401 行）按职责拆分：**契约/类型**、**物料解析与注入**、**Phase 输入构建** 三段分离。
- `cli.ts`（~326 行）拆分：**参数解析**、**命令分发**、**命令实现** 分层，`init` / `run` 各自独立文件。
- **约束**：拆分只搬移、不改行为；拆分后对外导出面保持不变（`index.ts` 兼容）。

---

## 5. 代码层修复（P1）

| 编号 | 修复 | 治 |
|---|---|---|
| **C-1** | 消除 `buildPhaseAgentInput` 重载判别：改为**显式 options 对象**（如 `{ phase, materials?, sources?, config }`），删除 `as Phase` 类型断言 | D |
| **C-2** | 清洁度：清理运行态产物（`.amber/init/*` 残留、`amber-cli-test-*` 目录、探针文件、快照残留）；`.gitignore` 补齐运行态目录；同步文档↔实现（以 A-1 后的契约为唯一表述源） | G |
| **C-3** | 字段补全：确保 `description` / `agentTemplate` / `skillTemplate` 在生成、序列化、执行三处**都被消费**（配合 A-1 schema） | B 的落地面 |

---

## 6. 物料能力设计（需求与 UIUE 规约 / 设计规范 / 代码规范 / 工程架构）

> 目标：用户输入除"任务书（一句话）"外，还可引入**需求与 UIUE 规约**、**设计规范**、**代码规范**、**工程架构**等物料；amber 需**结合物料制定后续推进方案**。

### 6.1 模型

- 在 `PipelineConfig.input` 下新增 `materials[]`，每项含：
  - `id`、`kind`（`requirement-spec` | `uiue-spec` | `design-spec` | `code-standard` | `architecture` | `image`）、`path`、`required`、`inject`（注入目标）。
- **隔离**既有 `material-injector.ts` 物料域（决策 2，已拍板）：文本物料**不复用** `.pueblo/materials/**` 目录，也**不复用** `.pueblo/material-manifest.json`，改用 amber 自有物料域（`id`/`kind`/`path` 直接声明在 `PipelineConfig.input.materials[]` 内，不依赖外置 manifest）。
  - 理由：`.pueblo/material-manifest.json` 语义是**图片物料 + vision 注入**，与"文本规约类物料"的目标、生命周期、失败语义均不同，混用会污染图片通道。
  - 唯一可复用部分是**代码思路**（`path` 存在性校验、错误信息形态），不复用目录/文件/类型。
- 物料**解析在引擎侧统一完成**（属 A-3 数据流的输入侧），Agent 只消费注入后的内容，不自行读盘。

### 6.2 注入点

- 物料注入到 **`roleDirectives`**（Phase Agent 的角色指令段），按 `kind` 归组：
  - `requirement-spec` / `uiue-spec` → **目标与验收**段；
  - `design-spec` → **设计约束**段；
  - `code-standard` / `architecture` → **实现规范**段（与既有 `.amber/shared-standards.md`、`.amber/agent-template/*` 并列，不覆盖）。
- 产物模板引用既有 `.amber/artifacts/*-template.md`，不重复定义。

### 6.3 与 Meta-Pipeline 的衔接

- `analyze` 阶段读取全部物料 → 在 `analysis.json` 中产出**物料清单 + 冲突/缺口提示**；
- `generate` 阶段据物料清单**选择 Agent 模板与 Phase 结构**，把物料归入各 Phase 的 `input.materials[]`，形成"结合物料的推进方案"。

### 6.4 验收

- 给定"一句话 + 4 类物料"的输入 → 生成的 `pipeline.yaml` 中每个 Phase 的 `input.materials[]` 可追溯回源物料；
- 缺失 `required` 物料 → 失败并指认；缺失可选物料 → 成功且 WARN。

---

## 7. 实施排序

### Wave 1 — 架构契约（P0，无外部依赖，先做）

1. ✅ **A-1（已落地）** schema 化 `PipelineConfig`（zod；`yaml` 包已就位）+ `toYaml` 改用 `yaml.stringify` 无损化 → round-trip 单测绿（两层：`yaml.parse(stringify(def))` 深层等值 + `META_PIPELINE` 经 `toPipelineDefinition` 后 `input.files` / `output.path` / 多行 `goal` 可无损读回）；**同时按 B-1 把 5 个契约类型补进 barrel**。注：round-trip 的"读回"本步先用 `yaml.parse` 验证，`parsePipelineYaml` 自研解析器替换属第 2 步（A-2）。
2. ✅ **A-2（已落地）** 引入 `yaml` 包替换自研解析器（决策 1）：`parseSimpleYaml` 委托 `yaml.parse`；**已删除** `parseSimpleYamlLegacy` 与 `unwrapNested`/`unwrapStrings` 类 workaround（`parsePhases` 改用模块级 `toStringArray`，去掉 object 兼容分支与仅为其服务的 `amberLog` import），并收紧顶层守卫（显式拒绝数组）。新增 `tests/unit/amber-pipeline-yaml-edge.test.ts`（12 例）覆盖块标量 `|-`/`|`/`>`、单/双引号转义、行内 flow 列表与映射、整行/行内注释、空值 key、`input.files` 三写法、`pipeline:` 包装键、非映射顶层报错。
3. ✅ **A-3（已落地）** `input.materials[]` / `input.sources[]` 声明式数据流 + 失败语义：契约（`MaterialSchema`：`id/kind/path/required?/inject?`，`kind` 6 值）、解析器回读（非法项抛错并指认 phase+下标）、引擎侧统一解析（`material-resolver`，IO/语义分离）、按 kind 注入 `roleDirectives`（§6.2）、失败语义（required 缺失→抛错中止；可选缺失→WARN）。`toPipelineDefinition` 透传物料并平移 path。meta-pipeline 的 analyze/generate 物料分配（§6.3）留在 Wave 3。
4. **A-4** 端到端集成测试 + 验收基线清单。
5. **A-5** 模块拆分（只搬移不改行为）；导出面按 §9.2 的 **B**：barrel 只承诺"契约类型 + 入口函数 + 上下文构造 + pipeline 读写调度"，`parsers/*` 与 `template-resolver` 降为内部（deep-import 仅测试，B-2）；落地后校验 `src/cli/index.ts` 仍只从 barrel 导入。

> Wave 1 完成前**不启动** Wave 2，避免在漂移契约上叠加改动。

### Wave 2 — 代码层（P1，依赖 Wave 1 的新接口）

6. **C-1** 消除重载判别（依赖 A-5 的新模块边界）。
7. **C-3** 字段消费补全（依赖 A-1 的 schema）。
8. **C-2** 清洁度与文档同步（依赖 A-1 契约作为唯一表述源）。

### Wave 3 — 物料能力（依赖 A-3 数据流与 A-1 契约）

9. ✅ **A-3（已落地）** `input.materials[]` 模型与 kinds（6.1）：`MaterialSchema` + `PhaseInputConfig.materials?`（zod 唯一契约源）。
10. ✅ **A-3（已落地）** 物料解析 + 注入到 `roleDirectives`（6.2）：`material-resolver.ts` 按 kind 归段 + `buildPhaseAgentInput` 注入 `## Materials`。
11. ✅ **A-3.3（已落地）** Meta-Pipeline analyze/generate 衔接（6.3）：`meta-material-planner.ts`（盘点 + 冲突/缺口 + 分配可追溯校验）+ `buildMetaPipeline(materials)` 接线 + 两段 prompt 契约。
12. **A-4** 物料端到端验收（6.4）。

---

## 8. 验收基线（回归门）

| 项 | 通过判据 |
|---|---|
| 契约 round-trip | 任意字段 `parse(toYaml(x))` deepEqual `x` |
| YAML 边界 | 空数组 / 多行字符串 / 含引号冒号 / 深层嵌套 / CRLF 全绿 |
| 失败信号 | `required` 缺失 → 失败 + 可定位信息 + 非零退出码 |
| 可选物料 | 缺失 → 成功 + WARN |
| 集成测试 | `requirement → pipeline.yaml → 执行 → artifacts` 全链路绿 |
| 物料可追溯 | 每 Phase 的 `input.materials[]` 可回溯源物料 |
| 清洁度 | 运行后仓库无 `amber-cli-test-*` / `.amber/init/*` 残留 |

---

## 9. 决策记录与待确认

### 9.1 已拍板

| # | 决策点 | 结论 | 对方案的影响 |
|---|---|---|---|
| 1 | 解析器选型（A-2） | **引入成熟 `yaml` 解析器**（`yaml` 包，`parse` + `stringify`） | A-2 由"加固自研解析器"改为"直接替换 + 删除 `unwrapNested`/`unwrapStrings` 类 workaround"；A-1 的 `toYaml` 一并改由 `stringify` 产出，"契约 round-trip"验收项可真正落地；新增 dependency: `yaml`（仓库已有 zod/ws/react 等，非零依赖项目，无冲突） |
| 2 | 文本物料是否并入 `.pueblo/material-manifest.json` | **不合并、严格隔离** | 文本物料走 amber 自有物料域，声明在 `PipelineConfig.input.materials[]`；`image` kind 仍走既有 vision 通道。6.1 已按此改写 |
| 3 | 拆分后导出面优先级（A-5） | **B 精选公共面**；B-1 **是**（随 A-1 导出契约类型）；B-2 **允许**（单测可 deep-import） | 见 9.2 的公开面清单；Wave 1 第 1 步（A-1）追加 barrel 导出，第 5 步（A-5）按 B 执行 |

### 9.2 决策 3 已拍板：A-5 对外面 = B（精选公共面）

> 下文的"三个选项 + 建议"保留作决策依据；**结论在 9.2.1**。

**先说事实**（已核验）：

- 仓库**没有** `package.json` 的 `exports` 字段，amber **不是** npm 公共子路径，导出面 = 仓库内相对导入面。
- `src/amber/index.ts` 是唯一 barrel，当前 re-export：类型（`ParsedMd/ParsedSkill/ParsedArtifactTemplate/PhaseResult/RunContext/Phase/PipelineDefinition/AmberContext/AmberRunArgs`）、上下文 4 函数、`pipeline` 3 函数、3 个模板解析器、`template-resolver` 3 函数、`cli` 4 函数、`pipeline-generator` 1 函数 + 2 类型。
- **amber 之外唯一消费者**是 `src/cli/index.ts:104`，只用 `generatePipeline` + `amberRun`。
- 设计层富类型 `PipelineConfig` / `PhaseConfig` / `PhaseInputConfig` / `PhaseInputSource` / `PhaseOutputConfig`、以及 `meta-pipeline.ts` 的 `META_PIPELINE` / `toPipelineDefinition` / `resolveWorkPaths` / `AMBER_WORK_DIR` **均未**在 barrel 上导出（这是 B 类契约漂移的副作用：富模型"存在但不可达"）。

**要拍的就是：拆分后，谁被承诺为稳定面？** 三个互斥选项：

| 选项 | 内容 | 代价 | 兼容风险 |
|---|---|---|---|
| **A 兼容优先（宽 barrel）** | `index.ts` 继续 re-export 全部既有符号，并追加新拆分子模块的全部导出 | barrel 持续膨胀，内部实现被迫成为稳定契约（未来改内部要顾及"已导出"） | 0 |
| **B 精选公共面（推荐）** | barrel 只 re-export **契约类型 + 入口函数 + 上下文构造**（≈ 现有面 + 补齐 `PipelineConfig` 等契约类型）；拆分出的内部模块路径视为**私有**；约定"`src/amber` 之外只能从 `index.ts` 导入" | 需一次性核对 barrel 清单；少量符号从"事实可达"变"私有" | ≈0（唯一外部消费者只用 2 个函数） |
| **C 无 barrel（deep import）** | 删除 `index.ts`，外部直接 `import ... from '../amber/pipeline.js'` | 维护成本最低 | 调用方与目录结构强耦合，A-5 的"只搬移不改行为"会变成"搬移即对外破坏" |

**我的建议：B。** 依据：A-5 的目标是"模块边界清晰"，若采用 A，拆分后内部实现仍无法自由演进；若采用 C，后续任何文件搬移都是对外破坏。B 让"边界"与"承诺"一致，且迁移成本被事实约束压到接近 0（只有 1 个调用点、2 个符号）。

选 B 时还需顺带确认两个子项：

- **B-1 类型面补齐范围**：`PipelineConfig` / `PhaseConfig` / `PhaseInputConfig` / `PhaseInputSource` / `PhaseOutputConfig` 是否随 A-1 一起正式导出？（建议：**是**，否则富契约仍不可达，B 类漂移会复发）
- **B-2 测试是否可 deep-import**：单测允许直接 import 内部模块路径（建议：**允许**，仅测试放宽，不进 barrel）

#### 9.2.1 落定结论（B + B-1 是 + B-2 允许）

**拍板：B（精选公共面）**。否决 A（宽 barrel → 内部实现被迫成为稳定契约，A-5 目标落空）与 C（无 barrel → 任何文件搬移即对外破坏）。

- **B-1 = 是**：`PipelineConfig` / `PhaseConfig` / `PhaseInputConfig` / `PhaseInputSource` / `PhaseOutputConfig` 随 **A-1** 正式进入 barrel，并作为**唯一契约源**（zod schema + `z.infer` 派生类型），消除"富模型存在但不可达"的漂移复发。
- **B-2 = 允许**：单测可 deep-import 内部模块路径；仅测试放宽，不进 barrel。

**B 的公开面（被承诺为稳定）**：

| 类别 | 符号 |
|---|---|
| 契约类型 | `Phase` / `PhaseResult` / `PipelineDefinition` / `PipelineConfig` / `PhaseConfig` / `PhaseInputConfig` / `PhaseInputSource` / `PhaseOutputConfig` / `RunContext` / `AmberContext` / `AmberRunArgs` / `ParsedMd` / `ParsedSkill` / `ParsedArtifactTemplate` |
| 入口函数 | `generatePipeline`（+ `GeneratePipelineOptions` / `GeneratePipelineResult`）、`amberRun`、`amberInit`、`parseCliArgs`、`buildAmberRunContext` |
| 上下文构造 | `createRunContext` / `createAmberContext` / `resolveAmberContext` / `buildPhaseAgentInput` |
| pipeline 读写/调度 | `parsePipelineYaml` / `parsePipelineYamlFile` / `schedulePhases` |

**A-5 将降为内部**（deep-import 仅限测试，B-2）：`parsers/*` 的 `parseAgentMd*` / `parseSkillMd*` / `parseArtifactTemplate*`、`template-resolver` 三函数、`meta-pipeline` 的内部量（`AMBER_WORK_DIR` / `resolveWorkPaths` 保留导出供 CLI 与测试使用，但**不进入 barrel 承诺面**）。

**约定**：`src/amber` 之外只能从 `index.ts` 导入；barrel 变更 = 契约变更，须在本文档记录。

### 9.3 其他待确认

- **证据锚点**：本文档的 A–G 行号锚点为排查期结论快照；落地前以当前 `src/amber/*.ts` 为准复核。
- **A-1 落地留痕（本轮）**：新增 `src/amber/pipeline-schema.ts`（zod 唯一契约源）、`tests/unit/amber-pipeline-contract.test.ts`（9 例全绿）；改 `amber-types.ts`（改为 re-export schema 派生类型）、`pipeline-generator.ts`（`toYaml` 用 `yaml.stringify`）、`pipeline.ts`（`parseSimpleYaml` 委托 `yaml.parse`，旧实现降级为 `parseSimpleYamlLegacy`）、`index.ts`（B-1 补 5 个契约类型）、`package.json`（新增 `yaml@^2.9.1`）。验证：`tsc --noEmit` 通过；amber 相关 5 个测试文件 51 例全绿。
- **A-2 落地留痕（本轮）**：`src/amber/pipeline.ts` 删除 `parseSimpleYamlLegacy`（约 142 行）、`YAML_LIST_ITEM` / `YAML_KV` 常量、`ListContext` 接口与 `unwrapNested` / `unwrapStrings`；`parsePhases` 用新增 `toStringArray` 规范化列表字段，非数组直接返回 `[]`；`amberLog` import 移除（原仅 compat 分支使用）；`parseSimpleYaml` 顶层守卫增加 `Array.isArray(parsed)` 拒绝。新增 `tests/unit/amber-pipeline-yaml-edge.test.ts`（12 例）。验证：`tsc --noEmit` 通过；amber 相关 **6** 个测试文件 **63/63** 全绿（原 51 + 新增 12）。
- **A-3 落地留痕（本轮）**：新增契约 `src/amber/pipeline-schema.ts` 的 `MaterialKindSchema` / `MaterialInjectSchema` / `MaterialSchema` + `PhaseInputConfig.materials?`；`amber-types.ts` 扩展 `Phase.input` → `{ files?; materials?; sources? }` 并 re-export `Material/MaterialKind/MaterialInject`；barrel `index.ts` 补导出（B-1）。新增 `src/amber/material-resolver.ts`（`phaseMaterialSegment` / `materialSegment` / `resolvePhaseMaterials`，返回 `{resolved,missing}` 不抛错）。`pipeline.ts` 回读 `input.materials[]`（zod 校验）与 `input.sources[]`。`amber-context.ts` 在 `buildPhaseAgentInput` 注入 `## Materials`（按 `goal-acceptance`/`design-constraint`/`implementation-standard` 分段，`none` 跳过），required 缺失 throw、可选缺失 `amberLog('warn')`。`meta-pipeline.ts` `toPipelineDefinition` 透传 `materials`（path 随 `outputDir→workDir` 平移）与 `sources`。新增 `tests/unit/amber-pipeline-materials.test.ts`（9 例）。验证：`tsc --noEmit` 通过；amber **7** 个测试文件 **72/72** 全绿（基线 63 + 新增 9）。
- **A-3 决策留痕**：**D-A3-1** 物料声明在 **phase 级** `input.materials[]`（§6.2/6.3/6.4、§8 一致）；§6.1 "在 `PipelineConfig.input` 下" 的措辞视为笔误（不入 manifest 顶层）。**D-A3-2** 解析与失败语义分离：`resolvePhaseMaterials` 纯 IO、返回结构化结果，throw/WARN 由 `buildPhaseAgentInput` 判定。**D-A3-3** `inject` 可选，缺省由 `kind` 派生、显式值可覆盖（含 `none`）。**D-A3-4** 物料 `path` 基准 = `runContext.puebloPath`（与 `input.files` 一致）。
- **A-3.3 落地留痕（本轮，§6.3）**：新增 `src/amber/meta-material-planner.ts`（`buildMaterialInventory` 产出物料盘点 + 冲突/缺口：`duplicate-id`/`required-missing`(error)、`optional-missing`/`unreadable`/`image-deferred-to-vision`/`no-materials`(warn)；`collectMaterialAssignments` 校验各 Phase `input.materials[]` 对源清单 id 的可追溯性）。`meta-pipeline.ts` 新增 `buildMetaPipeline(materials?)`（同一份声明挂到 analyze+generate 两 Phase 的 `input.materials[]`，空不入键，不改 `META_PIPELINE` 常量），并改写 analyze/generate 两段 prompt（analyze 产出 `materials`+`materialConflicts`；generate 按 kind 把物料归入各 Phase `input.materials[]`）。`pipeline-generator.ts` 新增 `GeneratePipelineOptions.materials?` 并改用 `buildMetaPipeline`。`index.ts` barrel 补 `buildMetaPipeline` + planner 公共面。新增 `tests/unit/amber-meta-materials.test.ts`（12 例）。验证：`tsc --noEmit` 通过；amber **8** 个测试文件 **84/84** 全绿（基线 72 + 新增 12）。
- **A-3.3 决策留痕**：**D-A33-1** 物料声明在 Meta-Pipeline 的 **analyze/generate 两 Phase** 的 `input.materials[]`（同一份），使两阶段均经 A-3 注入 `## Materials`。**D-A33-2** 盘点为**纯声明层**（id/kind/path 存在性 + 一致性），不读内容——内容 IO 归 A-3 的 `resolvePhaseMaterials`，二者关注点分离。**D-A33-3** 冲突分级对齐 §6.4：required 缺失/id 重复 = `error`（`hasErrors` → 可中止）；其余 = `warn`（不阻断）。**D-A33-4** 分配**可追溯校验**由 `collectMaterialAssignments` 承担（未知 id 指认），实际分配决策仍由 generate 的 LLM 依据清单与 kind 完成（不在引擎侧硬编码 Phase 归属）。**D-A33-5** `buildMetaPipeline()` 无物料时返回 `META_PIPELINE` 本体、不写 `materials` 键，保持既有 `meta-pipeline.yaml` 形状与 round-trip 无损。
- **A-4 落地留痕（本轮，§6.4 端到端验收）**：`cli.ts` 新增 `parseMaterialArg(spec)`（`<kind>:<path>[:required]` → `Material`），`InitArgs.materials[]` + `parseInitArgs` 支持可重复 `--material`；`amberInit` 生成前用 `buildMaterialInventory` 早检（error 级冲突 → throw 中止），并把 `materials` 透传 `generatePipeline`。新增 `tests/integration/amber-e2e.test.ts`（6 例）：`parseMaterialArg` 形态（含 Windows 盘符冒号、非法 kind/缺分隔符）；「一句话 + 4 类物料 → meta-pipeline.yaml → fake LLM 写 analysis.json/pipeline.yaml → amberRun → artifacts/*.md + ## Materials 注入」全链路；required 缺失 → `amberInit` 中止且不落契约文件；可选缺失 → 不阻断、artifacts 照落。验证：`tsc --noEmit` 通过；amber **9** 个测试文件 **91/91** 全绿（基线 85 + 新增 6）。
- **A-4 决策留痕**：**D-A4-1** `--material` 形态定为 `<kind>:<path>[:required]`，只在**首个** `:` 切分以保留 Windows 盘符；`id` 由 `<kind>-<basename>` 派生（稳定可追溯，重复 id 交由 planner 报错）。**D-A4-2** `amberInit` 在生成前做**声明层早检**（`buildMaterialInventory` 的 error 级冲突即中止），把 §6.4 的失败语义前移到「生成前」而非仅 analyze 阶段。**D-A4-3** 物料 `path` 基准与 `input.files`/A-3 一致 = `runContext.puebloPath`；故 CLI 端 early-check 用 `repoPath`，运行时由 `buildPhaseAgentInput` 用 `puebloPath`，两端均相对「仓库根」。**D-A4-4** 端到端基线用 **fake `executeTurn`** 重放 analyze/generate（不触网、确定性），断言冻结在三处：meta-pipeline.yaml 的 `input.materials[]`、生成阶段 `roleDirectives` 的 `## Materials`、`artifacts/` 落盘。**D-A4-5** 4 类物料取可注入的 `requirement-spec/uiue-spec/design-spec/code-standard`（`image` 走 vision、`architecture` 属可选通道，不纳基线）。
- **基线说明**：仓库全量测试当前有 49 例失败，全部落在与 amber 无关的模块（desktop/task-runner/deepseek-adapter/context-resolver 等，涉及文件本轮**未改动**），属既有问题；Wave 1 的改动不引入新失败。
