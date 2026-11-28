import { ToolInvocationRepository } from './tool-invocation-repository';
import { buildEditApprovalPreview, createEditTool, type EditReviewHandler } from './edit-tool';
import { createExecTool } from './exec-tool';
import { createGlobTool, type ToolExecutionResult } from './glob-tool';
import { createGrepTool } from './grep-tool';
import { createReadTool } from './read-tool';
import { createShellExecTool } from './shell-exec-tool';
import { createWriteTool } from './write-tool';
import { createUndoEditTool } from './undo-edit-tool';
import { MemoRecallTool, type MemoRecallRequest } from './memo-recall-tool';
import type { McpClientManager } from '../mcp/mcp-client';
import {
  getToolExecutionPolicy,
  providerEditToolInputSchema,
  providerExecToolInputSchema,
  providerFetchToolInputSchema,
  providerGlobToolInputSchema,
  providerSearchToolInputSchema,
  providerGrepToolInputSchema,
  providerReadToolInputSchema,
  providerShellExecToolInputSchema,
  providerWriteToolInputSchema,
  parseProviderToolArgs,
  type ProviderEditToolArgs,
  type ProviderExecToolArgs,
  type ProviderFetchToolArgs,
  type ProviderGlobToolArgs,
  type ProviderGrepToolArgs,
  type ProviderReadToolArgs,
  type ProviderSearchToolArgs,
  type ProviderShellExecToolArgs,
  type ProviderToolCall,
  type ProviderToolDefinition,
  type ProviderToolName,
  type ProviderWriteToolArgs,
  type ProviderUndoEditToolArgs,
  type ProviderMemoRecallToolArgs,
  providerUndoEditToolInputSchema,
  providerMemoRecallToolInputSchema,
  ToolExecutionPolicy } from '../providers/provider-adapter';
import type { DeepSeekToolsClient } from '../providers/deepseek-tools-client';
import { runDeepSeekFetch, runDeepSeekSearch } from './deepseek-web-tools';
import { throwIfTaskCancelled } from '../shared/task-cancellation';

/**
 * A plugin-style tool provider that contributes extra tools
 * (e.g. sub-agent lifecycle tools) to the ToolService.
 */
export interface CustomToolProvider {
  getDefinitions(): Array<{
    name: string;
    description: string;
    inputSchema: object;
    executionPolicy?: ToolExecutionPolicy;
  }>;
  execute(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    status: 'succeeded' | 'failed';
    output: string[];
    summary: string;
  }>;
}

export interface ToolServiceDependencies {
  readonly repository: ToolInvocationRepository;
  readonly cwd: string | (() => string);
  readonly resolveEditReviewHandler?: () => EditReviewHandler | null;
  readonly editShadowRoot?: string | (() => string);
  readonly memoRecallTool?: MemoRecallTool;
  readonly mcpClientManager?: McpClientManager;
  readonly customToolProviders?: readonly CustomToolProvider[];
  /**
   * DeepSeek 网页搜索/抓取客户端。未配置 API Key 时为 undefined，
   * 此时 search / fetch 两个工具既不注册也不可执行。
   */
  readonly deepSeekToolsClient?: DeepSeekToolsClient;
}

export interface ExecuteToolInput {
  readonly taskId: string;
  readonly inputSummary?: string;
  readonly executionCwd?: string;
  readonly signal?: AbortSignal;
  readonly onOutput?: (data: string) => void;
}

export interface ToolApprovalDescription {
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
}

export type ExecuteToolRequest =
  | (ExecuteToolInput & {
      readonly toolName: 'glob';
      readonly args: ProviderGlobToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'grep';
      readonly args: ProviderGrepToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'exec';
      readonly args: ProviderExecToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'shell_exec';
      readonly args: ProviderShellExecToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'read';
      readonly args: ProviderReadToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'edit';
      readonly args: ProviderEditToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'write';
      readonly args: ProviderWriteToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'undo_edit';
      readonly args: ProviderUndoEditToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'memo_recall';
      readonly args: ProviderMemoRecallToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'search';
      readonly args: ProviderSearchToolArgs;
    })
  | (ExecuteToolInput & {
      readonly toolName: 'fetch';
      readonly args: ProviderFetchToolArgs;
    });

export class ToolService {
  private readonly editTool: ReturnType<typeof createEditTool>;
  private readonly globTool = createGlobTool();
  private readonly grepTool = createGrepTool();
  private readonly execTool = createExecTool();
  private readonly shellExecTool = createShellExecTool();
  private readonly readTool = createReadTool();
  private readonly writeTool = createWriteTool();
  private readonly undoEditTool = createUndoEditTool();
  private readonly memoRecallTool?: MemoRecallTool;
  private readonly mcpClientManager?: McpClientManager;
  private readonly deepSeekToolsClient?: DeepSeekToolsClient;
  private customToolProviders: CustomToolProvider[] = [];

  constructor(private readonly dependencies: ToolServiceDependencies) {
    this.memoRecallTool = dependencies.memoRecallTool;
    this.mcpClientManager = dependencies.mcpClientManager;
    this.deepSeekToolsClient = dependencies.deepSeekToolsClient;
    if (dependencies.customToolProviders) {
      this.customToolProviders = [...dependencies.customToolProviders];
    }
    this.editTool = createEditTool({
      getReviewHandler: () => this.dependencies.resolveEditReviewHandler?.() ?? null,
      shadowRoot: this.dependencies.editShadowRoot,
    });
  }

  registerCustomToolProvider(provider: CustomToolProvider): void {
    this.customToolProviders.push(provider);
  }

  /**
   * Resolves the execution policy for any tool name using a single source of
   * truth: custom providers declare their own policy (defaulting to 'free',
   * consistent with describeTools()), and everything else falls back to the
   * built-in policy resolver.
   */
  getToolPolicy(toolName: string): ToolExecutionPolicy {
    for (const provider of this.customToolProviders) {
      const definition = provider.getDefinitions().find((entry) => entry.name === toolName);
      if (definition) {
        return definition.executionPolicy ?? 'free';
      }
    }

    return getToolExecutionPolicy(toolName);
  }

  getDefaultExecutionCwd(): string {
    return this.resolveDefaultExecutionCwd();
  }

  async runAll(taskId: string): Promise<{ invocations: ReturnType<ToolInvocationRepository['listByTask']>; outputs: ToolExecutionResult[] }> {
    return this.runForTask(taskId, 'inspect workflow with tools');
  }

  describeTools(): ProviderToolDefinition[] {
    const taskRootExplanation = 'The task root is the task target directory when one is set; otherwise it is the workspace root.';
    // Single source of truth for the edit/write decision rule. It is injected into
    // both descriptions so the two tools can never drift out of sync again.
    const fileMutationDecisionRule =
      'Decision rule: to create a new file, fully rewrite a file, or emit a generated artifact, call write once (no prior read, no oldText matching). ' +
      'For a targeted change to an existing file, read it first and call edit with the exact current block.';

    const tools: ProviderToolDefinition[] = [
      {
        name: 'glob',
        description: `Match repository paths by glob pattern relative to the current task root. ${taskRootExplanation}`,
        inputSchema: providerGlobToolInputSchema,
        executionPolicy: getToolExecutionPolicy('glob'),
      },
      {
        name: 'grep',
        description: `Search repository files by regex pattern and optional include glob under the current task root. ${taskRootExplanation}`,
        inputSchema: providerGrepToolInputSchema,
        executionPolicy: getToolExecutionPolicy('grep'),
      },
      {
        name: 'exec',
        description: `Run a local executable command without a shell using the current task root as cwd. ${taskRootExplanation} Requires user approval before execution.`,
        inputSchema: providerExecToolInputSchema,
        executionPolicy: getToolExecutionPolicy('exec'),
      },
      {
        name: 'shell_exec',
        description: `Run a shell command string using cmd or powershell with the current task root as cwd. Use this when shell features like pipes, redirection, built-in commands, or shell-specific syntax are required. ${taskRootExplanation} Requires user approval before execution.`,
        inputSchema: providerShellExecToolInputSchema,
        executionPolicy: getToolExecutionPolicy('shell_exec'),
      },
      {
        name: 'read',
        description: `Read a text file by relative path or absolute path within the current task root and return numbered lines with bounded output. Optionally provide startLine and endLine to read a specific range. ${taskRootExplanation}`,
        inputSchema: providerReadToolInputSchema,
        executionPolicy: getToolExecutionPolicy('read'),
      },
      {
        name: 'edit',
        description: `Edit a text file within the current task root by replacing one exact block of text. Read the file first and pass an oldText that appears exactly once; if it matches several times, add surrounding unique lines or narrow the search with startLine/endLine. Empty oldText is only accepted without a line range, where it overwrites the whole file (creating it if absent) — but write is the expected path for whole-file intent. ${fileMutationDecisionRule} ${taskRootExplanation} Requires user approval before execution.`,
        inputSchema: providerEditToolInputSchema,
        executionPolicy: getToolExecutionPolicy('edit'),
      },
      {
        name: 'write',
        description: `Writes content to a file within the current task root, creating or overwriting it. This replaces the file's entire contents in one call and needs no oldText matching; read an existing file first only when you need to preserve content you have not seen. ${fileMutationDecisionRule} ${taskRootExplanation} Requires user approval before execution.`,
        inputSchema: providerWriteToolInputSchema,
        executionPolicy: getToolExecutionPolicy('write'),
      },
      {
        name: 'undo_edit',
        description: `Reverts a previous edit or write operation on a file. ${taskRootExplanation} Requires user approval before execution.`,
        inputSchema: providerUndoEditToolInputSchema,
        executionPolicy: getToolExecutionPolicy('undo_edit'),
      },
      {
        name: 'memo_recall' as const,
        description:
          'Recalls past memory records and session histories. ' +
          'Use this when you encounter ambiguous user input that you cannot resolve ' +
          'based on the current context alone. When keyword is provided, performs ' +
          'targeted search of past memories. When keyword is empty, returns session ' +
          'summaries from previous conversations for broader context.',
        inputSchema: providerMemoRecallToolInputSchema,
        executionPolicy: getToolExecutionPolicy('memo_recall'),
      },
    ];

    // DeepSeek 网页搜索/抓取：仅在配置了 API Key（注入 client）时注册，
    // 避免把永远失败的工具暴露给模型。
    if (this.deepSeekToolsClient?.isConfigured()) {
      tools.push(
        {
          name: 'search',
          description:
            'Search the live web via DeepSeek and return ranked results with title, URL, snippet, summary and optional full page content. ' +
            'Use localized, up-to-date information instead of guessing. Read-only external lookup.',
          inputSchema: providerSearchToolInputSchema,
          executionPolicy: getToolExecutionPolicy('search'),
        },
        {
          name: 'fetch',
          description:
            'Fetch a web page URL via DeepSeek and convert it to plain text. ' +
            'Use it when a search snippet is insufficient and the full page is needed. Read-only external lookup.',
          inputSchema: providerFetchToolInputSchema,
          executionPolicy: getToolExecutionPolicy('fetch'),
        },
      );
    }

    // Merge MCP tools if mcpClientManager is available
    const mcpTools = this.mcpClientManager?.getAllTools() ?? [];
    if (mcpTools.length > 0) {
      for (const mcpTool of mcpTools) {
        tools.push({
          name: mcpTool.qualifiedName,
          description: mcpTool.definition.description ?? `${mcpTool.qualifiedName} (MCP tool)`,
          inputSchema: (mcpTool.definition.inputSchema ?? { type: 'object' as const, properties: {}, required: [], additionalProperties: false }) as any,
          executionPolicy: 'approval-required' as const,
        });
      }
    }

    // Merge custom tool provider definitions (e.g. sub-agent tools)
    if (this.customToolProviders) {
      for (const provider of this.customToolProviders) {
        for (const def of provider.getDefinitions()) {
          tools.push({
            name: def.name,
            description: def.description,
            inputSchema: def.inputSchema as any,
            executionPolicy: def.executionPolicy ?? 'free',
          });
        }
      }
    }

    return tools;
  }

  async execute(input: ExecuteToolRequest): Promise<{ invocation: ReturnType<ToolInvocationRepository['create']>; output: ToolExecutionResult }> {
    throwIfTaskCancelled(input.signal, 'Task cancelled before running the requested tool.');
    const output = await this.executeTool(input);
    const invocation = this.recordInvocation({
      toolName: output.toolName,
      taskId: input.taskId,
      inputSummary: input.inputSummary ?? JSON.stringify(input.args),
      resultStatus: output.status,
      resultSummary: output.summary,
    });

    return { invocation, output };
  }

  recordInvocation(input: {
    readonly toolName: ProviderToolName;
    readonly taskId: string;
    readonly inputSummary: string;
    readonly resultStatus: ToolExecutionResult['status'];
    readonly resultSummary: string;
  }): ReturnType<ToolInvocationRepository['create']> {
    const invocation = this.dependencies.repository.create({
      toolName: input.toolName as any,
      taskId: input.taskId,
      inputSummary: input.inputSummary,
      resultStatus: input.resultStatus,
      resultSummary: input.resultSummary,
    });

    return invocation;
  }

  describeApproval(input: ProviderToolCall): ToolApprovalDescription {
    switch (input.toolName) {
      case 'exec':
        return {
          title: 'Allow command execution in the workspace?',
          summary: `Command: ${input.args.command}`,
          detail: [
            `Command: ${input.args.command}`,
            `Workspace: ${this.resolveDefaultExecutionCwd()}`,
          ].join('\n'),
        };
      case 'shell_exec':
        return {
          title: `Allow ${input.args.mode} shell execution in the workspace?`,
          summary: `${input.args.mode}: ${input.args.command}`,
          detail: [
            `Mode: ${input.args.mode}`,
            `Command: ${input.args.command}`,
            `Workspace: ${this.resolveDefaultExecutionCwd()}`,
          ].join('\n'),
        };
      case 'edit':
        return buildEditApprovalPreview({
          cwd: this.resolveDefaultExecutionCwd(),
          path: input.args.path,
          oldText: input.args.oldText,
          newText: input.args.newText,
          startLine: input.args.startLine,
          endLine: input.args.endLine,
        });
      case 'write':
        return {
          title: 'Allow file write in the workspace?',
          summary: `write: ${input.args.path}`,
          detail: JSON.stringify(input.args, null, 2),
        };
      case 'glob':
      case 'memo_recall':
      case 'grep':
      case 'read':
      case 'undo_edit':
      default:
        // Covers custom/MCP/unknown tools so describeApproval never returns
        // undefined (which previously crashed approval-request construction).
        return {
          title: `Allow ${input.toolName} to run?`,
          summary: `${input.toolName}: ${JSON.stringify(input.args)}`,
          detail: JSON.stringify(input.args, null, 2),
        };
    }
  }

  async runForTask(taskId: string, goal: string): Promise<{ invocations: ReturnType<ToolInvocationRepository['listByTask']>; outputs: ToolExecutionResult[] }> {
    const outputs = await this.executeSelectedTools(goal, taskId);

    return {
      invocations: this.dependencies.repository.listByTask(taskId),
      outputs,
    };
  }

  private async executeSelectedTools(goal: string, taskId: string): Promise<ToolExecutionResult[]> {
    const normalizedGoal = goal.toLowerCase();
    const shouldSearchFiles = /inspect|search|find|locate|workflow|repo|repository|bug|file|path|tool/.test(normalizedGoal);
    const shouldExecuteCommand = /exec|execute|run|command|version|build|test|tool/.test(normalizedGoal);
    const outputs: ToolExecutionResult[] = [];

    if (shouldSearchFiles) {
      outputs.push((await this.execute({
        taskId,
        toolName: 'glob',
        args: { pattern: 'src/**/*.ts' },
        inputSummary: goal,
      })).output);
      outputs.push((await this.execute({
        taskId,
        toolName: 'grep',
        args: { pattern: 'create|session|prompt|memory|tool', include: '*.ts' },
        inputSummary: goal,
      })).output);
    }

    if (shouldExecuteCommand) {
      outputs.push((await this.execute({
        taskId,
        toolName: 'exec',
        args: { command: 'node -v' },
        inputSummary: goal,
      })).output);
    }

    return outputs;
  }

  private async executeTool(input: ExecuteToolRequest): Promise<ToolExecutionResult> {
    // mcp__ 工具委托给 MCP Client Manager
    if (input.toolName.startsWith('mcp__')) {
      try {
        if (!this.mcpClientManager) {
          throw new Error('MCP client manager not initialized. Cannot execute MCP tool.');
        }
        const rawResult = await this.mcpClientManager.executeTool(input.toolName, input.args as Record<string, unknown>);
        const failed = isMcpToolError(rawResult);
        return {
          toolName: input.toolName,
          status: failed ? 'failed' : 'succeeded',
          output: [formatMcpToolResult(rawResult)],
          summary: `MCP tool ${failed ? 'failed' : 'executed'}: ${input.toolName}`,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          toolName: input.toolName,
          status: 'failed',
          output: [msg],
          summary: `MCP tool failed: ${input.toolName}`,
        };
      }
    }

    const executionCwd = input.executionCwd ?? this.resolveDefaultExecutionCwd();

    switch (input.toolName) {
      case 'search':
        return this.runSearch(parseProviderToolArgs('search', input.args), input.signal);
      case 'fetch':
        return this.runFetch(parseProviderToolArgs('fetch', input.args), input.signal);
      case 'glob':
        return this.runGlob(parseProviderToolArgs('glob', input.args), executionCwd);
      case 'grep':
        return this.runGrep(parseProviderToolArgs('grep', input.args), executionCwd);
      case 'exec':
        return this.runExec(parseProviderToolArgs('exec', input.args), executionCwd, input.signal, input.onOutput);
      case 'shell_exec':
        return this.runShellExec(parseProviderToolArgs('shell_exec', input.args), executionCwd, input.signal, input.onOutput);
      case 'read':
        return this.runRead(parseProviderToolArgs('read', input.args), executionCwd);
      case 'edit':
        return this.runEdit(parseProviderToolArgs('edit', input.args), executionCwd);
      case 'write':
        return this.runWrite(parseProviderToolArgs('write', input.args), executionCwd);
      case 'undo_edit':
        return this.runUndoEdit(parseProviderToolArgs('undo_edit', input.args), executionCwd);
      case 'memo_recall':
        return this.runMemoRecall(parseProviderToolArgs('memo_recall', input.args));
      default:
        break;
    }

    // 委托给自定义工具提供者（如 sub-agent tools）
    // 使用类型断言绕过 discriminated union 的 exhaustive narrowing。
    // 自定义工具名称不在 ExecuteToolRequest 的已知变体列表中，
    // switch 的 exhaustive return 会将 input 收窄为 never。
    const safeInput = input as unknown as { toolName: string; args: Record<string, unknown> };
    if (this.customToolProviders) {
      for (const provider of this.customToolProviders) {
        const defs = provider.getDefinitions();
        if (defs.some(def => def.name === safeInput.toolName)) {
          try {
            const result = await provider.execute(safeInput.toolName, safeInput.args);
            return {
              toolName: safeInput.toolName as ToolExecutionResult['toolName'],
              status: result.status,
              output: result.output,
              summary: result.summary,
            };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              toolName: safeInput.toolName as ToolExecutionResult['toolName'],
              status: 'failed',
              output: [msg],
              summary: `Custom tool failed: ${safeInput.toolName}`,
            };
          }
        }
      }
    }

    // 未知工具
    return {
      toolName: safeInput.toolName as ToolExecutionResult['toolName'],
      status: 'failed',
      output: [],
      summary: `Unknown tool: ${safeInput.toolName}`,
    };
  }

  private async runSearch(args: ProviderSearchToolArgs, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const client = this.deepSeekToolsClient;
    if (!client?.isConfigured()) {
      return {
        toolName: 'search',
        status: 'failed',
        output: [],
        summary: 'search unavailable: DeepSeek API key is not configured (deepSeekToolsClient missing)',
      };
    }
    try {
      const result = await runDeepSeekSearch(client, args, signal);
      return { toolName: 'search', status: result.status, output: result.output, summary: result.summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { toolName: 'search', status: 'failed', output: [message], summary: `Web search failed: ${message}` };
    }
  }

  private async runFetch(args: ProviderFetchToolArgs, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const client = this.deepSeekToolsClient;
    if (!client?.isConfigured()) {
      return {
        toolName: 'fetch',
        status: 'failed',
        output: [],
        summary: 'fetch unavailable: DeepSeek API key is not configured (deepSeekToolsClient missing)',
      };
    }
    try {
      const result = await runDeepSeekFetch(client, args, signal);
      return { toolName: 'fetch', status: result.status, output: result.output, summary: result.summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { toolName: 'fetch', status: 'failed', output: [message], summary: `Web fetch failed: ${message}` };
    }
  }

  private resolveDefaultExecutionCwd(): string {
    return typeof this.dependencies.cwd === 'function'
      ? this.dependencies.cwd()
      : this.dependencies.cwd;
  }

  private runGlob(args: ProviderGlobToolArgs, executionCwd: string): Promise<ToolExecutionResult> {
    return this.globTool({ pattern: args.pattern, cwd: executionCwd });
  }

  private runGrep(args: ProviderGrepToolArgs, executionCwd: string): Promise<ToolExecutionResult> {
    return this.grepTool({ pattern: args.pattern, include: args.include, cwd: executionCwd });
  }

  private runExec(args: ProviderExecToolArgs, executionCwd: string, signal?: AbortSignal, onOutput?: (data: string) => void): Promise<ToolExecutionResult> {
    return this.execTool({ command: args.command, cwd: executionCwd, signal, onOutput });
  }

  private runShellExec(args: ProviderShellExecToolArgs, executionCwd: string, signal?: AbortSignal, onOutput?: (data: string) => void): Promise<ToolExecutionResult> {
    return this.shellExecTool({ mode: args.mode, command: args.command, cwd: executionCwd, signal, onOutput });
  }

  private runRead(args: ProviderReadToolArgs, executionCwd: string): Promise<ToolExecutionResult> {
    return this.readTool({
      path: args.path,
      startLine: args.startLine,
      endLine: args.endLine,
      cwd: executionCwd,
    });
  }

  private runEdit(args: ProviderEditToolArgs, executionCwd: string): Promise<ToolExecutionResult> {
    return this.editTool({
      path: args.path,
      oldText: args.oldText,
      newText: args.newText,
      startLine: args.startLine,
      endLine: args.endLine,
      cwd: executionCwd,
    });
  }

  private runWrite(args: ProviderWriteToolArgs, executionCwd: string): Promise<ToolExecutionResult> {
    return this.writeTool({
      path: args.path,
      text: args.text,
      cwd: executionCwd,
    });
  }

  private runUndoEdit(args: ProviderUndoEditToolArgs, executionCwd: string): Promise<ToolExecutionResult> {
    return this.undoEditTool({
      path: args.path,
      cwd: executionCwd,
    });
  }

  private async runMemoRecall(
    args: ProviderMemoRecallToolArgs,
  ): Promise<ToolExecutionResult> {
    if (!this.memoRecallTool) {
      return {
        toolName: 'memo_recall',
        status: 'failed',
        output: ['MemoRecallTool is not initialized'],
        summary: 'memo-recall unavailable: MemoRecallTool not provided in ToolServiceDependencies',
      };
    }
    const response = await this.memoRecallTool.execute({
      keyword: args.keyword,
      turn_count: args.turnCount,
      mode: (args.matchMode ?? 'fuzzy') as MemoRecallRequest['mode'],
    });
    return {
      toolName: 'memo_recall',
      status: 'succeeded',
      output: [JSON.stringify(response)],
      summary: args.keyword
        ? `memo_recall found ${response.hits.length} hit(s) for '${args.keyword}'`
        : `memo_recall returned ${response.hits.length} session summary(ies)`,
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** MCP tool-level failure: HTTP/JSON-RPC OK but `result.isError === true`. */
function isMcpToolError(result: unknown): boolean {
  return isRecord(result) && result.isError === true;
}

/** Flatten `{ content: [{ type: 'text', text }] }` so the model sees the message, not JSON. */
function formatMcpToolResult(result: unknown): string {
  if (typeof result === 'string') return result;
  if (isRecord(result) && Array.isArray(result.content)) {
    const texts = result.content
      .map((part) =>
        isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : null,
      )
      .filter((text): text is string => text !== null);
    if (texts.length > 0) return texts.join('\n');
  }
  return JSON.stringify(result);
}
