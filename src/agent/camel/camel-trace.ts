// ============================================================================
// camel-trace.ts — Camel / Amber 执行链路诊断日志
//
// 目的：在不改变任何执行语义的前提下，把 camel → executeTurn → provider 的关键
// 路径写成可 grep 的日志，用于定位“空回合 / 未调用 LLM / prompt 为空”类问题。
//
// 输出：
//   .logs/amber/amber-YYYY-MM-DD.log      文本行，统一前缀 [camel-trace]
//   .logs/llm/llm-YYYY-MM-DD.jsonl        结构化 NDJSON（含 prompt 摘要 / 预览）
//
// 环境变量：
//   PUEBLO_TRACE_FULL_PROMPT=1   记录完整消息内容（默认只记录摘要 + 预览）
//   PUEBLO_TRACE_CAMEL=1         等价开关（便于整体打开/关闭 camel 追踪）
//
// 约束：本模块是“只读观测”层，绝不修改调用参数、返回值或异常语义。
// ============================================================================

import { amberLogger, llmLogger } from '../../utils/logger.js';
import type {
  ProviderMessage,
  ProviderStepResult,
  ProviderToolDefinition,
} from '../../providers/provider-adapter';

const TRACE_PREFIX = '[camel-trace]';
const DEFAULT_PREVIEW_CHARS = 1200;

export type CamelTraceLevel = 'info' | 'warn' | 'error';

/** 是否记录完整 prompt 内容（默认仅摘要 + 预览）。 */
export function traceFullPromptEnabled(): boolean {
  const raw = process.env.PUEBLO_TRACE_FULL_PROMPT ?? process.env.PUEBLO_TRACE_CAMEL;
  return raw === '1' || raw === 'true';
}

// ---------------------------------------------------------------------------
// 值格式化
// ---------------------------------------------------------------------------

/** 单行化 + 截断，避免日志行里出现换行、避免把大 prompt 全量写进文本日志。 */
export function compactPreview(value: string | undefined | null, max = DEFAULT_PREVIEW_CHARS): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…(+${text.length - max} chars)`;
}

function formatField(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return `"${compactPreview(value, 300)}"`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatField(item)).filter(Boolean).join(',')}]`;
  }
  if (typeof value === 'object') {
    try {
      return `{${Object.entries(value as Record<string, unknown>)
        .map(([key, val]) => `${key}:${formatField(val)}`)
        .join(',')}}`;
    } catch {
      return '<object>';
    }
  }
  return String(value);
}

// ---------------------------------------------------------------------------
// 写入器
// ---------------------------------------------------------------------------

/** 写一行 `[camel-trace] event=... k=v ...` 到 amber 文本日志。 */
export function camelTrace(
  event: string,
  fields: Record<string, unknown> = {},
  level: CamelTraceLevel = 'info',
): void {
  const parts: string[] = [`event=${event}`];
  for (const [key, value] of Object.entries(fields)) {
    const formatted = formatField(value);
    if (!formatted) continue;
    parts.push(`${key}=${formatted}`);
  }
  const line = `${TRACE_PREFIX} ${parts.join(' ')}`;
  if (level === 'error') amberLogger.error(line);
  else if (level === 'warn') amberLogger.warn(line);
  else amberLogger.info(line);
}

/** 写一条结构化 NDJSON 记录到 llm 日志（便于机器分析 / 保留完整 prompt）。 */
export function camelTraceRecord(event: string, payload: Record<string, unknown>): void {
  const record: Record<string, unknown> = { source: 'camel-trace', event, ...payload };
  // 去掉 undefined，保持 jsonl 紧凑
  for (const key of Object.keys(record)) {
    if (record[key] === undefined) delete record[key];
  }
  llmLogger.llmInteraction(record);
}

// ---------------------------------------------------------------------------
// 消息摘要
// ---------------------------------------------------------------------------

export interface MessageDigest {
  readonly index: number;
  readonly role: string;
  readonly chars: number;
  readonly preview: string;
  readonly imageParts?: number;
  readonly toolCalls?: number;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly reasoningChars?: number;
}

export interface MessagesDigest {
  readonly count: number;
  readonly totalChars: number;
  readonly byRole: Record<string, number>;
  readonly digests: MessageDigest[];
}

/** 摘要一组 ProviderMessage：角色分布 + 每条长度 + 预览（含完整内容需显式开关）。 */
export function digestMessages(messages: readonly ProviderMessage[]): MessagesDigest {
  const byRole: Record<string, number> = {};
  const digests: MessageDigest[] = messages.map((message, index) => {
    byRole[message.role] = (byRole[message.role] ?? 0) + 1;
    return {
      index,
      role: message.role,
      chars: message.content?.length ?? 0,
      preview: compactPreview(message.content),
      imageParts: message.imageParts?.length,
      toolCalls: message.toolCalls?.length,
      toolName: message.toolName,
      toolCallId: message.toolCallId,
      reasoningChars: message.reasoningContent?.length,
    };
  });

  return {
    count: messages.length,
    totalChars: digests.reduce((sum, digest) => sum + digest.chars, 0),
    byRole,
    digests,
  };
}

/** 摘要 provider 单步返回值：类型 / 文本长度 / 推理长度 / 工具调用。 */
export function digestStepResult(result: ProviderStepResult): Record<string, unknown> {
  // reasoningContent 目前只挂载在 'final' 变体上（诊断用途），需安全访问避免跨联合类型取属性。
  const reasoningChars = 'reasoningContent' in result ? (result.reasoningContent?.length ?? 0) : 0;
  const finishReason = 'finishReason' in result ? result.finishReason : undefined;
  const base: Record<string, unknown> = {
    type: result.type,
    reasoningChars,
    finishReason,
    usage: result.usage
      ? {
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
          totalTokens: result.usage.totalTokens,
        }
      : undefined,
  };

  if (result.type === 'final') {
    const outputChars = (result.outputSummary ?? '').length;
    return {
      ...base,
      outputChars,
      outputSummaryPreview: compactPreview(result.outputSummary),
      // 关键判据：只返回 reasoning_content、content 为空时，outputChars === 0 且 reasoningChars > 0
      reasoningOnly: outputChars === 0 && reasoningChars > 0,
    };
  }

  if (result.type === 'tool-call') {
    return { ...base, toolName: result.toolName, toolCallId: result.toolCallId };
  }

  return { ...base, toolCalls: (result.toolCalls ?? []).map((call) => call.toolName) };
}

// ---------------------------------------------------------------------------
// 组合事件
// ---------------------------------------------------------------------------

export interface CamelTurnRequestTrace {
  readonly sessionId: string;
  readonly step: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly taskId?: string;
  readonly messages: readonly ProviderMessage[];
  readonly tools: readonly ProviderToolDefinition[];
  readonly executionCwd?: string;
  readonly supportsVision?: boolean;
  readonly attempt?: number;
}

/** 记录“即将发给 LLM 的完整请求”。 */
export function traceCamelTurnRequest(args: CamelTurnRequestTrace): void {
  const digest = digestMessages(args.messages);
  camelTrace('camel.turn.request', {
    sessionId: args.sessionId,
    taskId: args.taskId,
    step: args.step,
    attempt: args.attempt,
    providerId: args.providerId,
    modelId: args.modelId,
    messageCount: digest.count,
    totalChars: digest.totalChars,
    byRole: digest.byRole,
    toolCount: args.tools.length,
    toolNames: args.tools.map((tool) => tool.name),
    executionCwd: args.executionCwd,
    supportsVision: args.supportsVision,
  });

  camelTraceRecord('camel.turn.request', {
    sessionId: args.sessionId,
    taskId: args.taskId,
    step: args.step,
    attempt: args.attempt,
    providerId: args.providerId,
    modelId: args.modelId,
    executionCwd: args.executionCwd,
    supportsVision: args.supportsVision,
    toolNames: args.tools.map((tool) => tool.name),
    byRole: digest.byRole,
    totalChars: digest.totalChars,
    messages: digest.digests,
    fullPrompt: traceFullPromptEnabled()
      ? args.messages.map((message) => ({ role: message.role, content: message.content }))
      : undefined,
  });
}

export interface CamelTurnResponseTrace {
  readonly sessionId: string;
  readonly step: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly taskId?: string;
  readonly elapsedMs: number;
  readonly result: ProviderStepResult;
  readonly attempt?: number;
}

/** 记录“LLM 返回了什么”（成功路径，正常日志里原本完全不可见）。 */
export function traceCamelTurnResponse(args: CamelTurnResponseTrace): void {
  const digest = digestStepResult(args.result);
  camelTrace('camel.turn.response', {
    sessionId: args.sessionId,
    taskId: args.taskId,
    step: args.step,
    attempt: args.attempt,
    providerId: args.providerId,
    modelId: args.modelId,
    elapsedMs: Math.round(args.elapsedMs),
    ...digest,
  }, digest['reasoningOnly'] === true ? 'warn' : 'info');

  camelTraceRecord('camel.turn.response', {
    sessionId: args.sessionId,
    taskId: args.taskId,
    step: args.step,
    attempt: args.attempt,
    providerId: args.providerId,
    modelId: args.modelId,
    elapsedMs: Math.round(args.elapsedMs),
    ...digest,
  });
}
