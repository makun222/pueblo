// ============================================================================
// camel-agent.ts — CamelAgent 核心类
// ============================================================================

import type {
  CamelStatus,
  CamelBudgetStrategy,
  CamelAgentInput,
  CamelTurnContext,
  CamelTurnRecord,
  CamelCallback,
  CamelReport,
  ExecuteTurnInput,
  ExecuteTurnOutput,
  ExecuteTurnFn,
} from './camel-types';
import type { ToolDenialRecord } from '../task-runner.js';
import { CamelContext } from './camel-context';
import { amberLog } from '../../utils/perf-logger.js';
import { camelTrace } from './camel-trace.js';

/** 回合执行结果（内部中间类型） */
interface TurnResult {
  suggestion: string;
  context: CamelTurnContext;
  turn: CamelTurnRecord;
  /** executeTurn 显式声明的“本回合即最终答案”（见 ExecuteTurnOutput.final）。 */
  final?: boolean;
  /** F4：本回合终结帧的 finish_reason（透传自 provider，用于识别 length 截断）。 */
  finishReason?: string;
}

/**
 * CamelAgent — 骆驼式多回合 Agent
 *
 * 状态机:
 *   pending ──[start()]──▶ running ──[完成]────▶ completed
 *                                  ──[错误]────▶ failed
 *                                  ──[cancel()]▶ cancelled
 *
 * 回合循环（每回合）:
 *   getContext → checkBudget → executeTurn → processResult → repeat
 *
 * 错误处理（5 种路径）:
 *   1. executeTurn 拒绝 → failed
 *   2. 预算耗尽 → completed（优雅终止）
 *   3. 外部 AbortSignal → cancelled
 *   4. 回调抛出异常 → 静默捕获并继续
 *   5. maxSteps 达到 → completed
 */
export class CamelAgent {
  private status: CamelStatus = 'pending';
  private readonly goal: string;
  private readonly sessionId: string;
  private readonly providerId: string;
  private readonly modelId: string;
  private readonly maxSteps: number;
  private readonly budgetStrategy: CamelBudgetStrategy;
  private readonly budgetLimit: number;
  private readonly signal?: AbortSignal;
  private readonly callbacks: CamelCallback[];
  private readonly executeTurnFn: ExecuteTurnFn;
  private readonly contextManager: CamelContext;
  private result: string | null = null;
  private error: Error | null = null;
  private totalSteps = 0;
  /** D4：整个生命周期内被审批拒绝的工具调用。 */
  private readonly deniedTools: ToolDenialRecord[] = [];
  private _abortController: AbortController | null = null;

  constructor(input: CamelAgentInput, executeTurn: ExecuteTurnFn) {
    this.goal = input.goal;
    this.sessionId = input.sessionId;
    this.providerId = input.providerId;
    this.modelId = input.modelId;
    this.maxSteps = input.maxSteps ?? 50;
    this.budgetStrategy = input.budgetStrategy ?? 'fixed';
    this.budgetLimit = input.budgetLimit ?? 25;
    this.signal = input.signal;
    this.callbacks = input.callbacks ?? [];
    this.executeTurnFn = executeTurn;
    this.contextManager = new CamelContext({
      sessionId: this.sessionId,
      goal: this.goal,
      budget: this.budgetLimit,
      roleDirectives: input.roleDirectives,
      targetDirectory: input.targetDirectory,
      puebloPath: input.puebloPath,
      skillPath: input.skillPath,
      additionalPrompts: input.additionalPrompts,
    });
  }

  /** 获取当前状态 */
  getStatus(): CamelStatus {
    return this.status;
  }

  /** 启动执行 */
  async start(): Promise<CamelReport> {
    this.transitionTo('running');

    camelTrace('camel.start', {
      sessionId: this.sessionId,
      providerId: this.providerId,
      modelId: this.modelId,
      maxSteps: this.maxSteps,
      budgetStrategy: this.budgetStrategy,
      budgetLimit: this.budgetLimit,
      goalChars: this.goal?.length ?? 0,
      goalPreview: this.goal,
      hasExecuteTurnFn: typeof this.executeTurnFn === 'function',
    });

    try {
      // 创建内部 AbortController，合并外部 signal
      this._abortController = new AbortController();
      if (this.signal) {
        if (this.signal.aborted) {
          this._abortController.abort();
        } else {
          this.signal.addEventListener(
            'abort',
            () => this._abortController?.abort(),
            { once: true },
          );
        }
      }

      while (this.status === 'running' && !this._abortController.signal.aborted) {
        // 错误路径 5: maxSteps 达到上限
        if (this.totalSteps >= this.maxSteps) {
          camelTrace('camel.terminate', { sessionId: this.sessionId, reason: 'max-steps', steps: this.totalSteps, maxSteps: this.maxSteps }, 'warn');
          this.result = this.goal;
          this.transitionTo('completed');
          break;
        }

        // 错误路径 2: 预算耗尽
        if (!this.hasBudget()) {
          camelTrace('camel.terminate', { sessionId: this.sessionId, reason: 'budget-exhausted', steps: this.totalSteps, budgetLimit: this.budgetLimit }, 'warn');
          this.result = this.goal;
          this.transitionTo('completed');
          break;
        }

        const turnNumber = this.contextManager.getConsumedSteps() + 1;
        this.emitTurnStart(turnNumber);

        // 错误路径 1: executeTurn 拒绝 → 外层 catch 捕获
        const context = this.contextManager.get();
        const turnResult = await this.runTurn(context);

        // 记录回合结果
        this.contextManager.recordTurn(turnResult.turn);
        this.contextManager.consumeBudget();
        this.totalSteps++;

        this.emitTurnComplete(turnNumber);

        // F4：finish_reason==='length' 表示模型输出被 token 上限截断。
        // 此时即便 executeTurn 声明 final=true，也不能把截断内容当成完整最终答案静默收尾：
        // 先告警并尝试一次续写（若预算允许），否则才走正常完成判定。
        const truncated = turnResult.finishReason === 'length';
        if (truncated) {
          camelTrace('camel.terminate.guard', {
            sessionId: this.sessionId,
            reason: 'output-truncated',
            steps: this.totalSteps,
            finishReason: turnResult.finishReason,
            suggestionChars: turnResult.suggestion.length,
            recoveryAttempted: this.truncatedRecoveryAttempted,
          }, 'warn');
          if (!this.truncatedRecoveryAttempted && this.hasBudget()) {
            this.truncatedRecoveryAttempted = true;
            continue;
          }
          // 不可再续写：保留当前（截断的）结果收束，避免空转；截断事实已由 trace + report 暴露。
          this.transitionTo('completed');
          break;
        }

        // 检查 LLM 是否指示完成（空建议 = 完成）
        if (!truncated && this.isComplete(turnResult.suggestion, turnResult.final)) {
          // 关键诊断点：空串被判定为“完成”。这里记录建议长度/预览，便于区分
          // “LLM 真的说完”与“LLM 返回空内容被合法化”。
          camelTrace('camel.terminate', {
            sessionId: this.sessionId,
            reason: 'llm-signalled-complete',
            steps: this.totalSteps,
            suggestionChars: turnResult.suggestion.length,
            suggestionPreview: turnResult.suggestion,
            emptySuggestion: turnResult.suggestion === '',
            turnMessageCount: turnResult.turn?.messages?.length ?? 0,
          }, turnResult.suggestion === '' ? 'warn' : 'info');
          this.result = turnResult.suggestion;
          this.transitionTo('completed');
          break;
        }
      }
    } catch (err) {
      // AbortError → 用户取消, 非失败
      if (err instanceof Error && err.name === 'AbortError') {
        camelTrace('camel.terminate', { sessionId: this.sessionId, reason: 'aborted', steps: this.totalSteps }, 'warn');
        this.transitionTo('cancelled');
      } else {
        this.error = err instanceof Error ? err : new Error(String(err));
        camelTrace('camel.terminate', {
          sessionId: this.sessionId,
          reason: 'execute-turn-failed',
          steps: this.totalSteps,
          errorName: this.error.name,
          errorMessage: this.error.message,
        }, 'error');
        this.transitionTo('failed');
      }
    }

    // 循环正常退出但可能是因取消信号
    if (this.status === 'running' && this._abortController?.signal.aborted) {
      this.transitionTo('cancelled');
    }

    const report = this.buildReport();
    camelTrace('camel.report', {
      sessionId: this.sessionId,
      status: report.status,
      steps: report.totalSteps,
      resultChars: report.result?.length ?? 0,
      resultPreview: report.result ?? '',
      errorMessage: report.error?.message,
    });
    return report;
  }

  /** 取消执行 */
  cancel(): void {
    if (this.status === 'running') {
      this._abortController?.abort();
    }
  }

  // ======== 内部方法 ========

  /** 状态迁移 */
  private transitionTo(newStatus: CamelStatus): void {
    const oldStatus = this.status;
    this.status = newStatus;

    if (
      newStatus === 'completed' ||
      newStatus === 'failed' ||
      newStatus === 'cancelled'
    ) {
      // Final 状态：回调顺序 → onComplete → onStatusChange → onError
      this.emitComplete();
      this.emitStatusChange(newStatus);
      if (newStatus === 'failed' && this.error) {
        this.emitError(this.error);
      }
    } else {
      // 非 final 状态（如 pending→running）
      this.emitStatusChange(newStatus);
    }

    // 如果从 running 转为 cancelled, 记录 cancel 日志
    if (oldStatus === 'running' && newStatus === 'cancelled') {
      this.result = null;
    }
  }

  /**
   * F4：length 截断的续写守卫——每个 agent 实例至多触发一次，避免无限续写。
   */
  private truncatedRecoveryAttempted = false;

  /** 预算检查 */
  protected hasBudget(): boolean {
    switch (this.budgetStrategy) {
      case 'fixed':
        return this.contextManager.getRemainingBudget() > 0;
      case 'adaptive':
        return true;
      case 'unlimited':
        return true;
      default:
        return true;
    }
  }

  /** 执行单回合（可被子类覆写用于测试） */
  public async runTurn(context: CamelTurnContext): Promise<TurnResult> {
    // 将 goal 注入 contextSummary，供 executeTurn 构建 system prompt
    context.contextSummary['goal'] = this.goal;

    // 合并内部 AbortController 与外部 signal
    const signal = this._abortController?.signal ?? this.signal;

    const maxAttempts = 3; // 初次 + 最多 2 次重试
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const turnStart = Date.now();
      try {
        const input: ExecuteTurnInput = {
          context,
          providerId: this.providerId,
          modelId: this.modelId,
          signal,
        };
        camelTrace('camel.turn.dispatch', {
          sessionId: this.sessionId,
          step: this.totalSteps + 1,
          attempt,
          maxAttempts,
          providerId: this.providerId,
          modelId: this.modelId,
          contextTurns: context.turns?.length ?? 0,
        });
        const output: ExecuteTurnOutput = await this.executeTurnFn(input);
        // D4：本轮若有工具被审批拒绝，先主动上报（soft-fail，不改变后续流程）。
        this.collectDeniedTools(output.deniedTools);
        camelTrace('camel.turn.returned', {
          sessionId: this.sessionId,
          step: this.totalSteps + 1,
          attempt,
          elapsedMs: Date.now() - turnStart,
          suggestionChars: output.suggestion?.length ?? 0,
          suggestionPreview: output.suggestion ?? '',
          emptySuggestion: !(output.suggestion ?? '').trim(),
          returnedMessageCount: output.turn?.messages?.length ?? 0,
          // 接缝4：把 executeTurn 回传的变更集/轨迹/用量落到诊断，便于验证工具确实执行。
          fileChangeCount: output.fileChanges?.length ?? 0,
          stepCount: output.stepTrace?.length ?? 0,
          promptTokens: output.usage?.promptTokens ?? 0,
          completionTokens: output.usage?.completionTokens ?? 0,
          totalTokens: output.usage?.totalTokens ?? 0,
        });
        return {
          suggestion: output.suggestion,
          context: output.context,
          turn: output.turn,
          final: output.final,
          finishReason: output.finishReason,
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        camelTrace('camel.turn.failed', {
          sessionId: this.sessionId,
          step: this.totalSteps + 1,
          attempt,
          elapsedMs: Date.now() - turnStart,
          errorName: lastError.name,
          errorMessage: lastError.message,
        }, 'warn');

        // AbortError 不重试 — 用户取消
        if (lastError.name === 'AbortError') {
          throw lastError;
        }

        // 最后一次尝试仍失败
        if (attempt >= maxAttempts) {
          throw lastError;
        }

        // 指数退避等待
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
      }
    }

    // 不应到达此处
    throw lastError ?? new Error('Unexpected retry loop exit');
  }

  /**
   * 判断本轮结果是否表示完成。
   *
   * 兼容两种 executeTurn 契约：
   * - 一次性执行：`final === true` → 完成，`suggestion` 即最终 artifact；
   * - 经典多回合：空串 / 纯空白 / `[DONE]` → 完成（不再需要继续）。
   *
   * 注意：空串仍视为「完成」是经典契约的一部分，但生产侧一次性实现
   * （task-runner.executeTurn）在最终回答为空时会显式抛错，因此空内容
   * 不会被静默写成 artifact。
   */
  private isComplete(suggestion: string, final?: boolean): boolean {
    if (final === true) return true;
    return suggestion.trim() === '' || suggestion.trim() === '[DONE]';
  }

  /** 构建最终报告 */
  private buildReport(): CamelReport {
    return {
      status: this.status,
      result: this.result,
      error: this.error ?? undefined,
      totalSteps: this.totalSteps,
      totalTurns: this.totalSteps,
      ...(this.deniedTools.length > 0 ? { deniedTools: this.deniedTools } : {}),
    };
  }

  /**
   * D4：收集本轮被审批拒绝的工具调用，并逐个通知宿主回调。
   *
   * 语义：deny 不改变执行结果（tool-level soft-fail 已存在），这里只负责“主动上报”。
   */
  private collectDeniedTools(deniedTools?: readonly ToolDenialRecord[]): void {
    if (!deniedTools || deniedTools.length === 0) return;
    for (const denial of deniedTools) {
      this.deniedTools.push(denial);
      this.emitToolDenied(denial);
    }
  }

  // ======== 回调调度 ========

  private emitStatusChange(status: CamelStatus): void {
    for (const cb of this.callbacks) {
      try {
        cb.onStatusChange?.(status);
      } catch {
        /* 错误路径 4: 静默捕获 */
      }
    }
  }

  private emitToolDenied(denial: ToolDenialRecord): void {
    for (const cb of this.callbacks) {
      try {
        cb.onToolDenied?.(denial);
      } catch {
        /* 错误路径 4: 静默捕获 */
      }
    }
  }

  private emitTurnStart(turn: number): void {
    for (const cb of this.callbacks) {
      try {
        cb.onTurnStart?.(turn);
      } catch {
        /* 静默捕获 */
      }
    }
  }

  private emitTurnComplete(turn: number): void {
    let context: ReturnType<CamelContext['get']> | undefined;
    try {
      context = this.contextManager.get();
    } catch {
      // contextManager.get() 异常时跳过回调通知
      return;
    }
    for (const cb of this.callbacks) {
      try {
        cb.onTurnComplete?.(turn, context);
      } catch {
        /* 静默捕获 */
      }
    }
  }

  private emitError(error: Error): void {
    for (const cb of this.callbacks) {
      try {
        cb.onError?.(error);
      } catch {
        /* 静默捕获 */
      }
    }
  }

  private emitComplete(): void {
    const report = this.buildReport();
    for (const cb of this.callbacks) {
      try {
        cb.onComplete?.(report);
      } catch {
        /* 静默捕获 */
      }
    }
  }
}
