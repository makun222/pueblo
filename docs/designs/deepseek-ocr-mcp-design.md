# DeepSeek OCR MCP 设计（M1）

> 目标：让 Pueblo（学习助手）能吃「数学题 PDF → 文本 → 讲解」。
> 决策：**引入**。理由不是"OCR 比 vision 强"，而是 vision **拿不到 PDF**（只接受单图 32MiB）。

## 1. 决定性的约束（不是偏好，是事实）

| 约束 | 证据 | 后果 |
|---|---|---|
| MCP 调用 30s 硬超时 | `src/mcp/mcp-connection.ts:20` `DEFAULT_TIMEOUT_MS = 30_000`；`callTool` 不传 timeout | 同步 OCR 工具必然超时 |
| 服务端总时限 180s | OCR 官方文档 | 多页 PDF 会跨过 30s 墙 |
| 客户端断开**不取消**、照常计费 | OCR 官方文档·计费 | 超时≠止损，等于白花钱 |
| 200 也可能是错误 | 识别开始即返回 200，失败时 body 是 `{error}` | 必须检查 body.error，不能只看 status |
| `read` 工具限制在 workspace 内 | `src/tools/read-tool.ts:82-90` | 结果必须落在 workspace，否则模型读不到 |
| bridge 的 cwd ≠ agent workspace | `mcp-connection.ts:80` spawn 未传 cwd（继承主进程） | 落盘目录不能靠 cwd 猜，必须显式传 `outputDir` |

## 2. 形态决策

### 2.1 独立 server，而不是塞进 vision bridge

| 方案 | 优点 | 缺点 | 判决 |
|---|---|---|---|
| A 扩展 `deepseek-vision-bridge.mjs` | 少一个进程、天然共享 key | vision 是「25s 内一次往返」的无状态模型；OCR 需要 job 状态机 + 长连接 + 落盘。混在一起：多页 PDF 的几 MB JSON 解析会阻塞事件循环，拖慢 `describe_image`；OOM 风险共享 | ✗ |
| B 新增 `deepseek-ocr-bridge.mjs`（**采用**） | 语义清晰（`mcp__deepseek-ocr__*`）、崩溃隔离、可独立演进；复用同一 `apiKeyName` 即复用凭据 | 多一个 node 进程（~40MB）；JSON-RPC 代码重复 | ✓ |
| C 抽公共 lib 再复用 | 无重复 | 需重构 vision（有 contract test 保护，但收益/风险比不划算） | M2 再议 |

**明确接受的技术债**：JSON-RPC 最小实现与 allowedRoots 校验暂时与 vision bridge 各一份。
缓解：新 bridge 的 `allowedRoots` 语义、错误码、`isPlainObject`/`errText` 等行为与 vision **逐字对齐**，有 contract test 断言双方同构。

### 2.2 为什么是「长轮询」而不是「submit + 让 agent sleep」

`ocr_recognize` 内部最多等 `maxWaitMs`（默认/上限 25000，留在 30s 墙内侧）：

- 1–3 页：**一次调用就拿到结果**（最常见，体验最好）；
- 多页：返回 `status: running` + `jobId`，agent 再调 `ocr_status`（同样长轮询）。
  **无需 sleep、无需客户端改动、无需轮询退避逻辑。**

这是唯一能在「不改 Pueblo 核」的前提下吃掉 180s 任务的形态。

### 2.3 结果落盘 + 指针消费

一次识别产出 3 个文件（`<outputDir>/<jobId>/`）：

| 文件 | 内容 | 谁消费 |
|---|---|---|
| `document.md` | **清洗后**纯文本（去 `<｜ref｜>`/`<｜box｜>`），按页分节 | `read`，直接喂讲解 |
| `pages.json` | 官方原始 `pages[]`（**保留坐标**） | 需要裁图时定位 |
| `meta.json` | 页数、usage、finish_reason、时长、文件路径 | `ocr_status` 读它（小） |

工具返回值**只给摘要 + 绝对路径 + 首页预览**，不回全文。
理由：20 页 OCR 原文直接进上下文会烧掉数万 token 且稀释题目信息；Pueblo 的 `grep/glob/read` 已经是「指针消费」范式，OCR 应当同构。

### 2.4 为什么还要 `ocr_get_text`（一个被验证的可用性缺口）

设计的第一个版本只依赖「落盘 + `read`」，实现后发现两个事实拼起来会断路：

1. `read` 把路径限制在 **agent workspace** 内（`src/tools/read-tool.ts:82-90`）；
2. bridge 的 cwd 是 **Pueblo 根**，且模型默认并不知道 workspace 的绝对路径。

于是「默认输出目录」产出的文件，模型可能根本读不到。
`ocr_get_text(jobId, page?, maxChars?)` 让文本**不经文件系统**回到模型：分页、带长度上限、自动去标记。
`outputDir` 仍可用于崩溃恢复（bridge 重启后 jobs 清空，磁盘是唯一真相）。

这是「接口要么端到端可用，要么不算完成」的直接体现——比要求模型先 `exec pwd` 再传绝对路径更可组合。

## 3. 接口契约

### `ocr_recognize`
| 参数 | 必填 | 说明 |
|---|---|---|
| `filePath` | ✓ | PDF/DOC/DOCX/PPT/PPTX/PNG/JPEG/WebP/GIF/BMP/TIFF，≤100MiB，须在 allowed roots 内 |
| `purpose` | | `rich_layout_recognition`（默认，保留坐标）\| `text_recognition` |
| `outputDir` | | 建议传 **workspace 内绝对路径**（否则 `read` 可能拒绝）；缺省 `DEEPSEEK_OCR_OUTPUT_DIR` → `<cwd>/.pueblo/ocr` |
| `maxWaitMs` | | 1–25000，默认 25000 |

**幂等**：同一 `filePath+purpose` 且仍在 running 时，重复调用返回**同一个 jobId**，不重复提交（防重复计费）。

### `ocr_status`
`jobId` + 可选 `maxWaitMs`。job 不存在（bridge 重启）→ 明确报错并提示查落盘目录。

### `ocr_get_text`
`jobId` + 可选 `page`（1-based）/`maxChars`（默认 4000，上限 20000）/`outputDir`（崩溃恢复用）。
返回**去标记**的纯文本，超长给截断提示。需要坐标时读 `pages.json`。

### 刻意不提供
- `ocr_cancel`：服务端不可取消，给这个工具等于撒谎（断连仍计费）。
- 全文内联返回：见 §2.3。

## 4. 已知代价（引入方需签字的部分）

1. **不可取消计费**：agent 放弃后，服务端仍跑完并计费。1.5 元/千页 → 单页 0.0015 元，损失可忽略（这也是本项目值得做的量化依据）。
2. **bridge 重启 = 在途结果丢失**（HTTP 连接断，钱已花）。缓解：拿到即原子写盘；Pueblo 长驻子进程，重启罕见。
3. **公式保真度未验证**：官方只说 `text` 是「模型原始输出，不做任何清理」，**不承诺 LaTeX**。数学题 PDF 若含复杂公式/公式排版，需以真实试卷实测后再决定是否需要在 Skill 层加「OCR 文本 → 主模型重写成 LaTeX」的校正步。
4. **图形不解决**：OCR 不给图（`rich_layout` 也只给 box 坐标）。几何图/函数图像仍需裁图 → `describe_image`，而这需要 PDF 渲染能力（当前无 `pdfjs`/`sharp`）→ **M2**。

## 5. 里程碑

- **M1（本次）**：bridge + 配置 + contract test。能力可用：PDF→文本→讲解。
- **M2**：`pages.json` 的 box → 裁图 → `describe_image`（需引入 PDF 渲染依赖，届时单独评估）。
- **M3**：沉淀 `math-pdf-tutor` skill（识别→定位题号→讲解→验算），把编排固化成可复用流程。
