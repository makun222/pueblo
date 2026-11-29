/**
 * Fast mode 语义单测：`AgentTaskRunner.resolveToolApprovalDecisions` 的放行矩阵。
 *
 * 需求（docs/requirement-11-29.txt #2）：运行期开启 fast 后，普通工具调用不再打断用户，
 * 但危险命令（rm/del/format/shutdown/reboot）必须继续弹审批。
 *
 * 覆盖：
 *  - off：edit 走 requestToolApproval；
 *  - on ：edit / 普通 shell_exec 自动 allow-once，不调用审批回调；
 *  - on ：危险 shell_exec（rm -rf）仍走审批回调；
 *  - off：allow-all 决策写入 approvalCache，同一目标不再二次询问。
 */
import { describe, expect, it, vi } from 'vitest';

import { AgentTaskRunner } from '../../src/agent/task-runner';
import type { AgentTaskRepository } from '../../src/agent/task-repository';
import type { AgentTask } from '../../src/shared/schema';
import { ProviderRegistry } from '../../src/providers/provider-registry';
import type { ProviderToolCall, ToolApprovalDecision } from '../../src/providers/provider-adapter';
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
      const task = { ...(persisted.get(id) ?? { id }), ...patch, id } as AgentTask;
      persisted.set(task.id, task);
      return task;
    },
    list(): AgentTask[] {
      return [...persisted.values()];
    },
  } as unknown as AgentTaskRepository;
}

function createToolServiceStub(): ToolService {
  return {
    describeApproval(input: { toolName: string; args: unknown }) {
      return {
        title: `Allow ${input.toolName}?`,
        summary: `Summary for ${input.toolName}`,
        detail: JSON.stringify(input.args),
      };
    },
    recordInvocation(input: Record<string, unknown>) {
      return { id: `invocation-${Math.random()}`, ...input };
    },
  } as unknown as ToolService;
}

interface Harness {
  runner: AgentTaskRunner;
  approve: ReturnType<typeof vi.fn>;
  resolve: (toolCalls: ProviderToolCall[]) => Promise<Map<string, ToolApprovalDecision>>;
}

function buildHarness(decision: ToolApprovalDecision = 'allow-once'): Harness {
  const approve = vi.fn(async () => decision);
  const runner = new AgentTaskRunner(
    new ProviderRegistry(),
    createInMemoryRepository(),
    createToolServiceStub(),
    undefined,
    {
      origin: 'turn',
      requestToolApproval: approve,
    },
  );

  const resolve = (toolCalls: ProviderToolCall[]) =>
    (runner as unknown as {
      resolveToolApprovalDecisions(
        taskId: string,
        calls: readonly ProviderToolCall[],
      ): Promise<Map<string, ToolApprovalDecision>>;
    }).resolveToolApprovalDecisions('task-1', toolCalls);

  return { runner, approve, resolve };
}

const editCall: ProviderToolCall = {
  toolCallId: 'call-edit',
  toolName: 'edit',
  args: { path: 'notes.txt', content: 'x' },
} as unknown as ProviderToolCall;

function shellCall(toolCallId: string, command: string): ProviderToolCall {
  return {
    toolCallId,
    toolName: 'shell_exec',
    args: { mode: 'powershell', command },
  } as unknown as ProviderToolCall;
}

describe('AgentTaskRunner fast mode — 审批放行矩阵', () => {
  it('fast off：普通 edit 必须询问用户，并采用用户决策', async () => {
    const { approve, resolve } = buildHarness('allow-once');

    const decisions = await resolve([editCall]);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(decisions.get('call-edit')).toBe('allow-once');
  });

  it('fast on：普通 edit 自动 allow-once，不触发审批回调', async () => {
    const { runner, approve, resolve } = buildHarness();
    runner.setAllowAll(true);

    const decisions = await resolve([editCall]);

    expect(approve).not.toHaveBeenCalled();
    expect(decisions.get('call-edit')).toBe('allow-once');
  });

  it('fast on：普通 shell 命令自动放行', async () => {
    const { runner, approve, resolve } = buildHarness();
    runner.setAllowAll(true);

    const decisions = await resolve([shellCall('call-ls', 'Get-ChildItem -Force')]);

    expect(approve).not.toHaveBeenCalled();
    expect(decisions.get('call-ls')).toBe('allow-once');
  });

  it('fast on：危险命令 rm -rf 仍然必须询问用户', async () => {
    const { runner, approve, resolve } = buildHarness('allow-once');
    runner.setAllowAll(true);

    const decisions = await resolve([shellCall('call-rm', 'rm -rf C:\\temp\\junk')]);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(decisions.get('call-rm')).toBe('allow-once');
  });

  it('fast on：危险命令 del 仍然必须询问用户', async () => {
    const { runner, approve, resolve } = buildHarness('deny');
    runner.setAllowAll(true);

    const decisions = await resolve([shellCall('call-del', 'del /q .\\cache\\*')]);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(decisions.get('call-del')).toBe('deny');
  });

  it('fast off：allow-all 决策写入审批缓存，同一 edit 目标不再二次询问', async () => {
    const { approve, resolve } = buildHarness('allow-all');

    await resolve([editCall]);
    const second = await resolve([editCall]);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(second).toEqual(new Map());
  });

  it('fast off：deny 不写缓存，下一次仍要询问', async () => {
    const { approve, resolve } = buildHarness('deny');

    await resolve([editCall]);
    await resolve([editCall]);

    expect(approve).toHaveBeenCalledTimes(2);
  });
});
