import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSqliteDatabase } from '../../src/persistence/sqlite';
import { runMigrations } from '../../src/persistence/migrate';
import { AgentTaskRepository } from '../../src/agent/task-repository';
import { ToolInvocationRepository } from '../../src/tools/tool-invocation-repository';
import { ToolService } from '../../src/tools/tool-service';
import {
  getToolExecutionPolicy,
  providerEditToolInputSchema,
  providerWriteToolInputSchema,
} from '../../src/providers/provider-adapter';
import { nodeSqliteAvailable } from '../helpers/sqlite-runtime';
import { toolInvocationSchema } from '../../src/shared/schema';
import type { McpClientManager } from '../../src/mcp/mcp-client';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop();
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows file locks in test cleanup.
      }
    }
  }
});

const describeIfNodeSqlite = nodeSqliteAvailable ? describe : describe.skip;

describeIfNodeSqlite('tool service', () => {
  it('describes tools with valid object JSON schemas', () => {
    const repository = {
      create() {
        throw new Error('not used');
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;
    const service = new ToolService({ repository, cwd: process.cwd() });

    const tools = service.describeTools();

    // 每个广告工具都必须带可用的 JSON Schema 与执行策略。
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(typeof tool.description).toBe('string');
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.executionPolicy).toBe(getToolExecutionPolicy(tool.name));
    }

    // edit 与 write 必须分享同一条决策规则，否则模型会继续全部走 edit。
    const edit = tools.find((tool) => tool.name === 'edit');
    const write = tools.find((tool) => tool.name === 'write');
    const decisionRule = 'call write once (no prior read, no oldText matching)';
    expect(edit?.description).toContain(decisionRule);
    expect(write?.description).toContain(decisionRule);
    expect(edit?.description).toContain('read it first and call edit with the exact current block');
    // edit 描述不得再宣传空 oldText + 行范围（provider schema 会拒绝）。
    expect(edit?.description).not.toContain('Passing oldText:"" with startLine/endLine');
  });

  it('reads a workspace file with bounded numbered output', async () => {
    const repository = {
      create() {
        return { id: 'tool-invocation-1' };
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-read-tool-'));
    tempDirs.push(tempDir);
    fs.writeFileSync(path.join(tempDir, 'sample.txt'), 'alpha\nbeta\ngamma', 'utf8');
    const service = new ToolService({ repository, cwd: tempDir });

    const result = await service.execute({
      taskId: 'task-1',
      toolName: 'read',
      args: { path: 'sample.txt' },
    });

    expect(result.output.toolName).toBe('read');
    expect(result.output.status).toBe('succeeded');
    expect(result.output.output).toEqual(['1: alpha', '2: beta', '3: gamma']);
  });

  it('persists tool invocation history for a task', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-tool-service-'));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, 'pueblo.db');
    const database = createSqliteDatabase({ dbPath });
    runMigrations(database.connection);

    try {
      const taskRepository = new AgentTaskRepository({ connection: database.connection });
      taskRepository.create({
        goal: 'test tools',
        sessionId: 'session-1',
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
        inputContextSummary: 'tool test',
        status: 'completed',
        outputSummary: 'ok',
        toolInvocationIds: [],
      });

      const repository = new ToolInvocationRepository({ connection: database.connection });
      const service = new ToolService({ repository, cwd: process.cwd() });
      const createdTask = taskRepository.listBySession('session-1')[0];
      const result = await service.runAll(createdTask!.id);

      expect(result.invocations).toHaveLength(3);
      expect(result.outputs.map((output) => output.toolName)).toEqual(['glob', 'grep', 'exec']);
    } finally {
      database.close();
    }
  });

  it('persists an invocation for a custom tool name (spawn_subagent)', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-tool-service-custom-'));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, 'pueblo.db');
    const database = createSqliteDatabase({ dbPath });
    runMigrations(database.connection);

    try {
      const taskRepository = new AgentTaskRepository({ connection: database.connection });
      taskRepository.create({
        goal: 'test custom tool invocation',
        sessionId: 'session-custom',
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
        inputContextSummary: 'custom tool test',
        status: 'completed',
        outputSummary: 'ok',
        toolInvocationIds: [],
      });

      const repository = new ToolInvocationRepository({ connection: database.connection });
      const service = new ToolService({
        repository,
        cwd: tempDir,
        customToolProviders: [
          {
            getDefinitions: () => [
              { name: 'spawn_subagent', description: 'spawn', inputSchema: { type: 'object' }, executionPolicy: 'free' },
            ],
            execute: async () => ({ status: 'succeeded', output: ['spawned'], summary: 'spawned' }),
          },
        ],
      });

      const createdTask = taskRepository.listBySession('session-custom')[0];
      // Regression: toolNameSchema used to reject non-mcp custom tools at persistence time.
      const result = await service.execute({
        taskId: createdTask!.id,
        toolName: 'spawn_subagent',
        args: { goal: 'do something' },
      } as unknown as Parameters<ToolService['execute']>[0]);

      expect(result.output.toolName).toBe('spawn_subagent');
      expect(repository.listByTask(createdTask!.id).map((invocation) => invocation.toolName)).toContain('spawn_subagent');
    } finally {
      database.close();
    }
  });
});

// ============================================================
// Fix 1 + Dispatch: MCP 工具支持验证
// ============================================================
describe('ToolService with MCP tools', () => {
  it('describeTools should include MCP tools when mcpClientManager is available', () => {
    const mcpClientManager = {
      getAllTools: () => [
        {
          serverId: 'filesystem',
          qualifiedName: 'mcp__filesystem__list_directory',
          definition: {
            name: 'list_directory',
            description: 'List directory contents',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
      executeTool: vi.fn(),
    } as unknown as McpClientManager;

    const repository = {
      create() {
        return { id: 'mcp-test' };
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;

    const service = new ToolService({ repository, cwd: process.cwd(), mcpClientManager });
    const tools = service.describeTools();

    const mcpTool = tools.find((t) => t.name === 'mcp__filesystem__list_directory');
    expect(mcpTool).toBeDefined();
    expect(mcpTool!.description).toBe('List directory contents');
  });

  it('executeTool should dispatch MCP tool to mcpClientManager.executeTool', async () => {
    const executeToolMock = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'file list' }] });
    const mcpClientManager = {
      getAllTools: () => [
        {
          serverId: 'filesystem',
          qualifiedName: 'mcp__filesystem__list_directory',
          definition: {
            name: 'list_directory',
            description: 'List directory contents',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
      executeTool: executeToolMock,
    } as unknown as McpClientManager;

    const repository = {
      create() {
        return { id: 'mcp-invocation-1' };
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;

    const service = new ToolService({ repository, cwd: process.cwd(), mcpClientManager });
    const result = await service.execute({
      taskId: 'task-mcp',
      toolName: 'mcp__filesystem__list_directory',
      args: { path: '/' },
    });

    expect(executeToolMock).toHaveBeenCalledWith('mcp__filesystem__list_directory', { path: '/' });
    expect(result.output.toolName).toBe('mcp__filesystem__list_directory');
    expect(result.output.status).toBe('succeeded');
  });

  it('executeTool should return error for MCP tool when mcpClientManager is not available', async () => {
    const repository = {
      create() {
        return { id: 'mcp-invocation-2' };
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;

    const service = new ToolService({ repository, cwd: process.cwd() }); // no mcpClientManager
    const result = await service.execute({
      taskId: 'task-mcp-2',
      toolName: 'mcp__filesystem__list_directory',
      args: { path: '/' },
    });

    expect(result.output.status).toBe('failed');
    expect(result.output.summary).toContain('MCP tool failed');
  });

  it('getToolPolicy honours a custom provider declared executionPolicy', () => {
    const repository = {
      create() {
        throw new Error('not used');
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;
    const service = new ToolService({
      repository,
      cwd: process.cwd(),
      customToolProviders: [
        {
          getDefinitions: () => [
            { name: 'spawn_subagent', description: 'spawn', inputSchema: { type: 'object' }, executionPolicy: 'free' },
            { name: 'check_subagent', description: 'check', inputSchema: { type: 'object' }, executionPolicy: 'free' },
            { name: 'policy_less_tool', description: 'no policy', inputSchema: { type: 'object' } },
          ],
          execute: async () => ({ status: 'succeeded', output: [], summary: 'ok' }),
        },
      ],
    });

    // Custom tools: declared policy wins; missing policy defaults to 'free'.
    expect(service.getToolPolicy('spawn_subagent')).toBe('free');
    expect(service.getToolPolicy('check_subagent')).toBe('free');
    expect(service.getToolPolicy('policy_less_tool')).toBe('free');
    // Built-in tools still resolve through the provider-adapter policy.
    expect(service.getToolPolicy('exec')).toBe('approval-required');
    expect(service.getToolPolicy('exec')).toBe(getToolExecutionPolicy('exec'));
  });

  it('describeApproval never returns undefined for custom/unknown tools', () => {
    const repository = {
      create() {
        throw new Error('not used');
      },
      listByTask() {
        return [];
      },
    } as unknown as ToolInvocationRepository;
    const service = new ToolService({ repository, cwd: process.cwd() });
    const toolCall = {
      toolCallId: 'call-1',
      toolName: 'spawn_subagent',
      args: { goal: 'do something' },
    } as unknown as Parameters<ToolService['describeApproval']>[0];

    const description = service.describeApproval(toolCall);

    expect(description).toBeDefined();
    expect(description.title).toContain('spawn_subagent');
    expect(typeof description.summary).toBe('string');
    expect(typeof description.detail).toBe('string');
  });

  it('accepts custom and MCP tool names in the invocation schema', () => {
    const base = {
      id: 'invocation-1',
      taskId: 'task-1',
      inputSummary: 'spawn the goal',
      resultStatus: 'succeeded' as const,
      resultSummary: 'done',
      createdAt: new Date().toISOString(),
    };

    // Regression: these used to throw "Invalid string: must match pattern /^mcp__/".
    expect(() => toolInvocationSchema.parse({ ...base, toolName: 'spawn_subagent' })).not.toThrow();
    expect(() => toolInvocationSchema.parse({ ...base, toolName: 'check_subagent' })).not.toThrow();
    expect(() => toolInvocationSchema.parse({ ...base, toolName: 'mcp__filesystem__read_file' })).not.toThrow();
  });

  it('MCP isError results surface as failed invocations with readable text', async () => {
    const repository = {
      create: (input: Record<string, unknown>) => ({ id: 'invocation-1', ...input }),
    } as unknown as ToolInvocationRepository;

    const executeTool = vi.fn(async () => ({
      content: [{ type: 'text', text: 'boom: image unreadable' }],
      isError: true,
    }));
    const service = new ToolService({
      repository,
      cwd: process.cwd(),
      mcpClientManager: { executeTool } as unknown as McpClientManager,
    });

    const { invocation, output } = await service.execute({
      toolName: 'mcp__deepseek-vision__describe_image',
      taskId: 'task-1',
      args: { filePath: 'a.png' },
    } as never);

    expect(output.status).toBe('failed');
    expect(output.output).toEqual(['boom: image unreadable']);
    expect(output.summary).toContain('MCP tool failed');
    expect(invocation.resultStatus).toBe('failed');
  });
});

// P2 回归：catalog 契约不依赖 SQLite，可在任何运行环境执行。
describe('tool catalog contract', () => {
  const repository = {
    create() {
      throw new Error('not used');
    },
    listByTask() {
      return [];
    },
  } as unknown as ToolInvocationRepository;

  it('advertises edit and write together with consistent whole-file semantics', () => {
    const service = new ToolService({ repository, cwd: process.cwd() });
    const tools = service.describeTools();
    const names = tools.map((tool) => tool.name);

    expect(names).toContain('read');
    expect(names).toContain('edit');
    expect(names).toContain('write');

    const editTool = tools.find((tool) => tool.name === 'edit');
    const writeTool = tools.find((tool) => tool.name === 'write');
    expect(editTool?.inputSchema).toEqual(providerEditToolInputSchema);
    expect(writeTool?.inputSchema).toEqual(providerWriteToolInputSchema);
    expect(editTool?.executionPolicy).toBe('approval-required');
    expect(writeTool?.executionPolicy).toBe('approval-required');

    // 广告文案必须与运行期语义一致：空 oldText + 无行范围 = 整文件覆盖。
    const oldTextDescription =
      (providerEditToolInputSchema.properties as Record<string, { description?: string }>).oldText
        .description ?? '';
    expect(oldTextDescription).toMatch(/overwrites the entire file/i);
    expect(editTool?.description).toMatch(/overwrites the whole file/i);
  });
});
