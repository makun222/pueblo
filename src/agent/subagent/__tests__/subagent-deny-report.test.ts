/**
 * D4 单测：`SubAgentService` 把 subagent 运行中的审批拒绝**主动回报**父层。
 *
 * 断言：
 *  - 运行中即触发 `onStatusUpdate(taskId, 'running', { deniedTools })`（不等完成）；
 *  - 完成时 task.deniedTools / task.warning 已落库；
 *  - `check_subagent` 的 summary 直接附带 warning（父 agent 无需解析 JSON）。
 */
import { describe, it, expect, vi } from 'vitest';

import { SubAgentService, denialKey } from '../subagent-service';
import { createSubAgentTool } from '../subagent-tool';
import type { SubAgentToolDeps } from '../subagent-types';
import type { ExecuteTurnFn, ExecuteTurnOutput } from '../../camel/camel-types';
import type { ToolDenialRecord } from '../../task-runner';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const denial: ToolDenialRecord = {
  toolName: 'write',
  taskId: 'turn-task',
  origin: 'turn',
  reason: 'Execution denied: user approval is required before running write',
};

/** executeTurn 桩：以 final 完成，可选携带 deniedTools。 */
function makeExecuteTurnFn(deniedTools?: readonly ToolDenialRecord[]): ExecuteTurnFn {
  return async (input): Promise<ExecuteTurnOutput> => ({
    suggestion: 'done',
    context: input.context,
    turn: { messages: [], suggestion: 'done' },
    final: true,
    ...(deniedTools ? { deniedTools } : {}),
  });
}

function makeDeps(
  executeTurnFn: ExecuteTurnFn,
  onStatusUpdate: SubAgentToolDeps['onStatusUpdate'],
): SubAgentToolDeps {
  return {
    sessionId: () => 'test-session',
    providerId: () => 'test-provider',
    modelId: () => 'test-model',
    executeTurnFn,
    onStatusUpdate,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000, intervalMs = 10): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await sleep(intervalMs);
  }
}

describe('SubAgentService D4 — deny 主动回报', () => {
  it('运行中即上报 onStatusUpdate(running, {deniedTools})，完成时 task 落 warning', async () => {
    const onStatusUpdate = vi.fn();
    const service = new SubAgentService(makeDeps(makeExecuteTurnFn([denial]), onStatusUpdate));

    const taskId = await service.spawn('do something');
    await waitFor(() => service.check(taskId)?.status === 'completed');

    // 运行中主动回报（关键：deny 不等任务结束）。
    expect(onStatusUpdate).toHaveBeenCalledWith(taskId, 'running', { deniedTools: [denial] });

    const done = service.check(taskId);
    expect(done?.deniedTools).toEqual([denial]);
    expect(done?.warning).toContain('write');
  });

  it('check_subagent 的 summary 直接附带 warning 摘要', async () => {
    const service = new SubAgentService(makeDeps(makeExecuteTurnFn([denial]), vi.fn()));

    const taskId = await service.spawn('do something');
    await waitFor(() => service.check(taskId)?.status === 'completed');

    const tool = createSubAgentTool(service);
    const result = await tool.execute('check_subagent', { taskId });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('write');
    expect(result.summary).toContain('denied');
  });

  it('无 deny 时 task 无 warning、check_subagent summary 不含拒绝摘要', async () => {
    const onStatusUpdate = vi.fn();
    const service = new SubAgentService(makeDeps(makeExecuteTurnFn(undefined), onStatusUpdate));

    const taskId = await service.spawn('do something');
    await waitFor(() => service.check(taskId)?.status === 'completed');

    const done = service.check(taskId);
    expect(done?.deniedTools).toBeUndefined();
    expect(done?.warning).toBeUndefined();
    expect(onStatusUpdate).not.toHaveBeenCalledWith(
      taskId,
      'running',
      expect.objectContaining({ deniedTools: expect.anything() }),
    );

    const tool = createSubAgentTool(service);
    const result = await tool.execute('check_subagent', { taskId });
    expect(result.summary).not.toContain('denied');
  });
});

describe('F6 — deny 去重使用稳定键（与对象引用无关）', () => {
  it('denialKey 对内容相同的不同对象返回同一键', () => {
    const clone: ToolDenialRecord = { ...denial };
    expect(clone).not.toBe(denial);
    expect(denialKey(clone)).toBe(denialKey(denial));
  });

  it('denialKey 区分不同 toolName / taskId / reason', () => {
    expect(denialKey({ ...denial, toolName: 'glob' })).not.toBe(denialKey(denial));
    expect(denialKey({ ...denial, taskId: 'other' })).not.toBe(denialKey(denial));
    expect(denialKey({ ...denial, reason: 'other' })).not.toBe(denialKey(denial));
  });

  it('按 key 去重：同一 deny 的克隆不会被重复计数', () => {
    const recorded = new Set([denialKey(denial)]);
    const incoming: ToolDenialRecord[] = [{ ...denial }, { ...denial, toolName: 'glob' }];
    const missing = incoming.filter((d) => !recorded.has(denialKey(d)));
    expect(missing).toHaveLength(1);
    expect(missing[0]!.toolName).toBe('glob');
  });
});
