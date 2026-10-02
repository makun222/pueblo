import { describe, expect, it } from 'vitest';
import {
  createAvailableToolNameSet,
  resolveProviderToolName,
} from '../../src/providers/provider-adapter';
import { ToolService } from '../../src/tools/tool-service';
import type { ToolInvocationRepository } from '../../src/tools/tool-invocation-repository';
import type { McpClientManager } from '../../src/mcp/mcp-client';
import { SubAgentService } from '../../src/agent/subagent/subagent-service';
import { createSubAgentTool } from '../../src/agent/subagent/subagent-tool';
import type { SubAgentToolDeps } from '../../src/agent/subagent/subagent-types';

// ============================================================
// 不变量：describeTools() 广告的工具名必须全部可被适配器解析
//
// 方案 A 之后，解析合法性由 `context.availableTools` 名字集合决定
// （单一事实来源）。本测试防止历史上出现过的裂缝再次发生：
// “工具被广告给模型，却在解析层被判为未知工具”。
// ============================================================

function createToolServiceWithAdvertisedTools(): ToolService {
  const repository = {
    create() {
      return { id: 'invocation-1' };
    },
    listByTask() {
      return [];
    },
  } as unknown as ToolInvocationRepository;

  const mcpClientManager = {
    getAllTools() {
      return [
        {
          serverId: 'filesystem',
          qualifiedName: 'mcp__filesystem__list_directory',
          definition: {
            name: 'mcp__filesystem__list_directory',
            description: 'List directory contents',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ];
    },
  } as unknown as McpClientManager;

  const subAgentService = new SubAgentService({} as unknown as SubAgentToolDeps);

  return new ToolService({
    repository,
    cwd: process.cwd(),
    mcpClientManager,
    customToolProviders: [createSubAgentTool(subAgentService)],
  });
}

describe('provider tool-name resolvability invariant', () => {
  it('every advertised tool name is resolvable via the availableTools set (describeTools().names ⊆ resolvable)', () => {
    const service = createToolServiceWithAdvertisedTools();
    const advertisedNames = service.describeTools().map((tool) => tool.name);
    const availableToolNames = createAvailableToolNameSet(service.describeTools());

    // 广告集合非空，且包含本次修复涉及的自定义工具，避免测试空跑。
    expect(advertisedNames).toContain('spawn_subagent');
    expect(advertisedNames).toContain('check_subagent');
    expect(advertisedNames).toContain('mcp__filesystem__list_directory');

    for (const name of advertisedNames) {
      expect(resolveProviderToolName(name, availableToolNames)).toBe(name);
    }
  });

  it('resolves previously-broken advertised tools (undo_edit, spawn_subagent)', () => {
    const service = createToolServiceWithAdvertisedTools();
    const availableToolNames = createAvailableToolNameSet(service.describeTools());

    expect(resolveProviderToolName('undo_edit', availableToolNames)).toBe('undo_edit');
    expect(resolveProviderToolName('spawn_subagent', availableToolNames)).toBe('spawn_subagent');
    expect(resolveProviderToolName('check_subagent', availableToolNames)).toBe('check_subagent');
  });

  it('rejects hallucinated names that were never advertised (anti-fabrication preserved)', () => {
    const availableToolNames = createAvailableToolNameSet([{ name: 'read' }]);

    expect(resolveProviderToolName('read', availableToolNames)).toBe('read');
    expect(resolveProviderToolName('spawn_subagent', availableToolNames)).toBeUndefined();
    expect(resolveProviderToolName('read_files', availableToolNames)).toBeUndefined();
  });

  it('always allows mcp__ prefixed names regardless of the advertised set', () => {
    expect(resolveProviderToolName('mcp__server__tool_name')).toBe('mcp__server__tool_name');
    expect(resolveProviderToolName('mcp__server__tool_name', new Set())).toBe(
      'mcp__server__tool_name',
    );
  });

  it('returns undefined for empty/whitespace names and trims + lowercases input', () => {
    const availableToolNames = createAvailableToolNameSet([{ name: 'Read' }]);

    expect(resolveProviderToolName(undefined, availableToolNames)).toBeUndefined();
    expect(resolveProviderToolName('   ', availableToolNames)).toBeUndefined();
    expect(resolveProviderToolName('  READ ', availableToolNames)).toBe('read');
  });
});
