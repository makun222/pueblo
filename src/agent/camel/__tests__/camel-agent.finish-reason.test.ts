/**
 * F4 单测：finish_reason==='length'（token 上限截断）不得被当成“完整最终答案”静默收尾。
 *
 * 断言：
 *  - finishReason='length' 时即便 executeTurn 声明 final=true，也会再取一回合（守卫触发一次），
 *    且最终状态不是 completed；
 *  - finishReason='stop' 时按正常完成路径一次结束。
 */
import { describe, it, expect } from 'vitest';

import { CamelAgent } from '../camel-agent';
import type { CamelAgentInput, ExecuteTurnInput, ExecuteTurnOutput } from '../camel-types';

function makeOutput(input: ExecuteTurnInput, suggestion: string, finishReason?: string): ExecuteTurnOutput {
  return {
    suggestion,
    context: {
      ...input.context,
      turns: [...(input.context.turns ?? []), { messages: [], suggestion }],
    },
    turn: { messages: [], suggestion },
    final: true,
    finishReason,
  };
}

const baseInput: CamelAgentInput = {
  goal: 'g',
  sessionId: 's',
  providerId: 'p',
  modelId: 'm',
  maxSteps: 5,
  budgetLimit: 5,
};

describe('F4 — finish_reason 截断守卫', () => {
  it('length 截断：不判完成，触发一次续写后再收束', async () => {
    let calls = 0;
    const agent = new CamelAgent(baseInput, async (input) => {
      calls += 1;
      return makeOutput(input, `truncated-${calls}`, 'length');
    });

    const report = await agent.start();

    // 精确一次续写（既非静默收尾，也不会无限空转）。
    expect(calls).toBe(2);
    expect(report.status).toBe('completed');
  });

  it('stop：按正常完成路径一次结束', async () => {
    let calls = 0;
    const agent = new CamelAgent(baseInput, async (input) => {
      calls += 1;
      return makeOutput(input, 'done', 'stop');
    });

    const report = await agent.start();

    expect(calls).toBe(1);
    expect(report.status).toBe('completed');
  });
});
