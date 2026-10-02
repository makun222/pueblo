import { describe, expect, it } from 'vitest';

import { AgentTaskRunner } from '../../src/agent/task-runner';
import type { AgentTaskRepository } from '../../src/agent/task-repository';
import type { AgentTask } from '../../src/shared/schema';
import { ProviderRegistry } from '../../src/providers/provider-registry';
import {
  getToolExecutionPolicy,
  type ProviderAdapter,
  type ProviderRunResult,
  type ProviderStepContext,
  type ProviderStepResult,
} from '../../src/providers/provider-adapter';
import { createProviderProfile } from '../../src/providers/provider-profile';
import { ToolService } from '../../src/tools/tool-service';
import type { ExecuteToolRequest } from '../../src/tools/tool-service';

/**
 * 接缝 1/4 单测：`executeTurn` 的审批与回传契约。
 *
 * 覆盖场景：provider 先发一次「需审批」的工具调用（edit），拿到 tool 结果后再返回非空终答。
 * 断言：
 *  - 接缝1：turn-scoped runner clone 以 allow-once 放行该工具调用（外层 handler 不参与），工具真实执行一次；
 *  - 接缝4：返回值携带 fileChanges（聚合）、stepTrace（tool-call + tool-result + final）与 usage（跨步合并）。
 */
class ApprovalRequiredEditThenFinalProviderAdapter implements ProviderAdapter {
  constructor(private readonly filePath: string) {}

  async runStep(context: ProviderStepContext): Promise<ProviderStepResult> {
    const toolMessages = context.messages.filter((message) => message.role === 'tool');

    if (toolMessages.length >= 1) {
      return {
        type: 'final',
        outputSummary: 'Edited notes.txt and finished.',
        usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
      };
    }

    return {
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'edit',
      args: { path: this.filePath, oldText: 'alpha', newText: 'beta' },
      rationale: 'Apply the requested edit',
      usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    };
  }

  async runTask(): Promise<ProviderRunResult> {
    return { outputSummary: 'unused legacy mode' };
  }
}

/**
 * 空答复恢复路径 provider：第 1 次返回空的 final（触发 recovery helper），第 2 次返回非空终答。
 * 用于验证 recovery fallback 的中间消息（恢复提示 + 终答）会进入 context.turns。
 */
class EmptyFinalThenRecoveryProviderAdapter implements ProviderAdapter {
  private callCount = 0;

  async runStep(): Promise<ProviderStepResult> {
    this.callCount += 1;
    if (this.callCount === 1) {
      return { type: 'final', outputSummary: '', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    }
    return {
      type: 'final',
      outputSummary: 'Recovered final answer.',
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
    };
  }

  async runTask(): Promise<ProviderRunResult> {
    return { outputSummary: 'unused legacy mode' };
  }
}

interface EditToolServiceHarness {
  readonly service: ToolService;
  getExecutionCount(): number;
}

function createEditToolService(): EditToolServiceHarness {
  let executionCount = 0;
  const absolutePath = 'd:/workspace/notes.txt';

  return {
    service: {
      describeTools: () => [
        {
          name: 'edit',
          description: 'Edit tool',
          executionPolicy: getToolExecutionPolicy('edit'),
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              oldText: { type: 'string' },
              newText: { type: 'string' },
            },
            required: ['path'],
            additionalProperties: true,
          },
        },
      ],
      async execute(input: ExecuteToolRequest) {
        executionCount += 1;
        return {
          invocation: { id: `tool-invocation-${executionCount}` },
          output: {
            toolName: input.toolName,
            status: 'succeeded',
            summary: `Edited ${absolutePath}`,
            output: [],
            fileChanges: [
              {
                path: 'notes.txt',
                absolutePath,
                changeType: 'created',
                previousContent: '',
                currentContent: 'beta\n',
              },
            ],
          },
        };
      },
      describeApproval(input: { toolName: string; args: unknown }) {
        return {
          title: `Allow ${input.toolName}?`,
          summary: `Summary for ${input.toolName}`,
          detail: JSON.stringify(input.args),
        };
      },
      recordInvocation(input: ExecuteToolRequest) {
        executionCount += 1;
        return { id: `tool-invocation-${executionCount}`, ...input };
      },
    } as unknown as ToolService,
    getExecutionCount: () => executionCount,
  };
}

function createInMemoryRepository(): AgentTaskRepository {
  const persistedTasks = new Map<string, AgentTask>();

  return {
    create(input: Partial<AgentTask>): AgentTask {
      const task = {
        ...input,
        id: `task-${persistedTasks.size + 1}`,
      } as AgentTask;
      persistedTasks.set(task.id, task);
      return task;
    },
    update(id: string, patch: Partial<AgentTask>): AgentTask {
      const task = { ...(persistedTasks.get(id) ?? { id }), ...patch, id } as AgentTask;
      persistedTasks.set(id, task);
      return task;
    },
  } as unknown as AgentTaskRepository;
}

function buildRunner(toolService: ToolService, adapter?: ProviderAdapter) {
  const profile = createProviderProfile({
    id: 'openai',
    name: 'OpenAI',
    defaultModelId: 'gpt-4.1-mini',
    models: [{ id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', supportsTools: true }],
  });
  const registry = new ProviderRegistry();
  registry.register(profile, adapter ?? new ApprovalRequiredEditThenFinalProviderAdapter('notes.txt'));

  let approvalRequestCount = 0;
  const runner = new AgentTaskRunner(
    registry,
    createInMemoryRepository(),
    toolService,
    undefined,
    {
      // 外层 handler 故意返回 deny：若 turn-scoped clone 没有覆盖为 allow-once，工具会被拒。
      requestToolApproval: async () => {
        approvalRequestCount += 1;
        return 'deny';
      },
    },
  );

  return { runner, getApprovalRequestCount: () => approvalRequestCount };
}

describe('AgentTaskRunner.executeTurn seams 1/4', () => {
  it('runs an approval-required tool call under allow-once and returns fileChanges/stepTrace/usage', async () => {
    const { service, getExecutionCount } = createEditToolService();
    const { runner, getApprovalRequestCount } = buildRunner(service);

    const result = await runner.executeTurn({
      context: { taskLog: 'Edit notes.txt', turns: [], contextSummary: {} },
      providerId: 'openai',
      modelId: 'gpt-4.1-mini',
    } as unknown as Parameters<typeof runner.executeTurn>[0]);

    // 接缝1：工具真实执行一次，且外层 deny handler 从未被调用（turn-scoped clone 走 allow-once）。
    expect(getExecutionCount()).toBe(1);
    expect(getApprovalRequestCount()).toBe(0);

    // 非空终答透传。
    expect(result.suggestion).toBe('Edited notes.txt and finished.');
    expect(result.turn.suggestion).toBe(result.suggestion);

    // 接缝4：fileChanges 聚合。
    expect(result.fileChanges).toEqual([
      {
        path: 'notes.txt',
        absolutePath: 'd:/workspace/notes.txt',
        changeType: 'created',
        previousContent: '',
        currentContent: 'beta\n',
      },
    ]);

    // 接缝4：stepTrace 覆盖 tool-call -> tool-result -> final。
    const stepTrace = result.stepTrace ?? [];
    expect(stepTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stepNumber: 1, type: 'tool-call', toolName: 'edit' }),
        expect.objectContaining({ stepNumber: 1, type: 'tool-result', toolName: 'edit' }),
      ]),
    );
    expect(stepTrace.at(-1)).toMatchObject({ type: 'final' });

    // 接缝4：usage 跨步合并（10 + 10）。
    expect(result.usage).toMatchObject({
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
    });
  });

  it('seam2: faithfully returns the loop messages (tool round-trip + final assistant) in context.turns', async () => {
    const { service } = createEditToolService();
    const { runner } = buildRunner(service);

    const result = await runner.executeTurn({
      context: { taskLog: 'Edit notes.txt', turns: [], contextSummary: {} },
      providerId: 'openai',
      modelId: 'gpt-4.1-mini',
    });

    const turnMessages = result.turn.messages;

    // 接缝2 核心判据：loop 内新增的 assistant 请求 / tool 往返必须出现在回传消息里。
    // 若回退到「只用初始 turnMessages」，下面两条 find 都会落空 → 非空转测试。
    const assistantRequest = turnMessages.find(
      (message) => message.role === 'assistant' && message.content === 'Apply the requested edit',
    );
    expect(assistantRequest).toMatchObject({ role: 'assistant', toolName: 'edit', toolCallId: 'call-1' });

    const toolResult = turnMessages.find((message) => message.role === 'tool');
    expect(toolResult).toMatchObject({ role: 'tool', toolName: 'edit', toolCallId: 'call-1' });

    // 终答被补成最后一条 assistant 消息（保证 history 交替合法）。
    expect(turnMessages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Edited notes.txt and finished.',
    });

    // context.turns 追加的正是同一条保真数组（引用相等），且初始 turns 为空 → 长度 1。
    expect(result.context.turns).toHaveLength(1);
    expect(result.context.turns.at(-1)?.messages).toBe(turnMessages);

    // 初始系统消息前缀被保留（faithful 数组 = 入参副本 + loop 追加）。
    expect(turnMessages[0]?.role).toBe('system');
  });
});

describe('AgentTaskRunner.executeTurn fallback fidelity', () => {
  it('records the empty-final recovery prompt + recovered answer into context.turns', async () => {
    const { service } = createEditToolService();
    const { runner } = buildRunner(service, new EmptyFinalThenRecoveryProviderAdapter());

    const result = await runner.executeTurn({
      context: { taskLog: 'Summarize the work so far', turns: [], contextSummary: {} },
      providerId: 'openai',
      modelId: 'gpt-4.1-mini',
    } as unknown as Parameters<typeof runner.executeTurn>[0]);

    // 恢复出的终答透传。
    expect(result.suggestion).toBe('Recovered final answer.');

    const turnMessages = result.turn.messages;

    // 非空转判据：recovery 路径的「恢复提示 user 消息」必须进入回传消息（旧实现不回传该消息）。
    const recoveryPrompt = turnMessages.find(
      (message) => message.role === 'user' && message.content.includes('上一次响应没有包含可展示给用户的最终内容'),
    );
    expect(recoveryPrompt).toBeDefined();

    // 恢复提示之后紧跟恢复出的 assistant 终答（保证 history 交替合法）。
    expect(turnMessages.at(-1)).toEqual({ role: 'assistant', content: 'Recovered final answer.' });

    // context.turns 追加的正是同一条保真数组（引用相等）。
    expect(result.context.turns).toHaveLength(1);
    expect(result.context.turns.at(-1)?.messages).toBe(turnMessages);
  });
});
