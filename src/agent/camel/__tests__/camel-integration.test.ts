import { describe, it, expect, beforeEach } from 'vitest';
import { CamelAgent } from '../camel-agent';
import type { CamelAgentInput } from '../camel-types';
import { AgentTaskRunner } from '../../task-runner';
import type { AgentTaskRepository } from '../../task-repository';
import type { AgentTask } from '../../../shared/schema';
import { ProviderRegistry } from '../../../providers/provider-registry';
import type {
  ProviderAdapter,
  ProviderStepContext,
  ProviderStepResult,
  ProviderRunResult,
} from '../../../providers/provider-adapter';
import type { ProviderProfile } from '../../../shared/schema';

// ── Mock Provider Adapter: immediately returns `[DONE]` ──

class MockDoneProviderAdapter implements ProviderAdapter {
  readonly provider = 'mock-done';

  async runStep(_context: ProviderStepContext): Promise<ProviderStepResult> {
    return { type: 'final', outputSummary: '[DONE]' };
  }

  async runTask(): Promise<ProviderRunResult> {
    return { outputSummary: '[DONE]' };
  }
}

// ── In-memory repository stub ──
// `executeTurn` persists an `agent_tasks` record up front (to satisfy the
// tool_invocations FK), so the repository dependency is exercised even in this
// no-tool integration path. Provide a minimal functional stub rather than an
// empty object.

function createInMemoryRepository(): AgentTaskRepository {
  const persistedTasks = new Map<string, AgentTask>();

  return {
    create(input: Partial<AgentTask>): AgentTask {
      const task = {
        ...input,
        id: input.id ?? `task-${persistedTasks.size + 1}`,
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

// ── Integration Tests ──

describe('CamelAgent integration with AgentTaskRunner.executeTurn', () => {
  let registry: ProviderRegistry;
  let runner: AgentTaskRunner;

  beforeEach(() => {
    registry = new ProviderRegistry();

    const profile: ProviderProfile = {
      id: 'mock-done',
      name: 'Mock Done Provider',
      status: 'active',
      authState: 'missing',
      defaultModelId: 'test-model',
      models: [{ id: 'test-model', name: 'Test Model', supportsTools: false, supportsVision: false }],
      capabilities: { codeExecution: false, toolUse: false, streaming: false },
    };

    registry.register(profile, new MockDoneProviderAdapter());

    // executeTurn persists an agent_tasks record, so it needs a working
    // repository; toolService stays undefined because no tool calls are made.
    runner = new AgentTaskRunner(
      registry,
      createInMemoryRepository(),
      undefined, // toolService — unused unless tool calls are made
    );
  });

  it('should complete with status "completed" when the provider returns [DONE]', async () => {
    const input: CamelAgentInput = {
      goal: 'Test goal',
      sessionId: 'test-session',
      providerId: 'mock-done',
      modelId: 'test-model',
      maxSteps: 1,
      budgetLimit: 10,
    };

    const agent = new CamelAgent(input, runner.executeTurn.bind(runner));
    const report = await agent.start();

    expect(report.status).toBe('completed');
  });
});
