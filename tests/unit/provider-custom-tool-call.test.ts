import { describe, expect, it, vi } from 'vitest';
import { DeepSeekAdapter } from '../../src/providers/deepseek-adapter';
import { GitHubCopilotAdapter } from '../../src/providers/github-copilot-adapter';
import { ProviderUnknownToolError } from '../../src/providers/provider-errors';
import type { ProviderToolDefinition } from '../../src/providers/provider-adapter';

// ============================================================
// 方案 A 回归：被广告的自定义工具（子代理）必须能被解析为 tool-call，
// 而不是被硬编码白名单拦成 “unknown tool”。
// ============================================================

const spawnSubAgentTool: ProviderToolDefinition = {
  name: 'spawn_subagent',
  description: 'Spawn a sub-agent',
  inputSchema: {
    type: 'object',
    properties: { goal: { type: 'string' } },
    required: ['goal'],
    additionalProperties: false,
  } as unknown as ProviderToolDefinition['inputSchema'],
  executionPolicy: 'free',
};

const availableTools: ProviderToolDefinition[] = [spawnSubAgentTool];

describe('custom tool call parsing (方案 A)', () => {
  it('deepseek: parses an advertised custom tool call via the availableTools set', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-spawn-1',
                    type: 'function',
                    function: {
                      name: 'spawn_subagent',
                      arguments: JSON.stringify({ goal: 'research topic' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const adapter = new DeepSeekAdapter({ apiKey: 'test-key', fetchImpl });

    const result = await adapter.runStep({
      modelId: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: 'delegate this' }],
      availableTools,
    });

    expect(result).toMatchObject({
      type: 'tool-call',
      toolCallId: 'call-spawn-1',
      toolName: 'spawn_subagent',
      args: { goal: 'research topic' },
    });
  });

  it('deepseek: still rejects a tool name that was never advertised', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: {
                      name: 'spawn_subagent_v2',
                      arguments: JSON.stringify({ goal: 'x' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const adapter = new DeepSeekAdapter({ apiKey: 'test-key', fetchImpl });

    await expect(
      adapter.runStep({
        modelId: 'deepseek-v4-pro',
        messages: [{ role: 'user', content: 'delegate this' }],
        availableTools,
      }),
    ).rejects.toBeInstanceOf(ProviderUnknownToolError);
  });

  it('github-copilot: parses an advertised custom tool call via the availableTools set', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'call-spawn-2',
                    type: 'function',
                    function: {
                      name: 'spawn_subagent',
                      arguments: JSON.stringify({ goal: 'research topic' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const adapter = new GitHubCopilotAdapter({
      token: 'copilot-access-token',
      tokenType: 'copilot-access-token',
      fetchImpl,
    });

    const result = await adapter.runStep({
      modelId: 'copilot-chat',
      messages: [{ role: 'user', content: 'delegate this' }],
      availableTools,
    });

    expect(result).toMatchObject({
      type: 'tool-call',
      toolCallId: 'call-spawn-2',
      toolName: 'spawn_subagent',
      args: { goal: 'research topic' },
    });
  });
});
