/**
 * SubAgent type definitions
 */

import type { ToolDenialRecord } from '../task-runner.js';

export type SubAgentStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface SubAgentTask {
  readonly taskId: string;
  status: SubAgentStatus;
  result?: string;
  error?: string;
  readonly createdAt: number;
  completedAt?: number;
  /**
   * D4：该 subagent 生命周期内被审批拒绝的工具调用。
   *
   * 与 `error` 语义不同——deny 不硬失败（tool-level soft-fail），父 agent 可据此
   * 降级（换工具/换路径）或改派，而不是把整个 subagent 当作失败。
   */
  deniedTools?: ToolDenialRecord[];
  /** D4：人类可读的拒绝摘要（供 check_subagent 直接展示）。 */
  warning?: string;
}

export interface SpawnSubAgentArgs {
  /** Goal/purpose for the subagent */
  goal: string;
  /** Maximum steps the subagent can take (default: 50) */
  maxSteps?: number;
  /** Budget limit (relevance cost, default: 25) */
  budgetLimit?: number;
}

export interface CheckSubAgentArgs {
  /** Task ID returned by spawn_subagent */
  taskId: string;
}

export interface SubAgentToolDeps {
  /** Lazily resolves the current parent session ID (resolved at spawn time). */
  sessionId: () => string;
  /** Lazily resolves the provider ID (resolved at spawn time, e.g. 'anthropic'). */
  providerId: () => string;
  /** Lazily resolves the model ID (resolved at spawn time, e.g. 'claude-3-haiku-20240307'). */
  modelId: () => string;
  /** ExecuteTurnFn to pass to spawned CamelAgents */
  executeTurnFn: any;
  /** Callback for parent-level status updates (optional) */
  onStatusUpdate?: (
    taskId: string,
    status: SubAgentStatus,
    extra?: { result?: string; error?: string; deniedTools?: readonly ToolDenialRecord[] },
  ) => void;
}
