/**
 * D4 单测：`AgentTaskRunner` 两处审批 deny 均触发 `onToolDenied` 上报。
 *
 * 覆盖 `executeToolCallWithApproval` 的两个 deny 站点：
 *  - case 1：调用方已解析出 `approvalDecision === 'deny'`（预解析路径，源 L1432）；
 *  - case 2：无预解析决定、工具需交互审批，`requestToolApproval` 返回 'deny'（源 L1479）。
 *
 * 断言：两者都会以 `{ toolName, taskId, origin, reason }` 调用宿主 onToolDenied，
 * 且 soft-fail 语义不变（status: 'failed'，工具不真正执行）。
 */
import { describe, expect, it } from 'vitest';

import { AgentTaskRunner, type ToolDenialRecord } from '../../src/agent/task-runner';
import type { AgentTaskRepository } from '../../src/agent/task-repository';
import type { AgentTask } from '../../src/shared/schema';
import { ProviderRegistry } from '../../src/providers/provider-registry';
import type { ProviderToolCall } from '../../src/providers/provider-adapter';
import { ToolService } from '../../src/tools/tool-service';

function createInMemoryRepository(): AgentTaskRepository {
  const persisted = new Map<string, AgentTask>();
  return {
    create(input: Partial<AgentTask>): AgentTask {
      const task = { ...input, id: `task-${persisted.size + 1}` } as AgentTask;
      persisted.set(task.id, task);
      return task;
    },
    update(id: string, patch: Partial<AgentTask>): AgentTask {
      const next = { ...persisted.get(id), ...patch, id } as AgentTask;
      persisted.set(id, next);
      return next;
    },
    get(id: string): AgentTask | undefined {
      return persisted.get(id);
    },
    list(): AgentTask[] {
      return [...persisted.values()];
    },
  } as unknown as AgentTaskRepository;
}

/** 仅提供 deny 路径所需的 recordInvocation（deny 不会真正执行工具）。 */
function createToolServiceStub(): ToolService {
  let seq = 0;
  return {
    recordInvocation(input: Record<string, unknown>) {
      seq += 1;
      return { id: `invocation-${seq}`, ...input };
    },
    describeApproval(input: { toolName: string; args: unknown }) {
      return {
        title: `Allow ${input.toolName}?`,
        summary: `Summary for ${input.toolName}`,
        detail: JSON.stringify(input.args),
      };
    },
  } as unknown as ToolService;
}

function buildRunner(onToolDenied?: (denial: ToolDenialRecord) => void): AgentTaskRunner {
  return new AgentTaskRunner(
    new ProviderRegistry(),
    createInMemoryRepository(),
    createToolServiceStub(),
    undefined,
    {
      origin: 'turn',
      onToolDenied,
      // case 2 的交互审批来源（未预解析时会走到这里）。
      requestToolApproval: async () => 'deny',
    },
  );
}

const editCall: ProviderToolCall = {
  toolCallId: 'call-1',
  toolName: 'edit',
  args: { path: 'notes.txt', content: 'x' },
} as unknown as ProviderToolCall;

describe('AgentTaskRunner D4 — deny 主动上报', () => {
  it('case 1（预解析 deny）：触发 onToolDenied 且 soft-fail', async () => {
    const denials: ToolDenialRecord[] = [];
    const runner = buildRunner((d) => denials.push(d));

    const result = await (runner as unknown as {
      executeToolCallWithApproval(a: {
        taskId: string;
        result: ProviderToolCall;
        inputSummary: string;
        approvalDecision: 'deny';
      }): Promise<{ output: { status: string; summary: string } }>;
    }).executeToolCallWithApproval({
      taskId: 'task-1',
      result: editCall,
      inputSummary: '{}',
      approvalDecision: 'deny',
    });

    expect(result.output.status).toBe('failed');
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({ toolName: 'edit', taskId: 'task-1', origin: 'turn' });
    expect(denials[0].reason).toContain('denied');
  });

  it('case 2（交互审批 deny）：触发 onToolDenied 且 soft-fail', async () => {
    const denials: ToolDenialRecord[] = [];
    const runner = buildRunner((d) => denials.push(d));

    const result = await (runner as unknown as {
      executeToolCallWithApproval(a: {
        taskId: string;
        result: ProviderToolCall;
        inputSummary: string;
        approvalDecision: null;
      }): Promise<{ output: { status: string; summary: string } }>;
    }).executeToolCallWithApproval({
      taskId: 'task-2',
      result: editCall,
      inputSummary: '{}',
      approvalDecision: null,
    });

    expect(result.output.status).toBe('failed');
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({ toolName: 'edit', taskId: 'task-2' });
    expect(denials[0].reason).toContain('denied');
  });

  it('宿主回调抛异常时不影响执行路径（上报是尽力而为）', async () => {
    const runner = buildRunner(() => {
      throw new Error('host callback boom');
    });

    await expect(
      (runner as unknown as {
        executeToolCallWithApproval(a: {
          taskId: string;
          result: ProviderToolCall;
          inputSummary: string;
          approvalDecision: 'deny';
        }): Promise<{ output: { status: string } }>;
      }).executeToolCallWithApproval({
        taskId: 'task-3',
        result: editCall,
        inputSummary: '{}',
        approvalDecision: 'deny',
      }),
    ).resolves.toMatchObject({ output: { status: 'failed' } });
  });

  it('未注册 onToolDenied 时 deny 仍 soft-fail（无回调、不抛错）', async () => {
    const runner = buildRunner(undefined);
    const result = await (runner as unknown as {
      executeToolCallWithApproval(a: {
        taskId: string;
        result: ProviderToolCall;
        inputSummary: string;
        approvalDecision: 'deny';
      }): Promise<{ output: { status: string } }>;
    }).executeToolCallWithApproval({
      taskId: 'task-4',
      result: editCall,
      inputSummary: '{}',
      approvalDecision: 'deny',
    });

    expect(result.output.status).toBe('failed');
  });
});
