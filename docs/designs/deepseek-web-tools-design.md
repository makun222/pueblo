# DeepSeek 网页搜索 / 抓取工具设计（As-Built）

> 状态: ✅ 已实现（CLI 已注入；Desktop 未注入，见 §6）
> 源码: `src/providers/deepseek-tools-client.ts`、`src/tools/deepseek-web-tools.ts`、`src/providers/provider-adapter.ts`、`src/tools/tool-service.ts`
> 测试: `tests/unit/deepseek-tools-client.test.ts`、`tests/unit/deepseek-web-tools.test.ts`、`tests/unit/tool-service.test.ts`

## 1. 问题与决策

Pueblo 需要一个「查最新信息」的能力：模型自身的知识有截止时间，而对“今天/本周/这个版本”这类问题，猜答案的代价高于检索。

决策：**使用 DeepSeek 官方内置的 web tools（`/v1/tools/search`、`/v1/tools/fetch`），不新增 MCP server。**

理由：

| 方案 | 结论 | 原因 |
|------|------|------|
| 新增 MCP server | ❌ | 需要独立进程、安装与版本管理；而 API 已内置同类能力 |
| 让模型直接 `fetch` URL | ❌ | 抓取与正文抽取（正文/标题/去噪）属于服务端能力，自己写会退化成正则剥 HTML |
| 内置 web tools | ✅ | 复用同一套 API Key 与 baseUrl；无新进程；失败模式与现有 provider 调用一致 |

边界：`search` 是“发现问题”，`fetch` 是“读某一页”。两者都是**只读外部查询**，不写入工作区。

## 2. 对外契约

### 2.1 工具定义

| 工具 | 何时上架 | inputSchema |
|------|---------|-------------|
| `search` | `deepSeekToolsClient.isConfigured() === true` | `providerSearchToolInputSchema` |
| `fetch` | 同上 | `providerFetchToolInputSchema` |

未配置 API Key 时，两个工具**既不注册、也不可执行**。这比“注册了但必然失败”更重要：后者会诱导模型反复调用一个永远失败的工具。

### 2.2 参数与校验

`search`（Zod `providerSearchToolArgsSchema`）：

| 字段 | 校验 | 说明 |
|------|------|------|
| `query` | `trim().min(1)` | 搜索词；描述里建议 1–128 字符 |
| `count` | `coerce.number().int().min(1).max(50)` | 默认 10 |
| `ori_question` | `trim().min(1)` 可选 | 触发搜索的原始问题，帮助理解意图 |
| `localization` | `trim().min(1)` 可选 | 本地化排序用的 IP |
| `need_content` | `boolean` 可选 | 是否返回网页正文，默认 false |

`fetch`：`url: z.string().trim().url()`。

说明：1–128 字符只写在 schema 描述里，属于**软约束**；硬约束只有非空与 `count` 的 1–50。

## 3. 实现结构

```
tool-service.execute('search' | 'fetch')
  ├─ parseProviderToolArgs()            # Zod 校验，非法参数在调用 API 前失败
  ├─ client.isConfigured()?             # 执行期二次守门
  │     └─ 否 → failed + “API key is not configured”
  ├─ runDeepSeekSearch() / runDeepSeekFetch()
  │     ├─ client.search() / client.fetch()   # 30s 超时 + AbortSignal
  │     └─ 结果格式化 + 60k 字符截断
  └─ 错误 → status: 'failed' + 可读 message（不抛穿工具层）
```

### 3.1 HTTP 客户端

- 端点：`<baseUrl>/v1/tools/{search|fetch}`；若 `baseUrl` 已以 `/v1` 结尾则不重复拼接。
- 每次调用时通过 `getApiKey()` / `getBaseUrl()` 惰性读取配置，支持运行期切换，不需要重建 client。
- `AbortSignal` 与内部 30s 超时合并（`DEFAULT_TIMEOUT_MS = 30_000`）。
- 响应统一过 Zod：线上接口会把缺失字段序列化为 `null`，所以可选字段用 `nullishText/nullishNumber` 归一化为 `undefined`，必填文本回退为空串。
- 非 2xx：优先取 `error.message` / `message`，抛出带状态码的 `DeepSeekToolsApiError`；成功但非 JSON 也视为错误。

### 3.2 输出格式

`search` 每个结果渲染为：

```
[1] Title
URL: https://...
Site | Date | Author        # 有多少给多少
Summary: ...                 # 无 summary 时退化为 Snippet
Content: ...                 # 仅 need_content=true 时存在
```

结果间用 `\n\n---\n\n` 分隔；整体上限 `MAX_SEARCH_OUTPUT_CHARS = 60_000`，超出追加 `[... output truncated: N more characters ...]`。

`fetch` 输出 `Title / URL / 正文`，上限同为 60k。

取舍：**不在工具层做摘要或去重**。检索结果的选择权留给模型；工具层只保证“每条结果都带 URL”，便于引用与二次 `fetch`。

### 3.3 空结果与失败

| 情况 | 返回 |
|------|------|
| 搜索无结果 | `status: 'succeeded'`，输出 `No web results found for: <query>` |
| 页面正文为空 | 输出 `(empty page content)` |
| 未配置 Key（注册缺失） | `status: 'failed'`，明确提示 API key 未配置 |
| HTTP 错误 / 超时 / 非 JSON | `status: 'failed'`，带 API 的错误消息 |

“无结果”是**成功**而不是失败：它是有效答案，模型不应重试。

## 4. 与 MCP 工具的关系

- 内置 `search` / `fetch` 与 MCP 工具在 `ToolService` 里共存，执行时按名字分派：`mcp__*` 走 `McpClientManager`，`search`/`fetch` 走 provider client。
- 两者是替代关系而非叠加关系：配置了内置能力时不需要再挂搜索类 MCP；挂载多个搜索源会造成重复调用与结果冲突。
- MCP 工具级失败（HTTP 200 但 `result.isError === true`）单独处理，不计入本设计的成功语义。

## 5. 测试锚点

- 客户端：`posts search requests to /v1/tools/search with bearer auth and only provided fields`、`normalizes null fields returned by the live search/fetch APIs`、`does not double the /v1 segment ...`、`surfaces the API error message and status`、`rejects when no api key is configured`、`rejects non-JSON success responses`
- 格式化：`formats search results into a numbered, url-bearing block`、`reports empty search results without failing`、`formats fetched page content with title and url`
- 注册与参数：`advertises search/fetch only when a configured client is injected`、`parses search/fetch args through the provider adapter schemas`

## 6. 已知限制

1. **只有 CLI 注入** `deepSeekToolsClient`（`src/cli/index.ts`）。Desktop 主进程尚未注入，因此桌面端不会上架 `search`/`fetch`。
2. 结果无缓存、无限流控制；重复查询会重复计费。
3. `count` 上限 50，`need_content` 打开后单条结果可能很长，最终仍受 60k 总上限截断。
4. 引用质量依赖模型：工具只保证 URL 存在，不强制“每个结论必须带引用”。
5. `authority` 等字段原样透传，未参与排序或过滤。
