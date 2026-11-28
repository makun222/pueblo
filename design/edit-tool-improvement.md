# Edit 工具设计（As-Built）

> 状态: ✅ 活跃（原草案 2026-07-03，2026-11 按已落地实现重写）
> 源码依据: `src/tools/edit-tool.ts`、`src/tools/edit-text-match.ts`、`src/providers/provider-adapter.ts`、`src/tools/tool-service.ts`
> 测试: `tests/unit/edit-tool.test.ts`、`tests/unit/tool-service.test.ts`

## 0. 一页结论

| 能力 | 状态 | 落点（符号名，避免行号漂移） |
|------|------|------|
| 空白容错匹配 | ✅ 已实现 | `edit-text-match.ts` `findEditTextMatches()` |
| 唯一匹配门槛（歧义即失败） | ✅ 已实现 | `edit-tool.ts` `prepareTextEditOutcome()` |
| 零命中可行动诊断 | ✅ 已实现 | `edit-text-match.ts` `describeEditTextMiss()` |
| 行模式（省略 `oldText` + 行区间） | ✅ 已实现 | `edit-tool.ts` `prepareTextEditOutcome()` |
| 整文件创建/覆盖（`oldText` 为空且无行区间） | ✅ 已实现 | `edit-tool.ts` `prepareCreateFileOutcome()` |
| `write` vs `edit` 决策规则 | ✅ 已实现 | `tool-service.ts` `fileMutationDecisionRule`（两处共用） |
| 审批预览 + shadow staging + `undo_edit` | ✅ 已实现 | `buildEditApprovalPreview()` / `applyPendingEditOutcome()` |
| 行后插入（独立模式） | ❌ 未实现 | 见 §5 未落地提案 |
| 追加模式 | ❌ 未实现 | 见 §5 未落地提案 |
| `dryRun` 独立参数 | ❌ 未实现 | 由审批预览替代，见 §2.8 |
| 正则 `oldPattern` | ❌ 未实现 | 见 §5 未落地提案 |

结论：本次实现走的是「**不新增工具、不新增枚举参数**」的路线——只在 `edit` 的既有参数上补齐容错与行区间语义，并把“整文件意图”显式引导到 `write`。

---

## 1. 职责边界与失败模式

`edit` 与 `write` 是互补的两条文件写入路径：

| 意图 | 正确工具 | 说明 |
|------|---------|------|
| 新建文件 / 整体重写 / 生成产物 | `write` | 一次调用写全量，**不需要**先 `read`，也**不需要** `oldText` 匹配 |
| 已有文件的定点修改 | `edit` | 先 `read`，`oldText` 必须唯一命中当前内容 |

实际故障模式（本次改进直接针对）：

1. 模型把“整文件重写”误当 `edit`，`oldText` 必然不匹配，然后反复重试；
2. 模型给出的 `oldText` 与文件只差行尾空格/缩进，精确匹配失败；
3. 匹配失败只回一句 “text not found”，模型无法自我纠正；
4. `edit`/`write` 的描述各自演化，导致“什么时候用哪个”在提示层就自相矛盾。

约束：`oldText` 为空的语义必须与既有 schema、审批预览、`undo_edit` 兼容，不能引入第三个写入工具。

---

## 2. 已落地架构

### 2.1 模块划分

| 文件 | 职责 |
|------|------|
| `src/tools/edit-tool.ts` | 参数校验、路径解析、范围解析、匹配决策、审批预览、写入与回滚 |
| `src/tools/edit-text-match.ts` | 纯函数匹配层：分层匹配、命中位置、零命中诊断（不碰文件系统） |
| `src/providers/provider-adapter.ts` | `edit` 参数 schema 与工具描述（模型可见契约） |
| `src/tools/tool-service.ts` | 注册 `edit`/`write`，并注入两者共用的决策规则文本 |
| `scripts/report-edit-read-before.cjs` | 只读度量：`edit` 前未 `read` 的比例、整文件覆盖式 `edit` 次数 |

设计的核心取舍：**把匹配逻辑抽成无 I/O 的纯函数**。这样 `describeEditTextMiss()` 与错误消息可以单测，且错误文本与工具描述不会随主流程改动而漂移。

### 2.2 决策流程

```
edit(path, oldText, newText, [startLine], [endLine])
  │
  ├─ isCreateFileEdit === true（oldText 为空且无行区间）
  │     └─ prepareCreateFileOutcome()
  │          ├─ 文件不存在 → 创建
  │          └─ 文件已存在 → 整文件覆盖（审批预览标记 isWholeFileOverwrite）
  │
  ├─ 行模式（oldText 为空，且 startLine 或 endLine 存在）
  │     └─ extractLines(content, startLine, endLine) → 用 newText 替换该区间
  │
  └─ 文本模式（oldText 非空）
        └─ findEditTextMatches(scopedContent, normalizedOldText)
              ├─ 0 命中 → describeEditTextMiss() 生成诊断并失败
              ├─ >1 命中 → 歧义错误 + 命中行号 + 缩小范围建议
              └─ 1 命中 → 按 tier 替换 → 写入（经审批与备份）
```

行区间在进入匹配前先裁剪为 `scopedContent`，因此文本模式与行模式共享同一套“范围 → 替换 → 恢复到整文件”的写回逻辑。

### 2.3 容错匹配：三层，取第一个有命中的层级

`TIERS = ['exact', 'ws-trim', 'ws-collapse']`，`findEditTextMatches()` 的语义是「**返回第一个产生命中的层级**」，而不是跨层合并候选：

| tier | 每行归一化 | 何时尝试 | 代价 |
|------|-----------|---------|------|
| `exact` | 原样 | 总是先试 | 无 |
| `ws-trim` | 去掉行尾空格/Tab（`/[ \t]+$/`） | `exact` 零命中后 | 不会改变行首缩进 |
| `ws-collapse` | 所有空白折叠为单个空格 + `trim()` | `ws-trim` 零命中后 | 会忽略缩进差异，匹配面最大 |

两个保护条件：

1. **小片段不降级**：`isFuzzyAllowed()` 要求 `oldText` 至少 2 行，或 `oldText.trim()` 长度 ≥ 24 字符（`MIN_FUZZY_CHARS`）。避免 `oldText: "}"` 这类碎片在容错层到处命中。
2. **先精确后容错**：只要存在 `exact` 命中，就绝不进入容错层，保证正常编辑行为不被容错改变。

注意（已知语义）：若某层产生多个命中，直接按**该层**的命中数报歧义，不会为“求得唯一”而继续降级到更松的层。这是刻意的——更松的层只会命中更多。

### 2.4 唯一匹配与歧义

- 文本模式的硬门槛是 `matchCount === 1`；`0` 与 `>1` 都是失败。
- 歧义错误包含：路径、范围、命中行号（最多 3 处，超出显示 `...`）、以及两条纠正建议（补充上下文 / 传 `startLine`+`endLine`），并附 `EDIT_WHOLE_FILE_HINT`。
- 行模式（显式行区间）本身就是消歧手段，但仍校验区间落在文件内。

### 2.5 零命中诊断

`describeEditTextMiss()` 依次回答三个问题，避免只回 “not found”：

| 情况 | 返回信息的要点 |
|------|---------------|
| 全文恰好一处 | 命中行号 + 匹配层级；若给了范围，说明“文本在范围外”，并给出应调整到的行号 |
| 全文多处 | 各处行号，提示补充上下文或改用行区间 |
| 全文都没有 | 最接近的块（按空白归一化后相等行数打分）+ 第一个不一致的 `oldText` 行号，并展示期望值/实际值（各截断 80 字符） |

诊断文本与 `EDIT_WHOLE_FILE_HINT` 同住 `edit-text-match.ts`，属于“错误消息即接口”的一部分。

### 2.6 行模式（省略 `oldText` + 行区间）

- 触发：`oldText.length === 0` 且 `startLine`/`endLine` 至少一个存在（仅空白的 `oldText` 不算）。
- 行号 **1-based、闭区间**；`startLine` 省略视为 1，`endLine` 省略视为文件末行。
- 越界（`<1` 或 `> 总行数`）直接报错，不做静默裁剪。
- `newText` 为空字符串时即“删除该区间”，行号自动重排（无需独立 `deleteLines` 工具）。
- 非存在文件上的行模式报错，不会被当成创建。
- 未实现“行后插入”与“文件末尾追加”：它们无法用“区间替换”无损表达，需要新增 `mode` 枚举，收益不足以抵消契约复杂度。

### 2.7 整文件创建 / 覆盖

- 触发：`oldText` 为空且**没有**任何行区间。
- 文件不存在 → 创建；已存在 → 整文件覆盖。两者都走审批预览，覆盖时预览显式标记 `isWholeFileOverwrite`，让用户看见这是全量替换。
- 工具描述明确：`write` 才是整文件意图的**预期路径**；`edit` 的整文件覆盖仅为兼容旧调用，不应作为首选。
- schema 层拒绝“带行区间的创建文件”组合（`rejects ranged create-file edits in the provider schema`）。

### 2.8 审批、staging 与回滚

- `buildEditApprovalPreview()` 在任何写入前给出：路径、范围、`oldTextChars`、当前命中数（非 `exact` 时注明“将按空白归一化替换”）、diff 风格摘要。
- 落盘前内容进入 shadow copy（`shadowRoot`）；`keep` 才应用到工作区，`discard` 不改动原文件。
- 写入前保存 `previousContent`，`undo_edit` 直接还原，不区分文本模式/行模式。
- 没有独立 `dryRun` 参数：审批预览 + shadow staging 已覆盖“先看 diff 再决定”的需求，再加 `dryRun` 会形成两套预览语义。

### 2.9 行尾处理

读取时统一 `CRLF → LF`；写回时按原文件的首个行尾风格恢复（`\n` 或 `\r\n`）。比较发生在归一化后的内容上，因此 `ws-trim` 不需要单独处理 `\r`。

### 2.10 工具描述与决策规则同源

`tool-service.ts` 里定义一次 `fileMutationDecisionRule`，同时拼进 `edit` 与 `write` 的描述。目的：两段提示不可能再出现“一个说优先 edit、一个说优先 write”的漂移。`EDIT_WHOLE_FILE_HINT` 同理，只定义一次，失败消息与描述共用。

---

## 3. 参数契约

```typescript
interface EditParameters {
  path: string;        // 必需：目标文件路径
  oldText: string;     // 必需字段，但可传空串（语义见 §2.6/§2.7）
  newText: string;     // 必需：替换后的文本；空串表示删除区间
  startLine?: number;  // 可选：1-based，闭区间
  endLine?: number;    // 可选：1-based，闭区间
}
```

组合合法性：

| `oldText` | 行区间 | 结果 |
|-----------|--------|------|
| 非空 | 无 | 全文唯一匹配替换 |
| 非空 | 有 | 范围内唯一匹配替换（命中在范围外会得到专门诊断） |
| 空 | 有 | 行模式：替换/删除该区间 |
| 空 | 无 | 整文件创建或覆盖 |

---

## 4. 测试锚点

`tests/unit/edit-tool.test.ts` 覆盖的行为（与上文章节一一对应）：

| 章节 | 代表用例 |
|------|---------|
| §2.3 容错 | `falls back to whitespace-normalized matching when exact match fails` |
| §2.4 歧义 | `rejects ambiguous edits when the exact text appears multiple times` |
| §2.5 诊断 | `reports that text exists outside the requested line range`、`reports the closest block and first differing line on a miss`、`points whole-file intent at write when oldText does not match` |
| §2.6 行模式 | `replaces a single line ...`、`replaces multiple lines ...`、`replaces from startLine to end of file`、`replaces from start of file when only endLine is provided`、`handles out-of-bounds startLine gracefully`、`fails gracefully when using line mode on a non-existent file` |
| §2.7 整文件 | `creates a missing file when oldText is empty`、`overwrites a non-empty existing file ...`、`marks a whole-file overwrite in the approval preview` |
| §2.8 审批/staging | `builds an approval preview with short summary and diff-style detail`、`stages edits in a shadow copy and applies them after keep`、`discards staged edits without mutating the workspace file` |
| 契约 | `accepts empty oldText for file creation in the provider schema`、`rejects ranged create-file edits in the provider schema`、`accepts single-sided line bounds ...` |

---

## 5. 未落地提案（保留背景，不视为承诺）

| 提案 | 状态 | 不落地/暂缓理由 |
|------|------|----------------|
| 行后插入（`insertAfter`） | ❌ | 需要新增 `mode` 枚举；与“区间替换”语义重叠，模型可用 `startLine=endLine=k+1` 的替换等效表达 |
| 文件末尾追加 | ❌ | 可用行模式表达；独立参数会增加契约面 |
| `dryRun: true` | ❌ | 审批预览 + shadow staging 已满足；两套预览语义会互相漂移 |
| `oldPattern` / `oldFlags` 正则 | ❌ | 正则跨行匹配、回溯风险、错误信息质量都显著劣于文本块匹配 |
| Levenshtein 候选排序 | ❌ | 首个不一致行 + 最接近块已足够行动；复杂度收益比低 |

---

## 6. 度量与后续

- `scripts/report-edit-read-before.cjs` 只读统计：`edit` 调用数、`edit` 前未 `read` 同路径的比例与失败率、`oldText` 为空的整文件覆盖次数、`write` 调用数，以及 Top N “未读先改”路径。
- 当前阶段是**引导而非强制**：描述里要求“先读后改”，但工具层不拒绝未读的 `edit`（避免误伤合法的连续修改）。
- 后续若要强制，建议先看该脚本的 P3 指标，再决定是“警告”还是“拒绝”，并把策略放进 `getToolExecutionPolicy()` 而不是散落在 `edit-tool.ts`。

## 7. 变更记录

| 日期 | 变更 |
|------|------|
| 2026-07-03 | 初版草案：行级操作 A、容错 B、预览 C、正则 D |
| 2026-11 | 按实现重写：A 的行替换、B 的三层容错、诊断、整文件/write 决策规则、审批与回滚已落地；C/D/插入/追加明确不实现 |
