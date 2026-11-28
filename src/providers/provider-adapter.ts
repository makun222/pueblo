import { z } from 'zod';
import type { BuiltinToolName } from '../shared/schema';
import { ProviderError } from './provider-errors';

/**
 * 运行期工具名为开放集合：内置工具、MCP 工具（mcp__*）与自定义工具
 * （如 spawn_subagent）。内置部分复用 src/shared/schema.ts 的单一常量，
 * `(string & {})` 保持联合对自定义名开放。
 */
export type ProviderToolName = BuiltinToolName | (string & {});
export type ToolExecutionPolicy = 'free' | 'approval-required';

interface ProviderJsonSchemaStringProperty {
  readonly type: 'string';
  readonly description?: string;
  readonly enum?: readonly string[];
}

interface ProviderJsonSchemaIntegerProperty {
  readonly type: 'integer';
  readonly description?: string;
}

interface ProviderJsonSchemaBooleanProperty {
  readonly type: 'boolean';
  readonly description?: string;
}

type ProviderJsonSchemaProperty =
  | ProviderJsonSchemaStringProperty
  | ProviderJsonSchemaIntegerProperty
  | ProviderJsonSchemaBooleanProperty;

interface ProviderToolInputSchema {
  readonly type: 'object';
  readonly properties: Record<string, ProviderJsonSchemaProperty>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export const providerGlobToolArgsSchema = z.object({
  pattern: z.string().trim().min(1),
});

export const providerGrepToolArgsSchema = z.object({
  pattern: z.string().trim().min(1),
  include: z.string().trim().min(1).optional(),
});

export const providerExecToolArgsSchema = z.object({
  command: z.string().trim().min(1),
});

export const providerShellExecToolArgsSchema = z.object({
  mode: z.enum(['cmd', 'powershell']),
  command: z.string().trim().min(1),
});

export const providerReadToolArgsSchema = z.object({
  path: z.string().trim().min(1),
  startLine: z.coerce.number().int().positive().optional(),
  endLine: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().optional(),
}).superRefine((value, context) => {
  if (value.startLine !== undefined && value.endLine !== undefined) {
    const startLine = value.startLine;
    const endLine = value.endLine;

    if (startLine === undefined || endLine === undefined) {
      return;
    }

    if (startLine > endLine) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'startLine must be less than or equal to endLine',
        path: ['startLine'],
      });
    }
  }
});

export const providerEditToolArgsSchema = z.object({
  path: z.string().trim().min(1),
  oldText: z.string(),
  newText: z.string(),
  startLine: z.coerce.number().int().positive().optional(),
  endLine: z.coerce.number().int().positive().optional(),
}).superRefine((value, context) => {
  const hasStartLine = value.startLine !== undefined;
  const hasEndLine = value.endLine !== undefined;

  if (value.oldText.length === 0 && (hasStartLine || hasEndLine)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'startLine and endLine are not supported when oldText is empty',
      path: ['oldText'],
    });
  }

  if (hasStartLine && hasEndLine) {
    const startLine = value.startLine;
    const endLine = value.endLine;

    if (startLine === undefined || endLine === undefined) {
      return;
    }

    if (startLine > endLine) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'startLine must be less than or equal to endLine',
        path: ['startLine'],
      });
    }
  }
});

export const providerWriteToolArgsSchema = z.object({
  path: z.string().trim().min(1),
  text: z.string(),
});

export const providerUndoEditToolArgsSchema = z.object({
  path: z.string().trim().min(1),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

export const providerUndoEditToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'File path to read and display for undo reference.',
    },
    startLine: {
      type: 'integer',
      description: 'Optional starting line number (1-based) of the old content.',
    },
    endLine: {
      type: 'integer',
      description: 'Optional ending line number (1-based) of the old content.',
    },
  },
  required: ['path'],
  additionalProperties: false,
};

export const providerMemoRecallToolArgsSchema = z.object({
  keyword: z.string().trim().optional(),
  turnCount: z.number().int().positive(),
  matchMode: z.enum(['exact', 'fuzzy', 'semantic']).optional(),
});

export const providerMemoRecallToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    keyword: {
      type: 'string',
      description: 'The keyword to search for in stored memory records.',
    },
    turnCount: {
      type: 'integer',
      description: 'Maximum number of recent turns to search (1 turn = 1 user+assistant exchange).',
    },
  },
  required: ['turnCount'],
  additionalProperties: false,
};

const providerLegacyWriteToolArgsSchema = z.object({
  path: z.string().trim().min(1),
  content: z.string(),
});

const providerLegacyWriteTextToolArgsSchema = z.object({
  path: z.string().trim().min(1),
  text: z.string(),
});

export const providerSearchToolArgsSchema = z.object({
  query: z.string().trim().min(1),
  count: z.coerce.number().int().min(1).max(50).optional(),
  ori_question: z.string().trim().min(1).optional(),
  localization: z.string().trim().min(1).optional(),
  need_content: z.boolean().optional(),
});

export const providerFetchToolArgsSchema = z.object({
  url: z.string().trim().url(),
});

export const providerSearchToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Search query for web search (1-128 characters).',
    },
    count: {
      type: 'integer',
      description: 'Number of results to return (1-50, default 10).',
    },
    ori_question: {
      type: 'string',
      description: 'The original user question that triggered this search (1-128 characters).',
    },
    localization: {
      type: 'string',
      description: 'Optional IP address used to prioritize localized search results.',
    },
    need_content: {
      type: 'boolean',
      description: 'Whether to include full page content in each result (default false).',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

export const providerFetchToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      description: 'URL of the web page to fetch and convert to text.',
    },
  },
  required: ['url'],
  additionalProperties: false,
};

export type ProviderGlobToolArgs = z.infer<typeof providerGlobToolArgsSchema>;
export type ProviderGrepToolArgs = z.infer<typeof providerGrepToolArgsSchema>;
export type ProviderExecToolArgs = z.infer<typeof providerExecToolArgsSchema>;
export type ProviderShellExecToolArgs = z.infer<typeof providerShellExecToolArgsSchema>;
export type ProviderReadToolArgs = z.infer<typeof providerReadToolArgsSchema>;
export type ProviderEditToolArgs = z.infer<typeof providerEditToolArgsSchema>;
export type ProviderWriteToolArgs = z.infer<typeof providerWriteToolArgsSchema>;
export type ProviderUndoEditToolArgs = z.infer<typeof providerUndoEditToolArgsSchema>;
export type ProviderMemoRecallToolArgs = z.infer<typeof providerMemoRecallToolArgsSchema>;
export type ProviderSearchToolArgs = z.infer<typeof providerSearchToolArgsSchema>;
export type ProviderFetchToolArgs = z.infer<typeof providerFetchToolArgsSchema>;

export type ProviderToolArgs = ProviderGlobToolArgs | ProviderGrepToolArgs | ProviderExecToolArgs | ProviderShellExecToolArgs | ProviderReadToolArgs | ProviderEditToolArgs | ProviderWriteToolArgs | ProviderUndoEditToolArgs | ProviderMemoRecallToolArgs | ProviderSearchToolArgs | ProviderFetchToolArgs;
export type ProviderToolArgsByName<TToolName extends ProviderToolName> =
  TToolName extends 'glob' ? ProviderGlobToolArgs :
    TToolName extends 'grep' ? ProviderGrepToolArgs :
      TToolName extends 'exec' ? ProviderExecToolArgs :
        TToolName extends 'shell_exec' ? ProviderShellExecToolArgs :
          TToolName extends 'read' ? ProviderReadToolArgs :
            TToolName extends 'edit' ? ProviderEditToolArgs :
              TToolName extends 'undo_edit' ? ProviderUndoEditToolArgs :
                TToolName extends 'memo_recall' ? ProviderMemoRecallToolArgs :
                   TToolName extends 'search' ? ProviderSearchToolArgs :
                     TToolName extends 'fetch' ? ProviderFetchToolArgs :
                  ProviderWriteToolArgs;
export type ProviderToolCall =
  | {
      readonly toolCallId: string;
      readonly toolName: 'glob';
      readonly args: ProviderGlobToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'grep';
      readonly args: ProviderGrepToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'exec';
      readonly args: ProviderExecToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'shell_exec';
      readonly args: ProviderShellExecToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'read';
      readonly args: ProviderReadToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'edit';
      readonly args: ProviderEditToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'write';
      readonly args: ProviderWriteToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'undo_edit';
      readonly args: ProviderUndoEditToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'memo_recall';
      readonly args: ProviderMemoRecallToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'search';
      readonly args: ProviderSearchToolArgs;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: 'fetch';
      readonly args: ProviderFetchToolArgs;
    };

export const providerGlobToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description: 'Glob pattern relative to the workspace root.',
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};

export const providerGrepToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description: 'Case-insensitive regex pattern to search for.',
    },
    include: {
      type: 'string',
      description: 'Optional glob filter for files to search.',
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};

export const providerExecToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description: 'Command to execute without a shell from the workspace root.',
    },
  },
  required: ['command'],
  additionalProperties: false,
};

export const providerShellExecToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    mode: {
      type: 'string',
      enum: ['cmd', 'powershell'],
      description: 'Shell mode to use for command execution.',
    },
    command: {
      type: 'string',
      description: 'Command string to execute via the selected shell from the workspace root.',
    },
  },
  required: ['mode', 'command'],
  additionalProperties: false,
};

export const providerReadToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative file path or absolute file path within the workspace to read as UTF-8 text.',
    },
    startLine: {
      type: 'integer',
      description: 'Optional 1-based starting line to read. When provided without endLine, reads from this line to the tool limit or end of file.',
    },
    endLine: {
      type: 'integer',
      description: 'Optional 1-based ending line to read. When provided without startLine, reads from line 1 through this line.',
    },
    limit: {
      type: 'integer',
      description: 'Optional maximum number of lines to return in a single call. When omitted, the tool default is used. Use this to request more or fewer lines than the default.',
    },
  },
  required: ['path'],
  additionalProperties: false,
};

export const providerEditToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative file path or absolute file path within the workspace to edit.',
    },
    oldText: {
      type: 'string',
      description: 'Exact existing text to replace; it must appear exactly once within the scope (read the file first if unsure). When startLine/endLine are provided, pass an empty string to operate on that line range instead of matching text. Passing an empty string with no startLine/endLine overwrites the entire file, creating it if absent — the same effect as write.',
    },
    newText: {
      type: 'string',
      description: 'Replacement text that will be written into the target file.',
    },
    startLine: {
      type: 'integer',
      description: 'Optional 1-based starting line for a constrained block edit. When provided without endLine, edits from this line to the end of the file.',
    },
    endLine: {
      type: 'integer',
      description: 'Optional 1-based ending line for a constrained block edit. When provided without startLine, edits from the top of the file through this line.',
    },
  },
  required: ['path', 'oldText', 'newText'],
  additionalProperties: false,
};

export const providerWriteToolInputSchema: ProviderToolInputSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative file path or absolute file path within the workspace to create or overwrite.',
    },
    text: {
      type: 'string',
      description: 'Text content to write to the target file.',
    },
  },
  required: ['path', 'text'],
  additionalProperties: false,
};

/**
 * 图片输入部件：以 dataURL（base64 内联）或可访问的 http(s) URL 表示一张图片。
 * 仅 vision 模型（supportsVision=true）的 user 消息允许携带。
 */
export interface ProviderImagePart {
  /** 图片 dataURL（如 `data:image/png;base64,...`）或 http(s) 图片 URL。 */
  readonly dataUrl: string;
  /** dataURL 的 MIME 类型（仅内联图片需要；需与文件 magic bytes 一致）。 */
  readonly mimeType?: string;
  /** 传给上游 vision 请求的 detail 策略：low=低分辨率 / original=原图。 */
  readonly detail?: 'low' | 'original';
  /**
   * Optional local provenance label (e.g. `materials/paper-01.png` or the uploaded
   * file name). Used for local tracing only and never sent to the provider.
   */
  readonly sourcePath?: string;
}

export interface ProviderMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolName?: ProviderToolName;
  readonly toolArgs?: ProviderToolArgs;
  readonly toolCalls?: readonly ProviderToolCall[];
  readonly reasoningContent?: string;
  /** 图片输入部件（仅 user 消息；需要模型 supportsVision=true）。 */
  readonly imageParts?: readonly ProviderImagePart[];
}

export interface ProviderToolDefinition {
  readonly name: ProviderToolName;
  readonly description: string;
  readonly inputSchema: ProviderToolInputSchema;
  readonly executionPolicy: ToolExecutionPolicy;
}

export interface ProviderStepContext {
  readonly modelId: string;
  readonly messages: ProviderMessage[];
  readonly availableTools: ProviderToolDefinition[];
  readonly onTextDelta?: (text: string) => void;
  readonly signal?: AbortSignal;
  /** 当前模型是否支持图片输入；缺省视为不支持（收到图片消息时拒绝）。 */
  readonly supportsVision?: boolean;
  /** Unique identifier for the agent job (loop job), used to distinguish
   *  concurrent agent runs. Falls back to process PID if not provided. */
  readonly userId?: string;
}

export interface ProviderPromptUsageDetails {
  readonly cachedTokens?: number;
}

export interface ProviderCompletionUsageDetails {
  readonly reasoningTokens?: number;
}

export interface ProviderUsage {
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  readonly promptCacheHitTokens?: number;
  readonly promptCacheMissTokens?: number;
  readonly promptTokensDetails?: ProviderPromptUsageDetails;
  readonly completionTokensDetails?: ProviderCompletionUsageDetails;
}

export interface ProviderRequestMetrics {
  readonly submittedTokens: number;
  readonly bodyBytes: number;
  readonly originalBodyBytes: number;
  readonly messageCount: number;
  readonly toolCount: number;
  readonly roleCounts: Record<ProviderMessage['role'], number>;
  readonly compacted: boolean;
  readonly compactedToolMessages: number;
  readonly compactionStage: string;
}

export type ProviderStepResult =
  | {
      readonly type: 'final';
      readonly outputSummary: string;
      /**
       * 仅诊断：DeepSeek 推理模型可能只返回 reasoning_content。
       * 保留原始推理文本，使上层可以区分「真的空回合」与「只有推理、无正文」。
       */
      readonly reasoningContent?: string;
      /** 仅诊断：SSE 末帧的 finish_reason（'stop' / 'length' / 'tool_calls' / ...）。 */
      readonly finishReason?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'glob';
      readonly args: ProviderGlobToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'grep';
      readonly args: ProviderGrepToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'exec';
      readonly args: ProviderExecToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'shell_exec';
      readonly args: ProviderShellExecToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'read';
      readonly args: ProviderReadToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'edit';
      readonly args: ProviderEditToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'write';
      readonly args: ProviderWriteToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'undo_edit';
      readonly args: ProviderUndoEditToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'memo_recall';
      readonly args: ProviderMemoRecallToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-calls';
      readonly toolCalls: readonly ProviderToolCall[];
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'search';
      readonly args: ProviderSearchToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    }
  | {
      readonly type: 'tool-call';
      readonly toolCallId: string;
      readonly toolName: 'fetch';
      readonly args: ProviderFetchToolArgs;
      readonly rationale?: string;
      readonly reasoningContent?: string;
      readonly usage?: ProviderUsage;
      readonly requestMetrics?: ProviderRequestMetrics;
    };

export interface ProviderRunRequest {
  readonly modelId: string;
  readonly goal: string;
  readonly inputContextSummary: string;
  readonly userId?: string;
}

export interface ProviderRunResult {
  readonly outputSummary: string;
  readonly usage?: ProviderUsage;
  readonly requestMetrics?: ProviderRequestMetrics;
  /**
   * F4：终结帧的 finish_reason（'stop' / 'length' / 'tool_calls' / ...）。
   *
   * 透传自 provider 的终帧；'length' 表示模型输出被 token 上限截断，
   * 调用方可据此区分“真的说完”与“被截断”。缺省 undefined 表示 provider 未提供。
   */
  readonly finishReason?: string;
}

export interface ProviderAdapter {
  runStep(context: ProviderStepContext): Promise<ProviderStepResult>;
  runTask(request: ProviderRunRequest): Promise<ProviderRunResult>;
}

export class InMemoryProviderAdapter implements ProviderAdapter {
  constructor(
    public readonly providerId: string,
    private readonly responseText: string,
  ) {}

  async runStep(context: ProviderStepContext): Promise<ProviderStepResult> {
    const latestUserMessage = [...context.messages].reverse().find((message) => message.role === 'user');

    return {
      type: 'final',
      outputSummary: `${this.responseText}: ${latestUserMessage?.content ?? 'No goal provided'}`,
    };
  }

  async runTask(request: ProviderRunRequest): Promise<ProviderRunResult> {
    const result = await this.runStep(createLegacyStepContext(request));

    if (result.type !== 'final') {
      throw new Error('InMemoryProviderAdapter does not support tool calls in compatibility mode');
    }

    return { outputSummary: result.outputSummary };
  }
}

export function createLegacyStepContext(request: ProviderRunRequest): ProviderStepContext {
  return {
    modelId: request.modelId,
    messages: [
      {
        role: 'system',
        content: request.inputContextSummary,
      },
      {
        role: 'user',
        content: request.goal,
      },
    ],
    availableTools: [],
    userId: request.userId,
  };
}

export function parseProviderToolArgs<TToolName extends ProviderToolName>(
  toolName: TToolName,
  rawArgs: unknown,
): ProviderToolArgsByName<TToolName> {
  switch (toolName) {
    case 'glob':
      return providerGlobToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'grep':
      return providerGrepToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'exec':
      return providerExecToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'shell_exec':
      return providerShellExecToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'read':
      return providerReadToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'edit':
      return providerEditToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'write': {
      const directResult = providerWriteToolArgsSchema.safeParse(rawArgs);
      if (directResult.success) {
        return directResult.data as ProviderToolArgsByName<TToolName>;
      }

      const legacyContentResult = providerLegacyWriteToolArgsSchema.safeParse(rawArgs);
      if (legacyContentResult.success) {
        return {
          path: legacyContentResult.data.path,
          text: legacyContentResult.data.content,
        } as ProviderToolArgsByName<TToolName>;
      }

      const legacyTextResult = providerLegacyWriteTextToolArgsSchema.safeParse(rawArgs);
      if (legacyTextResult.success) {
        return {
          path: legacyTextResult.data.path,
          text: legacyTextResult.data.text,
        } as ProviderToolArgsByName<TToolName>;
      }

      throw directResult.error;
    }
    case 'undo_edit':
      return providerUndoEditToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'search':
      return providerSearchToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'fetch':
      return providerFetchToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    case 'memo_recall':
      return providerMemoRecallToolArgsSchema.parse(rawArgs) as ProviderToolArgsByName<TToolName>;
    default:
      if (String(toolName).startsWith('mcp__')) {
        return rawArgs as ProviderToolArgsByName<TToolName>;
      }
      throw new ProviderError(`Unsupported tool: ${String(toolName)}`);
  }
}

export function parseProviderEditCompatibleToolArgs(rawArgs: unknown): ProviderEditToolArgs {
  const directResult = providerEditToolArgsSchema.safeParse(rawArgs);
  if (directResult.success) {
    return directResult.data;
  }

  const legacyContentResult = providerLegacyWriteToolArgsSchema.safeParse(rawArgs);
  if (legacyContentResult.success) {
    return {
      path: legacyContentResult.data.path,
      oldText: '',
      newText: legacyContentResult.data.content,
    };
  }

  const legacyTextResult = providerLegacyWriteTextToolArgsSchema.safeParse(rawArgs);
  if (legacyTextResult.success) {
    return {
      path: legacyTextResult.data.path,
      oldText: '',
      newText: legacyTextResult.data.text,
    };
  }

  throw directResult.error;
}

/**
 * 由本次 step 广告给模型的工具定义构建“可解析工具名”集合。
 *
 * 这是解析合法性的**单一事实来源**：只要工具被 `ToolService.describeTools()` 广告，
 * 就不需要再改任何适配器白名单即可被解析并执行（注册即可用）。
 */
export function createAvailableToolNameSet(
  tools: readonly { readonly name: string }[],
): ReadonlySet<string> {
  return new Set(tools.map((tool) => tool.name.toLowerCase()));
}

/**
 * 解析 provider 返回的原始工具名，判定其是否合法。
 *
 * 规则（取代旧版硬编码白名单）：
 * - `mcp__<server>__<tool>` 沿用前缀约定直接放行；
 * - 其余名称以调用方传入的 `availableToolNames`（来自 `context.availableTools`）为准。
 *
 * 未广告的名称返回 `undefined`，调用方据此抛出 `ProviderUnknownToolError`，
 * 从而既“注册即可用”，又保留对模型幻觉工具名的防御。
 */
export function resolveProviderToolName(
  value: string | undefined,
  availableToolNames?: ReadonlySet<string>,
): ProviderToolName | undefined {
  const normalizedValue = value?.trim().toLowerCase();
  if (!normalizedValue) {
    return undefined;
  }

  // MCP tools use naming convention: mcp__<serverName>__<toolName>
  if (normalizedValue.startsWith('mcp__')) {
    return normalizedValue as ProviderToolName;
  }

  if (availableToolNames?.has(normalizedValue)) {
    return normalizedValue as ProviderToolName;
  }

  return undefined;
}

export function getToolExecutionPolicy(toolName: string): ToolExecutionPolicy {
  switch (toolName) {
    case 'exec':
    case 'shell_exec':
    case 'edit':
    case 'write':
    case 'undo_edit':
      return 'approval-required';
    case 'glob':
    case 'grep':
    case 'read':
    case 'memo_recall':
    case 'search':
    case 'fetch':
      return 'free';
    default:
      // MCP tools auto-approve since the MCP server's own security model governs execution.
      if (toolName.startsWith('mcp__')) {
        return 'free';
      }
      // Unknown tools (e.g. provider-specific extensions) default to
      // requiring approval so they don't bypass the approval flow.
      return 'approval-required';
  }
}
