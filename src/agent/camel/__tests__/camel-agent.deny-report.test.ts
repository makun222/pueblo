/**
 * D4 单测：`CamelAgent` 把 `executeTurn` 回传的 `deniedTools` 归集进 report，
 * 并逐个触发宿主 `CamelCallback.onToolDenied`。
 */
import { describe, expect, it, vi } from 'vitest';

import { CamelAgent } from '../camel-agent';
import type {
  CamelAgentInput,
  CamelCallback,
  ExecuteTurnInput,
  ExecuteTurnOutput,
} from '../camel-types';
import type { ToolDenialRecord } from '../../task-runner';

const denial: ToolDenialRecord = {
  toolName: 'edit',
  taskId: 'turn-task',
  origin: 'turn',
  reason: 'Execution denied: user approval is required before running edit',
};

function makeInput(callbacks?: CamelCallback[]): CamelAgentInput {
  return {
    goal: 'g',
    sessionId: 's',
    providerId: 'p',
    modelId: 'm',
    callbacks,
  };
}

/** executeTurn 桩：直接以 final 完成，并可选携带 deniedTools。 */
function makeExecuteTurn(deniedTools?: readonly ToolDenialRecord[]) {
  return vi.fn(
    async (input: ExecuteTurnInput): Promise<ExecuteTurnOutput> => ({
      suggestion: 'done',
      context: input.context,
      turn: { messages: [], suggestion: 'done' },
      final: true,
      ...(deniedTools ? { deniedTools } : {}),
    }),
  );
}

describe('CamelAgent D4 — deniedTools 上报', () => {
  it('executeTurn 回传 deniedTools → 触发 onToolDenied 且进入 report', async () => {
    const onToolDenied = vi.fn();
    const onComplete = vi.fn();
    const agent = new CamelAgent(
      makeInput([{ onToolDenied, onComplete }]),
      makeExecuteTurn([denial]),
    );

    const report = await agent.start();

    expect(report.status).toBe('completed');
    expect(onToolDenied).toHaveBeenCalledTimes(1);
    expect(onToolDenied).toHaveBeenCalledWith(denial);
    expect(report.deniedTools).toEqual([denial]);
    expect(onComplete).toHaveBeenCalledWith(report);
  });

  it('无 deny 时 → onToolDenied 不触发，report 不带 deniedTools 字段', async () => {
    const onToolDenied = vi.fn();
    const agent = new CamelAgent(makeInput([{ onToolDenied }]), makeExecuteTurn(undefined));

    const report = await agent.start();

    expect(report.status).toBe('completed');
    expect(onToolDenied).not.toHaveBeenCalled();
    expect(report.deniedTools).toBeUndefined();
  });

  it('onToolDenied 回调抛异常时被静默吞掉，不影响完成', async () => {
    const onToolDenied = vi.fn(() => {
      throw new Error('callback boom');
    });
    const agent = new CamelAgent(makeInput([{ onToolDenied }]), makeExecuteTurn([denial]));

    const report = await agent.start();

    expect(report.status).toBe('completed');
    expect(onToolDenied).toHaveBeenCalledTimes(1);
    expect(report.deniedTools).toEqual([denial]);
  });
});
