# Amber 使用说明

> 适用版本：当前 `main`（`src/amber/**`，A-5 拆分后）。
> 本文只写**已验证存在**的路径，凡"尚未接线 / 仅库 API 可用"均显式标注。

## 1. Amber 是什么

Amber 是 Pueblo 的**多阶段 Agent 流水线运行器（Multi-Phase Agent Pipeline Runner）**。

它把一件复杂任务写进 `pipeline.yaml`，拆成若干有序的 Phase；运行时按依赖顺序逐个 Phase 驱动 `CamelAgent`，每个 Phase 的产出落成一份 markdown 产物。

```
需求 → pipeline.yaml(phases) → 逐 Phase 驱动 CamelAgent → .amber/tasks/<taskId>/artifacts/<phaseId>.md
```

两个能力：

| 能力 | 作用 | 输入 | 输出 |
|---|---|---|---|
| **amber init** | 生成流水线 | 一句话需求 / 需求文档 | `.amber/tasks/<taskId>/pipeline.yaml` |
| **amber run** | 执行流水线 | `pipeline.yaml` | `.amber/tasks/<taskId>/artifacts/<phaseId>.md` |

---

## 2. 当前入口：只有一个

**唯一对用户开放的入口是 REPL 斜杠命令 `/amber init <需求>`**（`src/cli/index.ts:1768`）。

需要特别注意的三件事：

1. **没有 `/amber run`**。`/amber` 只接受 `init`，其他子命令直接返回 `INVALID_SUBCOMMAND`（`src/cli/index.ts:1770-1774`）。
2. **`/amber init` 会连续执行两步**（`src/cli/index.ts:1782-1789`）：
   - 先用内置 meta-pipeline 调真实 LLM 做出 `pipeline.yaml`；
   - 紧接着**自动执行**刚生成的 `pipeline.yaml`，产出 `artifacts/*.md`。
   > 它不是"只生成"，而是"生成 + 执行"。这一条同时意味着**两次真实 LLM 调用**（成本 / 耗时）。
3. `amberRun` / `amberInit` / `generatePipeline` 是**库 API**，目前只有 `amberRun` 被 CLI 用到（`src/cli/index.ts:1786,1789`）；`amberInit` **尚未接入任何 CLI**，仅测试在用。

---

## 3. 前置条件

### 3.1 构建产物

入口是 `dist/cli/index.js`（`package.json:8,14`），仓库里**没有** `dist/`：

```bash
npm install
npm run build          # 或最小化：npm run build:main
```

### 3.2 配置 LLM Provider

Amber 不传 `executeTurn` 时直接抛 `executeTurn not configured — no LLM provider wired`（`src/amber/cli/run.ts:19-21`），所以**必须先配好模型**：

```text
/model                       # 查看/选择 provider 与 model
```

当前 README 明确验证过的是 **GitHub Copilot 首要路径**（`README.md:266`）；DeepSeek 走 `/provider-config deepseek set-key <apiKey>`，Copilot 走 `/auth-login`。

### 3.3 在目标工程目录里启动

`/amber init` 用 `process.cwd()` 当 `repoPath`（`src/cli/index.ts:1783`），**所有产物都落在 cwd**。请在"要处理的那个工程"目录下启动 Pueblo：

```bash
cd D:\path\to\your-project
node D:\WorkSpace\pueblo\pueblo\dist\cli\index.js
```

---

## 4. 案例 A：免 LLM 冒烟（先确认 Amber 是活的）

不想花 token 又想确认链路完整，直接跑端到端测试。它用 fake `executeTurn` 确定性重放"需求 → meta-pipeline → pipeline.yaml → 执行 → artifacts"：

```bash
npx vitest run tests/integration/amber-e2e.test.ts
```

它冻结了三处契约（`tests/integration/amber-e2e.test.ts:5-13`）：meta-pipeline 的 `input.materials[]`、生成阶段 `## Materials` 注入、`artifacts/` 落盘。

---

## 5. 案例 B：一句话需求走完整链路（推荐的真实案例）

**准备一个试炼目录**（强烈建议：真实运行会改文件，用临时/干净目录）：

```bash
mkdir D:\tmp\amber-demo && cd D:\tmp\amber-demo
mkdir src
# 造两个带 TODO 的文件
echo "// TODO: 提取公共函数
export const a = 1;" > src\a.ts
echo "// TODO: 补充单测
export const b = 2;" > src\b.ts
```

**启动 Pueblo 并执行**：

```bash
node D:\WorkSpace\pueblo\pueblo\dist\cli\index.js
```

```text
/model
# 选择一个 provider + model

/amber init 整理 src 下的 TODO 注释，汇总成一份 TODO 清单写到 docs/todo.md
```

**预期发生**（对应 `src/cli/index.ts:1782-1789`）：

1. 写出骨架 + meta-pipeline；
2. meta-pipeline 的 `analyze` → `generate` 两个 Phase 由真实 LLM 跑完，覆盖出最终的 `pipeline.yaml`；
3. 自动执行该 `pipeline.yaml`，每个 Phase 产出一份 `artifacts/<phaseId>.md`。

**怎么看结果**：

```text
.amber/tasks/<taskId>/requirement.md      # 你的需求原文
.amber/tasks/<taskId>/meta-pipeline.yaml  # 生成器（analyze → generate）
.amber/tasks/<taskId>/analysis.json       # analyze Phase 产出（若该阶段成功）
.amber/tasks/<taskId>/pipeline.yaml       # ★ 最终流水线
artifacts/<phaseId>.md          # ★ 每个 Phase 的产物
```

日志（若启用）：`.logs/amber/amber-<date>.log`，形如 `[INFO] [amber] amberRun.camelCreate,phaseId:analyze`。

---

## 6. 路径契约（相对仓库根的**唯一**基准）

来自 `src/amber/meta-pipeline.ts:16,36-41`，两个入口共用，避免出现两套目录：

| 键 | 路径 |
|---|---|
| 工作根 | `.amber/tasks/<taskId>`（常量 `AMBER_WORK_DIR` = `.amber/tasks`） |
| requirement | `.amber/tasks/<taskId>/requirement.md` |
| analysis | `.amber/tasks/<taskId>/analysis.json` |
| pipeline | `.amber/tasks/<taskId>/pipeline.yaml` |
| metaPipeline | `.amber/tasks/<taskId>/meta-pipeline.yaml` |

> D1/D2/D4：`AMBER_WORK_DIR` 是**任务根前缀**（`.amber/tasks`），每个任务独占
> `.amber/tasks/<taskId>/`；缺省 `outputDir` 落到该目录，旧扁平单例 `.amber/init` 已废弃并删除。

产物目录固定为 `<taskDir>/artifacts/<phaseId>.md`（`taskDir` = `.amber/tasks/<taskId>`，由 `--pipeline` 路径推导），不存在则自动创建（`src/amber/cli/run.ts:189-194`）。

---

## 7. 进阶：库 API

需要脚本化 / 批量时直接调库（`src/amber/index.ts:82-83`）：

```ts
import { amberRun, amberInit, generatePipeline } from './src/amber/index.js';

// 执行已有 pipeline
await amberRun(
  ['--pipeline', '.amber/tasks/<taskId>/pipeline.yaml', '--repo-path', '.'],
  executeTurn, // 必传；真实场景用 TaskRunner.executeTurn
);

// 生成 pipeline（支持物料；把 executeTurn 注入即可真跑）
await amberInit(
  [
    'init',
    '--requirement', '整理 src 下的 TODO 注释',
    '--material', 'code-standard:docs/style.md:required',
  ],
  executeTurn,
);
```

`amber run` 支持的参数（`src/amber/cli/args.ts:19-26`）：

| 参数 | 说明 |
|---|---|
| `--repo-path` | 目标仓库根，**必填**，缺失抛错（`src/amber/cli/run.ts:115-117`） |
| `--agent-template` | agent 模板名，默认 `code-master` |
| `--pipeline` / `--pipeline-path` | pipeline 文件路径 |
| `--extra-prompt` | 额外提示词，**可重复** |

`amber init` 支持的参数（`src/amber/cli/init.ts:26-59`）：

| 参数 | 说明 |
|---|---|
| `--requirement` / `-r` | 需求文本（与 `--spec` 二选一，否则 `process.exit(1)`） |
| `--spec` / `-s` | 需求文档路径，读其全文 |
| `--output` / `-o` | 输出目录，默认 `.amber/tasks/<taskId>`（taskId 由需求派生） |
| `--run` | 生成后立即执行 |
| `--material` | 物料声明，可重复 |

### `--material` 形态

`<kind>:<path>[:required]`（`src/amber/cli/args.ts:63-103`），`kind` 取值（`src/amber/pipeline-schema.ts:34-41`）：

`requirement-spec` / `uiue-spec` / `design-spec` / `code-standard` / `architecture` / `image`

- `path` 基准 = `repoPath`；
- `:required` 表示缺失即失败；`amber init` 在**生成前**就做声明层早检，冲突（required 缺失 / id 重复）直接中止（`src/amber/cli/init.ts:83-98`）。
- `image` 只声明、不注入 `roleDirectives`，走既有 vision 通道（`src/amber/pipeline-schema.ts:30-33`）。

---

## 8. 内置资产

| 资产 | 路径 |
|---|---|
| Agent 模板 | `.amber/agent-template/{code-master, architect, debugger, philosopher, writer}/agent.md` |
| 产物模板 | `.amber/artifacts/{prd, design-spec, task-decomposition, test-plan}-template.md` |
| 共享规范 | `.amber/shared-standards.md` |
| Skill 模板 | `.amber/skill-template/<skill-id>/SKILL.md`（文件名必须是 `SKILL.md`；目录缺失时 `discoverSkills` 静默返回空） |

默认模板是 `code-master`（`src/amber/cli/args.ts:13`）。

---

## 9. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `/amber run ...` 报 `INVALID_SUBCOMMAND` | 命令不存在。执行通道被 `amber init` 内联了；要单独执行请用库 API `amberRun` |
| `executeTurn not configured — no LLM provider wired` | 未配 provider，或直接调库时忘了传 `executeTurn` |
| `node dist/cli/index.js` 找不到文件 | 没构建，先 `npm run build` |
| 产物跑到别的目录去了 | `/amber init` 以 `process.cwd()` 为 `repoPath`，请先 `cd` 到目标工程 |
| 想用物料但 REPL 没有 `--material` | REPL `/amber init` 只收需求文本；物料需走库 API `amberInit` |
| 一次 `/amber init` 费用/耗时偏高 | 正常：它跑两轮真实 LLM（meta-pipeline + 生成的 pipeline） |

---

## 10. 验证口径

```bash
npx tsc --noEmit                 # 类型检查
npx vitest run amber             # amber 相关单测 + 集成（基线 12 files / 108 tests）
npx vitest run tests/integration/amber-e2e.test.ts   # 端到端
```

> 注意：`tests/**` 不在 `tsconfig` include 内，仅 vitest 覆盖；仓库另有 37 个 pre-existing 非 amber 失败，与 amber 无关，勿混算。

---

## 11. 相关文档

- 设计：`design/subsystem/amber-init.md`（迁移中）与 `docs/amber-init-design.md`
- 端到端基线：`tests/integration/amber-e2e.test.ts`
