// ============================================================================
// camel-types.ts — CamelAgent 核心类型定义
// ============================================================================

import type { ProviderMessage, ProviderUsage } from '../../providers/provider-adapter.js';
import type { RendererFileChange } from '../../shared/schema.js';
import type { AgentStepTraceEntry, ToolDenialRecord } from '../task-runner.js';

/** Agent 生命周期状态 */
export type CamelStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

/** 预算策略 */
export type CamelBudgetStrategy = 'fixed' | 'adaptive' | 'unlimited';

/** Agent 构造函数入参 */
export interface CamelAgentInput {
  /** 任务目标描述 */
  goal: string;
  /** 会话唯一标识 */
  sessionId: string;
  /** LLM 供应商 ID */
  providerId: string;
  /** 模型 ID */
  modelId: string;
  /** 最大步数（默认 50） */
  maxSteps?: number;
  /** 预算策略（默认 fixed） */
  budgetStrategy?: CamelBudgetStrategy;
  /** 预算上限（默认 25） */
  budgetLimit?: number;
  /** 外部取消信号 */
  signal?: AbortSignal;
  /** 生命周期回调 */
  callbacks?: CamelCallback[];

  // ─── 提示词构建增强字段 ───

  /** 角色行为指令列表（来自 agent 模板，如 "code-master"） */
  roleDirectives?: string[];
  /** 目标仓库根目录路径 */
  targetDirectory?: string;
  /** Pueblo 框架根路径 */
  puebloPath?: string;
  /** Skill 工作空间路径 */
  skillPath?: string;
  /** 调用者传入的附加 prompt 列表 */
  additionalPrompts?: string[];
}

/** 单轮对话的完整记录（消息级上下文，用于滑动窗口） */
export interface CamelTurnRecord {
    /** 轮次序号（从 1 开始） */
    /** Turn 序号，由 CamelContext.recordTurn() 自动分配 */
  turnNumber?: number;
    /** 本轮完整 messages（system / user / assistant / tool results） */
    readonly messages: ProviderMessage[];
    /** 本轮 LLM 最终输出的摘要文本 */
    readonly suggestion: string;
}

/** 回合间上下文 */
export interface CamelContextInput {
  sessionId: string;
  goal: string;
  budget?: number;
  roleDirectives?: string[];
  targetDirectory?: string;
  puebloPath?: string;
  skillPath?: string;
  additionalPrompts?: string[];
}

export interface CamelTurnContext {
  /** 最近 N 轮的完整记录（滑动窗口，由 CamelContextManager 维护） */
  turns: CamelTurnRecord[];
  /** 超出滑动窗口的旧轮日志（追加文本） */
  taskLog: string;
  /** 上下文摘要 */
  contextSummary: Record<string, unknown>;
  /** 上一轮建议 */
  lastSuggestion: string | null;
  /** 回合序号 */
  turnCount: number;
  /** 本轮工作预算（剩余步数） */
  workBudget: number;
}

/** 生命周期回调 */
export interface CamelCallback {
  onStatusChange?: (status: CamelStatus) => void;
  onTurnStart?: (turn: number) => void;
  onTurnComplete?: (turn: number, context: CamelTurnContext) => void;
  onError?: (error: Error) => void;
  onComplete?: (report: CamelReport) => void;
  /** 本轮某工具调用被审批拒绝时触发（D4）；用于 subagent 向上层主动回报。 */
  onToolDenied?: (denial: ToolDenialRecord) => void;
}

/** Agent 执行报告 */
export interface CamelReport {
  status: CamelStatus;
  result: string | null;
  error?: Error;
  totalSteps: number;
  totalTurns: number;
  /** 整个生命周期内被审批拒绝的工具调用（D4）；无 deny 时缺失。 */
  deniedTools?: readonly ToolDenialRecord[];
}

/** executeTurn 入参（由 Stream B 的 task-runner 实现） */
export interface ExecuteTurnInput {
  context: CamelTurnContext;
  providerId: string;
  modelId: string;
  signal?: AbortSignal;
}

/** executeTurn 出参 */
export interface ExecuteTurnOutput {
  suggestion: string;
  context: CamelTurnContext;
  /** 本轮完整对话记录（消息级，供滑动窗口消费） */
  turn: { messages: ProviderMessage[]; suggestion: string };
  /** 接缝4：本轮累计的文件变更（按绝对路径聚合，供上层记录 artifact / 变更集）。 */
  fileChanges?: readonly RendererFileChange[];
  /** 接缝4：本轮 provider 用量（tokens 等；缺失时为 undefined）。 */
  usage?: ProviderUsage;
  /** 接缝4：本轮逐步执行轨迹（诊断用；不含完整 prompt 内容）。 */
  stepTrace?: readonly AgentStepTraceEntry[];
  /** 本轮被审批拒绝的工具调用（D4）；缺失或空表示本轮无 deny。 */
  deniedTools?: readonly ToolDenialRecord[];
  /**
   * 显式“本回合即最终答案”信号。
   *
   * 兼容两种 executeTurn 契约：
   * - 经典多回合：以空串 / `[DONE]` 表示完成（不设此字段）；
   * - 一次性执行：一次调用即产出最终 artifact，置 `true`（内容通常非空）。
   */
  final?: boolean;
  /**
   * F4：本回合终结帧的 finish_reason（透传自 provider）。
   *
   * `'length'` 表示模型输出被 token 上限截断；上层据此避免把截断内容当成
   * “完整最终答案”而静默收尾。缺省 undefined 表示 provider 未提供。
   */
  finishReason?: string;
}

/** executeTurn 函数签名（由 Stream B 的 task-runner 实现） */
export type ExecuteTurnFn = (
  input: ExecuteTurnInput,
) => Promise<ExecuteTurnOutput>;
