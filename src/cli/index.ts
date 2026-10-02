#!/usr/bin/env node

import type { AppConfig } from '../shared/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import fs from 'node:fs';
import path from 'node:path';
import { setAutoSaveEnabled } from '../shared/auto-save-state';
import { amberLogger } from '../utils/logger';
import { perfEnd, perfLog, perfStart } from '../utils/perf-logger';
import { guardVagueGoal, type CallModelFn } from '../utils/guard-vague-goal';
import { Command } from 'commander';
import { createTaskContext } from '../agent/task-context';
import { TurnIndexer } from '../agent/turn-indexer';
import { AgentInstanceRepository } from '../agent/agent-instance-repository';
import { AgentInstanceService } from '../agent/agent-instance-service';
import { AgentTemplateLoader } from '../agent/agent-template-loader';
import { ContextResolver } from '../agent/context-resolver';
import { PepeResultService } from '../agent/pepe-result-service';
import { PepeSupervisor, type PepeWorkerFactory } from '../agent/pepe-supervisor';
import { AgentTaskRepository } from '../agent/task-repository';
import {
  AgentTaskRunner,
  type ToolApprovalBatchHandler,
  type ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalOrigin,
  type ToolApprovalRequest,
} from '../agent/task-runner';
import { InputRouter } from '../commands/input-router';
import { createAgentCommand } from '../commands/agent-command';
import type { ChannelAgentOption, ChannelControl, ChannelSessionOption, ChannelSessionTaskSnapshot } from '../channel/channel-types';
import { SubAgentDenialRegistry } from '../agent/subagent/subagent-denial-registry';
import { createModelCommand } from '../commands/model-command';
import { createProviderCommand } from '../commands/provider-command';
import { createProviderConfigCommand } from '../commands/provider-config-command';
import {
  createMemoryAddCommand,
  createMemoryListCommand,
  createMemorySearchCommand,
  createMemorySelectCommand,
  createMemoryWeightCommand,
} from '../commands/memory-command';
import { createWorkflowStartCommand } from '../commands/workflow-command';
import { createLoopCommand } from '../commands/loop-command';
import {
  createPromptAddCommand,
  createPromptDeleteCommand,
  createPromptListCommand,
  createPromptSelectCommand,
} from '../commands/prompt-command';
import { createSkillListCommand, createSkillOpenCommand, createSkillInstallCommand } from '../commands/skill-command';
import {
  createNewSessionCommand,
  createSessionListCommand,
} from '../commands/session-list-command';
import {
  createSessionArchiveCommand,
  createSessionDeleteCommand,
  createSessionImportMemoriesCommand,
  createSessionRestoreCommand,
  createSessionSelectCommand,
} from '../commands/session-state-command';
import { CommandDispatcher, createCommandSelectionState, registerCoreCommands } from '../commands/dispatcher';
import { verifyPersistence } from '../persistence/health-check';
import { createSqliteDatabase } from '../persistence/sqlite';
import { mcpClientManager } from '../mcp/mcp-client';
import { DeepSeekAdapter } from '../providers/deepseek-adapter';
import { resolveDeepSeekApiKey, resolveDeepSeekAuth } from '../providers/deepseek-auth';
import { createDeepSeekProfile } from '../providers/deepseek-profile';
import { GitHubCopilotAdapter } from '../providers/github-copilot-adapter';
import {
  persistGitHubCopilotDeviceAuth,
  pollGitHubDeviceAccessToken,
  requestGitHubDeviceCode,
  type GitHubCopilotDeviceFlowDependencies,
} from '../providers/github-copilot-device-flow';
import { resolveGitHubCopilotAuth, resolveGitHubCopilotToken } from '../providers/github-copilot-auth';
import { createDefaultCredentialStore, type CredentialStore } from '../providers/credential-store';
import { createGitHubCopilotProfile } from '../providers/github-copilot-profile';
import { InMemoryProviderAdapter, type ProviderRequestMetrics } from '../providers/provider-adapter';
import { ProviderError } from '../providers/provider-errors';
import { ModelService } from '../providers/model-service';
import { createProviderProfile } from '../providers/provider-profile';
import { createConfiguredProviderRegistry, registerGenericProvider } from '../providers/provider-registry-factory';
import { ProviderRegistry } from '../providers/provider-registry';
import {
  listGenericProviderConfigurations,
  persistGenericProviderConfiguration,
  removeGenericProviderConfiguration,
  type GenericProviderConfigurationInput,
} from '../providers/generic-provider-config';
import { loadAppConfig } from '../shared/config';
import {
  extractTaskOutputSummaryPayload,
  extractTaskOutputSummaryText,
  failureResult,
  formatCommandResult,
  formatError,
  type ParsedTaskOutputSummary,
  type ActionSuggestion,
  summarizeModelMessageTrace,
  successResult,
} from '../shared/result';
import { generatePipeline, amberRun } from '../amber/index.js';
import { MemoryRepository } from '../memory/memory-repository';
import { MemoryService } from '../memory/memory-service';
import { PromptRepository } from '../prompts/prompt-repository';
import { PromptService } from '../prompts/prompt-service';
import { SessionRepository } from '../sessions/session-repository';
import { SessionService } from '../sessions/session-service';
import type { EditReviewHandler } from '../tools/edit-tool';
import { ToolInvocationRepository } from '../tools/tool-invocation-repository';
import { ToolService } from '../tools/tool-service';
import { MemoRecallTool } from '../tools/memo-recall-tool';
import { MemoryQueries } from '../memory/memory-queries';
import { PUEBLO_PLAN_WORKFLOW_TYPE } from '../workflow/pueblo-plan/pueblo-plan-workflow';
import { createInitialPuebloPlanOutline } from '../workflow/pueblo-plan/pueblo-plan-planner';
import { applyTodoRound, selectNextTodoRound } from '../workflow/pueblo-plan/pueblo-plan-rounds';
import { createInitialPuebloPlanDocument, renderPuebloPlanMarkdown } from '../workflow/pueblo-plan/pueblo-plan-markdown';
import { WorkflowExporter } from '../workflow/workflow-exporter';
import { WorkflowPlanStore } from '../workflow/workflow-plan-store';
import { WorkflowRegistry } from '../workflow/workflow-registry';
import { WorkflowRepository } from '../workflow/workflow-repository';
import { WorkflowRouter } from '../workflow/workflow-router';
import { WorkflowService } from '../workflow/workflow-service';
import { WorkflowSupervisor } from '../workflow/workflow-supervisor';
import { resolveContinuation, type ContinuationDecision } from '../workflow/workflow-continuation-policy';
import type { DesktopProviderStatuses, DesktopRuntimeStatus } from '../desktop/shared/ipc-contract';
import type { AgentProfileTemplate, AgentSessionSummary, InputAttachmentManifest, IpcInputEnvelope, MemoryRecord, Session, WorkflowInstance, WorkflowType } from '../shared/schema';
import { isTaskCancellationError } from '../shared/task-cancellation';
import { registerSubAgentTools } from '../agent/subagent';
import { createRuntimeCoordinator } from '../app/runtime';
import { ChannelService } from '../channel/channel-service';
import { createChannelRegistry } from '../channel/channel-registry-factory';
import { createChannelCommand } from '../commands/channel-command';
import { loadChannelsConfig } from '../channel/channel-config';

export async function main(argv: string[] = process.argv): Promise<void> {
  const config = loadAppConfig();

  await startCliMode(config, argv);
}

const INTERACTIVE_PROMPT = 'pueblo> ';
const INTERACTIVE_EXIT_COMMANDS = new Set(['/exit', '/quit']);
const INTERACTIVE_NEXT_STEP_ACTION_PATTERN = /^\/(\d+)$/;
const SHOULD_LOG_TASK_OUTPUT_DEBUG = process.env.PUEBLO_DEBUG_TASK_OUTPUT === '1';

function parseInteractiveNextStepActionIndex(input: string): number | null {
  const match = INTERACTIVE_NEXT_STEP_ACTION_PATTERN.exec(input);
  if (!match) {
    return null;
  }

  const selectedIndex = Number.parseInt(match[1], 10) - 1;
  return Number.isNaN(selectedIndex) ? null : selectedIndex;
}

async function startCliMode(config: ReturnType<typeof loadAppConfig>, argv: string[]): Promise<void> {
  const program = new Command();
  program
    .name('pueblo')
    .description('Pueblo CLI foundation').allowUnknownOption(true)
    .argument('[commandInput]', 'slash command to execute')
    .option('--yes', 'auto-approve autonomous (subagent) tool calls without prompting')
    .option('--allow-tools', 'alias of --yes for autonomous tool approval')
    .option('--ask-tools', 'prompt for approval before autonomous (subagent) tool calls')
    .action(async (commandInput?: string, rawOptions?: AutonomousToolFlags) => {
      let resolvedConfig = config;
      const autonomousOptions = resolveAutonomousToolOptions(rawOptions);

      if (!commandInput) {
        if (resolvedConfig.desktopWindow.enabled) {
          await launchDesktopDialog(resolvedConfig);
          return;
        }

        const cli = createCliDependencies(resolvedConfig, { mcpClientManager, ...autonomousOptions });

        try {
          await runInteractiveCliSession(cli);
        } finally {
          cli.databaseClose();
        }

        return;
      }

      const { dispatcher, databaseClose } = createCliDependencies(resolvedConfig, {
        mcpClientManager,
        ...autonomousOptions,
      });

      try {
        const result = await dispatcher.dispatch({ input: commandInput });
        process.stdout.write(formatCommandResult(result));
      } finally {
        databaseClose();
      }
    });

  await program.parseAsync(argv);
}

export interface CliDependencies {
  readonly dispatcher: CommandDispatcher;
  readonly submitInput: (input: string | IpcInputEnvelope, signal?: AbortSignal) => Promise<import('../shared/result').CommandResult<unknown>>;
  readonly getRuntimeStatus: () => Promise<DesktopRuntimeStatus>;
  readonly listAgentProfiles: () => AgentProfileTemplate[];
  readonly startAgentSession: (profileId: string) => Promise<DesktopRuntimeStatus>;
  readonly setWorkspaceRoot: (workspacePath: string) => Promise<DesktopRuntimeStatus>;
  readonly setProviderSelection: (providerId: string, modelId?: string | null) => Promise<DesktopRuntimeStatus>;
  readonly listAgentSessions: (agentInstanceId: string) => AgentSessionSummary[];
  readonly listAgentInstances: () => import('../shared/schema').AgentInstance[];
  readonly readSessionTaskStatus: (sessionId: string) => ChannelSessionTaskSnapshot | null;
  readonly createSession: (
    title: string,
    agentInstanceId: string | null,
  ) => import('../shared/schema').Session;
  readonly getSession: (sessionId: string) => Session | null;
  readonly listSessionMemories: (sessionId: string) => MemoryRecord[];
  readonly selectSession: (sessionId: string) => Promise<{ runtimeStatus: DesktopRuntimeStatus; session: Session | null }>;
  readonly listProviderConfigurations: () => ReturnType<typeof listGenericProviderConfigurations>;
  readonly saveGenericProviderConfiguration: (input: GenericProviderConfigurationInput) => void;
  readonly removeGenericProviderConfiguration: (providerId: string) => void;
  readonly setProgressReporter: (reporter: ((update: { title: string; message: string }) => void) | null) => void;
  readonly setToolApprovalHandler: (handler: ToolApprovalHandler | null) => void;
  readonly setToolApprovalBatchHandler: (handler: ToolApprovalBatchHandler | null) => void;
  readonly setFileReviewHandler: (handler: EditReviewHandler | null) => void;
  readonly getTaskRunner: () => AgentTaskRunner;
  readonly getContextResolver: () => ContextResolver;
  readonly channelService: ChannelService;
  readonly createSessionForChannel: (channelId: string, message: import('../channel/channel-types').InboundMessage) => Promise<string>;
  readonly databaseClose: () => void;
}

export interface CreateCliDependenciesOptions {
  readonly startNewSession?: boolean;
  readonly deferAgentSelection?: boolean;
  readonly puebloWorkingDirectory?: string;
  readonly initialWorkspace?: string | null;
  readonly credentialStore?: CredentialStore;
  readonly pepeWorkerFactory?: PepeWorkerFactory;
  readonly mcpClientManager?: import('../mcp/mcp-client').McpClientManager;
  /** `--yes` / `--allow-tools`：强制自主场景（subagent）工具放行（D3）。 */
  readonly allowAutonomousTools?: boolean;
  /** 将自主场景（subagent）审批升级为人工提示；仅在存在审批通道时生效（D2c）。 */
  readonly promptAutonomousTools?: boolean;
}

/** commander 解析后的原始自主审批开关（`--yes` / `--allow-tools` / `--ask-tools`）。 */
export interface AutonomousToolFlags {
  readonly yes?: boolean;
  readonly allowTools?: boolean;
  readonly askTools?: boolean;
}

/**
 * 把 `--yes` / `--allow-tools` / `--ask-tools` 映射为 runner 的自主审批策略选项。
 *
 * 优先级：显式放行（`--yes` 或 `--allow-tools`）恒胜出；两者都未给出时才考虑 `--ask-tools`
 * 升级为人工提示。返回 `{}` 表示不改写默认策略（subagent 默认放行；headless 无审批通道时拒绝）。
 */
export function resolveAutonomousToolOptions(
  flags: AutonomousToolFlags | undefined,
): Pick<CreateCliDependenciesOptions, 'allowAutonomousTools' | 'promptAutonomousTools'> {
  if (flags?.yes === true || flags?.allowTools === true) {
    return { allowAutonomousTools: true };
  }

  if (flags?.askTools === true) {
    return { promptAutonomousTools: true };
  }

  return {};
}

export interface InteractiveCliSessionOptions {
  readonly prompt?: string;
  readonly readLine?: (prompt: string) => Promise<string>;
  readonly write?: (text: string) => void;
  readonly isInteractive?: boolean;
}

export interface DesktopDialogLaunchOptions {
  readonly cwd?: string;
  readonly electronBinary?: string;
  readonly spawnImpl?: typeof spawn;
  readonly write?: (text: string) => void;
}

export interface CliStartupSetupResult {
  readonly performed: boolean;
  readonly configured: boolean;
  readonly config: AppConfig;
  readonly errorMessage?: string;
}

interface CliStartupSetupOptions extends Pick<GitHubCopilotDeviceFlowDependencies, 'credentialStore'> {
  readonly openUrl?: (url: string) => Promise<void>;
  readonly reportProgress?: (update: { title: string; message: string }) => void;
}

export async function runInteractiveCliSession(
  cli: CliDependencies,
  options: InteractiveCliSessionOptions = {},
): Promise<void> {
  const write = options.write ?? ((text: string) => {
    process.stdout.write(text);
  });
  const interactive = options.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const lineReader = options.readLine
    ? { readLine: options.readLine, close: () => {} }
    : createTerminalLineReader();

  write('Pueblo CLI foundation ready\n');

  if (!interactive) {
    lineReader.close();
    return;
  }

  write('Enter /help for commands, type a slash command or plain-text task, or use /exit to quit.\n');
  cli.setToolApprovalHandler(async (request) => promptForToolApproval(request, lineReader.readLine, write));
  let availableNextStepActions: ActionSuggestion[] = [];

  // Start any configured external channels (feishu long-connection, etc.)
  try {
    const channelConfig = await loadChannelsConfig();
    await cli.channelService.start(channelConfig.channels);
  } catch (err) {
    write(`[channel] startup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }

  try {
    const submitInputAndRender = async (text: string) => {
      try {
        const result = await cli.submitInput(text);
        availableNextStepActions = result.actions ?? [];
        write(formatCommandResult(result, { interactiveActionSelection: true }));
      } catch (error) {
        if (isTaskCancellationError(error)) {
          write(formatCommandResult(successResult('TASK_CANCELLED', 'Task cancelled. Partial output was saved when available.')));
          availableNextStepActions = [];
          return;
        }
        throw error;
      }
    };

    while (true) {
      const input = await lineReader.readLine(options.prompt ?? INTERACTIVE_PROMPT);
      const trimmedInput = input.trim();

      if (!trimmedInput) {
        continue;
      }

      if (INTERACTIVE_EXIT_COMMANDS.has(trimmedInput)) {
        write('Exiting Pueblo CLI.\n');
        return;
      }

      const selectedNextStepActionIndex = parseInteractiveNextStepActionIndex(trimmedInput);
      if (selectedNextStepActionIndex !== null && availableNextStepActions.length > 0) {
        const selectedNextStepAction = availableNextStepActions[selectedNextStepActionIndex];
        if (!selectedNextStepAction) {
          write(`No suggested next step matches ${trimmedInput}.\n`);
          continue;
        }

        await submitInputAndRender(selectedNextStepAction.prompt);
        continue;
      }

      await submitInputAndRender(trimmedInput);
    }
  } finally {
    cli.setToolApprovalHandler(null);
    lineReader.close();
  }
}

export async function launchDesktopDialog(
  config: AppConfig,
  options: DesktopDialogLaunchOptions = {},
): Promise<void> {
  if (!config.desktopWindow.enabled) {
    return;
  }

  const write = options.write ?? ((text: string) => {
    process.stdout.write(text);
  });
  const launchWorkspace = path.resolve(options.cwd ?? process.cwd());
  const projectRoot = resolveProjectRoot(launchWorkspace);
  const electronBinary = options.electronBinary ?? resolveElectronBinary();
  const spawnImpl = options.spawnImpl ?? spawn;
  const child = spawnImpl(electronBinary, [projectRoot, `--desktop-workspace=${launchWorkspace}`], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });

  child.unref();
  write('Opening Pueblo desktop dialog...\n');
}

export async function maybeRunCliStartupSetup(
  config: AppConfig,
  options: CliStartupSetupOptions = {},
): Promise<CliStartupSetupResult> {
  if (!shouldRunGitHubCopilotCliSetup(config)) {
    return {
      performed: false,
      configured: true,
      config,
      errorMessage: undefined,
    };
  }

  process.stdout.write('GitHub Copilot is not configured for CLI use. Starting device login flow...\n');

  try {
    const deviceCode = await requestGitHubDeviceCode(config);
    await openVerificationUrl(deviceCode.verification_uri, options.openUrl);
    options.reportProgress?.({
      title: 'GitHub Device Login',
      message: `Open ${deviceCode.verification_uri} and enter code: ${deviceCode.user_code}`,
    });
    process.stdout.write(`Open ${deviceCode.verification_uri} and enter code: ${deviceCode.user_code}\n`);
    process.stdout.write('Waiting for GitHub authorization...\n');

    const token = await pollGitHubDeviceAccessToken(config, deviceCode);
    persistGitHubCopilotDeviceAuth(config, token.accessToken, { credentialStore: options.credentialStore });
    const nextConfig = loadAppConfig();

    process.stdout.write('GitHub Copilot authentication saved for future CLI and desktop sessions\n');

    return {
      performed: true,
      configured: true,
      config: nextConfig,
      errorMessage: undefined,
    };
  } catch (error) {
    process.stdout.write(formatCommandResult(formatError(error)));

    return {
      performed: true,
      configured: false,
      config,
      errorMessage: error instanceof Error ? error.message : 'GitHub Copilot login failed.',
    };
  }
}

async function openVerificationUrl(
  verificationUrl: string,
  openUrl: ((url: string) => Promise<void>) | undefined,
): Promise<void> {
  const open = openUrl ?? defaultOpenUrl;

  try {
    await open(verificationUrl);
  } catch {
    // Manual fallback remains available via the printed verification URL.
  }
}

async function defaultOpenUrl(url: string): Promise<void> {
  const child = process.platform === 'win32'
    ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true })
    : process.platform === 'darwin'
      ? spawn('open', [url], { detached: true, stdio: 'ignore' })
      : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });

  child.unref();
}

export function createCliDependencies(
  config: AppConfig = loadAppConfig(),
  options: CreateCliDependenciesOptions = {},
): CliDependencies {
  let currentConfig = config;
  let progressReporter: ((update: { title: string; message: string }) => void) | null = null;
  let toolApprovalHandler: ToolApprovalHandler | null = null;
  let toolApprovalBatchHandler: ToolApprovalBatchHandler | null = null;
  let fileReviewHandler: EditReviewHandler | null = null;
  const credentialStore = options.credentialStore ?? createDefaultCredentialStore();
  const database = createSqliteDatabase({ dbPath: config.databasePath });
  const dispatcher = new CommandDispatcher();
  const selectionState = createCommandSelectionState();
  // 原则 1：channel(IM) 输入不得抢占 CLI runtime。计数在任一 CLI 侧任务执行期间 >0。
  let runtimeActiveTurns = 0;
  const githubCopilotAuth = resolveGitHubCopilotAuth(currentConfig, { credentialStore });
  const deepSeekAuth = resolveDeepSeekAuth(currentConfig, { credentialStore });
  const providerRegistry = createConfiguredProviderRegistry(currentConfig, { credentialStore });
  const inputAbortSignalContext = new AsyncLocalStorage<AbortSignal | undefined>();
  // Ambient abort handle for the channel `/stop` command: a channel host can
  // only cancel a turn it owns, so we track the controller of the in-flight one.
  let activeTurnAbort: AbortController | null = null;

  verifyPersistence(database, currentConfig.databasePath);

  const modelService = new ModelService(providerRegistry);
  const taskRepository = new AgentTaskRepository({ connection: database.connection });
  const promptRepository = new PromptRepository({ connection: database.connection });
  const memoryRepository = new MemoryRepository({ connection: database.connection });
  const agentInstanceRepository = new AgentInstanceRepository({ connection: database.connection });
  const cliProjectRoot = resolveProjectRoot(__dirname);
  const puebloWorkingDirectory = path.resolve(options.puebloWorkingDirectory ?? process.cwd());
  const promptService = new PromptService(promptRepository);
  const memoryService = new MemoryService(memoryRepository, currentConfig.memory);
  const memoryQueries = new MemoryQueries(memoryRepository);
  const memoRecallTool = new MemoRecallTool(memoryQueries);
  // 桌面页签 runtime（deferAgentSelection）是独立 CLI 会话，其 workspace 归 agent-instance 所有，
  // 因此不读取也不写入全局 memory workspace，避免各页签互相污染（曾导致新页签复用首标签页 workspace）。
  const isPerTabRuntime = options.deferAgentSelection === true;
  let currentWorkspace = options.initialWorkspace
    ? resolveWorkspaceDirectory(options.initialWorkspace)
    : isPerTabRuntime
      ? resolveWorkspaceDirectory(process.cwd())
      : initializeWorkspacePath(memoryService, process.cwd());
  // 页签在尚无 activeAgentInstance 时执行 set workspace，先暂存，待 startAgentSession 写回 agent-instance。
  let requestedWorkspaceRoot: string | null = null;
  if (options.initialWorkspace && !isPerTabRuntime) {
    memoryService.setWorkspacePath(currentWorkspace);
  }
  const agentInstanceService = new AgentInstanceService(agentInstanceRepository, new AgentTemplateLoader(cliProjectRoot));
  const pepeResultService = new PepeResultService(memoryService, currentConfig.pepe);
  const toolInvocationRepository = new ToolInvocationRepository({ connection: database.connection });
  const toolService = new ToolService({
    repository: toolInvocationRepository,
    cwd: () => currentWorkspace,
    resolveEditReviewHandler: () => fileReviewHandler,
    editShadowRoot: () => path.resolve(currentWorkspace, '.pueblo', 'shadow-edits'),
    memoRecallTool,
    mcpClientManager: options.mcpClientManager,
  });
  const workflowRepository = new WorkflowRepository({ connection: database.connection });
  const workflowRegistry = new WorkflowRegistry([
    {
      type: PUEBLO_PLAN_WORKFLOW_TYPE,
      description: 'Structured multi-round execution workflow for complex tasks.',
    },
  ]);
  const workflowPlanStore = new WorkflowPlanStore(currentConfig);
  const workflowExporter = new WorkflowExporter();
  const workflowService = new WorkflowService({
    repository: workflowRepository,
    registry: workflowRegistry,
    planStore: workflowPlanStore,
    exporter: workflowExporter,
    getConfig: () => currentConfig,
  });
  const workflowRouter = new WorkflowRouter(currentConfig, workflowRegistry, {
    hasWorkflowCommand: () => dispatcher.hasCommand('/workflow'),
  });
  const createWorkflowSupervisor = (resolvedConfig: AppConfig) => new WorkflowSupervisor({
    config: resolvedConfig,
    workflowService,
  });
  let workflowSupervisor = createWorkflowSupervisor(currentConfig);
  workflowSupervisor.start();
  const sessionRepository = new SessionRepository({ connection: database.connection });
  const taskRunner = new AgentTaskRunner(providerRegistry, taskRepository, toolService, sessionRepository, {
    requestToolApproval: async (request) => toolApprovalHandler?.(request) ?? 'deny',
    requestToolApprovalBatch: async (requests) => {
      if (toolApprovalBatchHandler) {
        return toolApprovalBatchHandler(requests);
      }

      return Promise.all(requests.map(async (request) => toolApprovalHandler?.(request) ?? 'deny'));
    },
    reportProgress: (message) => {
      progressReporter?.({
        title: 'Agent Activity',
        message,
      });
    },
    reportRequestMetrics: (metrics) => {
      lastProviderRequestMetrics = {
        ...metrics,
        roleCounts: { ...metrics.roleCounts },
      };
    },
    reportAssistantDelta: (text) => {
      progressReporter?.({
        title: 'Assistant Draft',
        message: text,
      });
    },
  });

  // 自主场景（subagent / amber）审批策略：不再依赖 turn-scoped runner 的硬编码 allow-once。
  // D2(c)/D3：amber 恒放行（无人值守流水线）；subagent 默认放行，可升级为人工提示，
  //           无审批通道（headless）时拒绝；/fast、/set isAllowALL=true 或 --yes/--allow-tools 时强制放行。
  // F5：headless（无交互审批通道）下 subagent 工具会被 deny（D3 语义）。
  // 该策略本身保留，但绝不能静默失败——首次触发时向 stderr 打一条可操作的警告。
  let autonomousApprovalDenyWarned = false;

  const createAutonomousApproval = (origin: ToolApprovalOrigin): ToolApprovalHandler =>
    async (request) => {
      if (origin === 'amber') {
        return 'allow-once';
      }
      if (taskRunner.getAllowAll() || options.allowAutonomousTools === true) {
        return 'allow-once';
      }
      if (options.promptAutonomousTools === true && toolApprovalHandler) {
        return toolApprovalHandler(request);
      }
      if (toolApprovalHandler) {
        return 'allow-once';
      }
      if (!autonomousApprovalDenyWarned) {
        autonomousApprovalDenyWarned = true;
        process.stderr.write(
          '[pueblo] subagent 工具调用被拒绝：当前环境无交互审批通道（headless）。' +
            '如需在无人值守下放行，请以 --yes / --allow-tools 启动（或运行时 /set isAllowALL=true）。\n',
        );
      }
      return 'deny';
    };

  const createAutonomousRunner = (origin: 'subagent' | 'amber'): AgentTaskRunner =>
    new AgentTaskRunner(providerRegistry, taskRepository, toolService, sessionRepository, {
      autonomousToolApproval: createAutonomousApproval(origin),
      origin,
      reportProgress: (message) => {
        progressReporter?.({
          title: 'Agent Activity',
          message,
        });
      },
      reportRequestMetrics: (metrics) => {
        lastProviderRequestMetrics = {
          ...metrics,
          roleCounts: { ...metrics.roleCounts },
        };
      },
      reportAssistantDelta: (text) => {
        progressReporter?.({
          title: 'Assistant Draft',
          message: text,
        });
      },
    });

  // 承载自主策略的 runner 实例：主 runner 保持不动，subagent 与 amber 各自归因。
  const subAgentRunner = createAutonomousRunner('subagent');
  const amberRunner = createAutonomousRunner('amber');

  // Register sub-agent tools (spawn_subagent / check_subagent) so the main
  // agent's LLM loop can delegate background work to child CamelAgents.
  // Provider / model / session are resolved lazily at spawn time to follow the
  // current runtime selection (mirrors runTask's resolution semantics).
  const resolveSubAgentProviderId = (): string | null =>
    selectionState.providerId ?? currentConfig.defaultProviderId;
  const resolveSubAgentModelId = (): string | null => {
    const explicitModelId = selectionState.modelId;
    if (explicitModelId) return explicitModelId;
    const provider = currentConfig.providers.find(p => p.providerId === resolveSubAgentProviderId());
    return provider?.defaultModelId ?? null;
  };
  const requireSelection = (label: string, value: string | null | undefined): string => {
    if (!value) {
      throw new Error(
        `No ${label} selected. Use /model to choose a provider and model before spawning subagents.`,
      );
    }
    return value;
  };
  const resolveSubAgentSessionId = (): string =>
    selectionState.sessionId ?? currentConfig.defaultSessionId ?? 'default';
  // R1：subagent 运行态的 deny 只存在于 SubAgentService，这里汇总到进程级注册表，
  // 再由 `readSessionTaskStatus` 折进 `/status` 投影（不持久化到 AgentTask）。
  const subagentDenialRegistry = new SubAgentDenialRegistry();
  registerSubAgentTools(toolService, {
    sessionId: resolveSubAgentSessionId,
    providerId: () => requireSelection('provider', resolveSubAgentProviderId()),
    modelId: () => requireSelection('model', resolveSubAgentModelId()),
    executeTurnFn: subAgentRunner.executeTurn.bind(subAgentRunner),
    onStatusUpdate: (_taskId, _status, extra) => {
      if (extra?.deniedTools && extra.deniedTools.length > 0) {
        subagentDenialRegistry.record(resolveSubAgentSessionId(), extra.deniedTools);
      }
    },
  });

  const sessionService = new SessionService(sessionRepository, memoryService);
  const turnIndexers = new Map<string, TurnIndexer>();
  const createPepeSupervisor = (resolvedConfig: AppConfig) => new PepeSupervisor({
    appConfig: resolvedConfig,
    config: resolvedConfig.pepe,
    memoryService,
    sessionService,
    agentInstanceService,
    resultService: pepeResultService,
    workerFactory: options.pepeWorkerFactory,
  });
  let pepeSupervisor = createPepeSupervisor(currentConfig);
  const createContextResolver = (resolvedConfig: AppConfig) => new ContextResolver({
    config: resolvedConfig,
    sessionService,
    promptService,
    memoryService,
    agentInstanceService,
    providerRegistry,
    pepeResultService,
    taskRepository,
    workflowService,
    resolveBackgroundSummaryStatus: (sessionId) => pepeSupervisor.getBackgroundSummaryStatus(sessionId),
  });
  let contextResolver = createContextResolver(currentConfig);
  let lastModelMessageCount = 0;
  let lastModelMessageCharCount = 0;
  let lastProviderRequestMetrics: ProviderRequestMetrics | null = null;
  let activeAgentInstanceId: string | null = null;
  let activeAgentProfileId: string | null = options.deferAgentSelection ? null : (currentConfig.defaultAgentProfileId ?? 'code-master');

  function refreshRuntimeConfig(nextConfig: AppConfig): void {
    currentConfig = nextConfig;
    pepeSupervisor.stopAll();
    pepeSupervisor = createPepeSupervisor(nextConfig);
    contextResolver = createContextResolver(nextConfig);
    workflowSupervisor.stop();
    workflowSupervisor = createWorkflowSupervisor(nextConfig);
    workflowSupervisor.start();
  }

  const runTask = async (
    goal: string,
    inputContextSummary: string,
    userInputOverride?: string | null,
    uploadedAttachments: InputAttachmentManifest[] = [],
    skillId?: string | null,
    sessionId?: string | null,
  ) => {
    const trimmedGoal = goal.trim();
    const normalizedUserInput = userInputOverride?.trim() || trimmedGoal;
    const submitAbortSignal = inputAbortSignalContext.getStore();
    lastProviderRequestMetrics = null;

    if (!trimmedGoal) {
      return failureResult('TASK_GOAL_REQUIRED', 'Task goal is required', ['Provide a task goal and retry.']);
    }

    // Guard against short/vague user inputs: when the goal is very brief,
    // inject clarification instructions so the LLM asks clarifying questions
    // rather than making assumptions or degrading into a generic response.
    // guarded goal will be validated after providerId/modelId are resolved

    const resolvedContext = await contextResolver.resolve({
      activeSessionId: sessionId ?? selectionState.sessionId ?? currentConfig.defaultSessionId,
      explicitProviderId: selectionState.providerId,
      explicitModelId: selectionState.modelId,
      pendingUserInput: normalizedUserInput,
      uploadedAttachments,
      skillId,
      puebloWorkingDirectory,
      cwd: currentWorkspace,
      workspace: currentWorkspace,
    });
    const providerId = resolvedContext.taskContext.providerId;
    const modelId = resolvedContext.taskContext.selectedModelId;

    if (!providerId || !modelId) {
      return failureResult('MODEL_SELECTION_REQUIRED', 'Select a provider model before running a task', [
        'Use /model to choose a provider and model.',
      ]);
    }
    /*
    // LLM-based goal clarity check: validate the goal is not too vague
    const callModel: CallModelFn = async (_modelId: string, prompt: string) => {
      const result = await taskRunner.run({
        goal: prompt,
        sessionId: null,
        providerId,
        modelId: _modelId,
        inputContextSummary: 'pre-flight goal validation',
      });
      return result.outputSummary ?? '';
    };
    const guardResult = await guardVagueGoal(trimmedGoal, modelId, callModel);
    if (!guardResult.ok) {
      return failureResult('VALIDATION_FAILED', `Goal validation failed: ${guardResult.message}`, []);
    }
    if (!guardResult.data!.valid) {
      return failureResult('VAGUE_GOAL', `Goal is too vague: ${guardResult.data!.reason}`, ['Please provide a more specific task goal.']);
    }
    */
    sessionId = sessionId ?? resolvedContext.taskContext.sessionId;
    if (!sessionId) {
      const session = sessionService.createSession(createSessionTitle(trimmedGoal), modelId, ensureAgentInstance());
      sessionId = session.id;
      syncSelectionFromSession(sessionId);
    }

    // Initialize TurnIndexer for this session (persists across multiple runTask calls)
    let turnIndexer = turnIndexers.get(sessionId);
    if (!turnIndexer) {
      // Load existing session's messages to let TurnIndexer compute starting turn number,
      // avoiding turnId collision across CLI restarts.
      const existingSession = sessionService.getSession(sessionId);
      turnIndexer = new TurnIndexer(sessionId, {
        existingMessages: existingSession?.messageHistory ?? [],
      });
      turnIndexers.set(sessionId, turnIndexer);
    }

    const executionContext = await contextResolver.resolve({
      activeSessionId: sessionId,
      explicitProviderId: selectionState.providerId,
      explicitModelId: selectionState.modelId,
      pendingUserInput: normalizedUserInput,
      uploadedAttachments,
      skillId,
      puebloWorkingDirectory,
      cwd: currentWorkspace,
      workspace: currentWorkspace,
      commitMaterials: true,
    });

    pepeSupervisor.recordInput(sessionId, normalizedUserInput);

    // Signal end of previous turn and start a new turn for this user message
    turnIndexer.signalTurnEnd();
    const currentTurnId = turnIndexer.currentTurnId;

    sessionService.addUserMessage(sessionId, normalizedUserInput, null, currentTurnId);

    try {
      const task = await taskRunner.run({
        goal: trimmedGoal,
        sessionId,
        providerId,
        modelId,
        inputContextSummary: JSON.stringify({
          trigger: inputContextSummary,
          workspace: currentWorkspace,
          uploadedAttachmentIds: uploadedAttachments.map((attachment) => attachment.attachmentId),
          contextCount: executionContext.taskContext.contextCount,
          puebloProfilePath: executionContext.taskContext.puebloProfile.loadedFromPath,
          selectedPromptIds: executionContext.taskContext.selectedPromptIds,
          selectedMemoryIds: executionContext.taskContext.selectedMemoryIds,
        }),
        taskContext: executionContext.taskContext,
        prompts: executionContext.taskContext.prompts,
        memoryIds: executionContext.taskContext.resultItems.map((item) => item.memoryId),
        uploadedAttachments,
        signal: submitAbortSignal,
      });

      //const _postId = perfStart(`[cli:runTask] post-processing sessionId=${sessionId}`);
      const outputPayload = extractTaskOutputSummaryPayload(task.outputSummary);
      if (SHOULD_LOG_TASK_OUTPUT_DEBUG) {
        perfLog('DEBUG-outputSummary-raw', 0,
          JSON.stringify({ hasOutputSummary: !!task.outputSummary, rawType: typeof task.outputSummary }));
        perfLog('DEBUG-outputSummary-content', 0,
          task.outputSummary?.substring(0, 3000) ?? '(undefined)');
        perfLog('DEBUG-outputPayload-parsed', 0,
          JSON.stringify({ hasPayload: !!outputPayload, next_step_actions: outputPayload?.next_step_actions }));
      }
      const nextStepActions: ActionSuggestion[] | undefined = outputPayload?.next_step_actions
        ? [...outputPayload.next_step_actions]
        : undefined;
      if (SHOULD_LOG_TASK_OUTPUT_DEBUG) {
        perfLog('DEBUG-nextStepActions-mapped', 0,
          JSON.stringify({ count: nextStepActions?.length ?? 0, actions: nextStepActions }));
      }
      const messageTraceTotals = summarizeModelMessageTrace(outputPayload?.modelMessageTrace);
      lastModelMessageCount = messageTraceTotals.messageCount;
      lastModelMessageCharCount = messageTraceTotals.messageCharCount;
      lastProviderRequestMetrics = outputPayload?.providerRequestMetrics ?? lastProviderRequestMetrics;
      sessionService.addProviderUsage(sessionId, outputPayload?.providerUsage);

      for (const toolResult of outputPayload?.toolResults ?? []) {
        sessionService.addToolMessage(sessionId, toolResult.toolName, `${toolResult.status}: ${toolResult.summary}`, task.id, currentTurnId);
      }

      const assistantOutput = extractTaskOutputSummaryText(task.outputSummary);
      if (assistantOutput) {
        sessionService.addAssistantMessage(sessionId, assistantOutput, task.id, currentTurnId);
      }

      const turnMemory = memoryService.createConversationTurnMemory({
        sessionId,
        turnNumber: turnIndexer.turnNumber,
        userInput: normalizedUserInput,
        assistantOutput: assistantOutput ?? 'No assistant output recorded.',
        turnId: currentTurnId,
      });
      addTaskMemoriesToSession({
        sessionId,
        turnMemory,
        memoryService,
        sessionService,
      });
      pepeSupervisor.flushSession(sessionId).catch(err => {
          perfLog(`flushSession-error-${sessionId}`, 0, (err as Error).message);
      });

      if (assistantOutput) {
        const workflowProgress = advanceWorkflowAfterTaskCompletion(sessionId, assistantOutput ?? null);
        return successResult('TASK_COMPLETED', 'Agent task completed', workflowProgress ? {
          ...task,
          workflow: workflowProgress,
        } : task, nextStepActions);
      }

      workflowSupervisor.observeTaskOutcome(sessionId, { kind: 'success', hasAssistantOutput: false });
      return successResult('TASK_COMPLETED', 'Agent task completed (no assistant output recorded)', task, nextStepActions);
    } catch (error) {
      if (isTaskCancellationError(error)) {
        const persistedTasks = taskRepository.listBySession(sessionId);
        const latestTask = persistedTasks[persistedTasks.length - 1] ?? null;
        const latestPayload = extractTaskOutputSummaryPayload(latestTask?.outputSummary);
        const assistantOutput = extractTaskOutputSummaryText(latestTask?.outputSummary)
          ?? 'Task cancelled before any assistant output was available.';

        sessionService.addProviderUsage(sessionId, latestPayload?.providerUsage);
        lastProviderRequestMetrics = latestPayload?.providerRequestMetrics ?? lastProviderRequestMetrics;

        if (assistantOutput.trim()) {
          sessionService.addAssistantMessage(sessionId, assistantOutput, latestTask?.id ?? null, currentTurnId);
        }

        const turnMemory = memoryService.createConversationTurnMemory({
          sessionId,
          turnNumber: turnIndexer.turnNumber,
          userInput: normalizedUserInput,
          assistantOutput,
          turnId: currentTurnId,
        });
        addTaskMemoriesToSession({
          sessionId,
          turnMemory,
          memoryService,
          sessionService,
        });
        pepeSupervisor.flushSession(sessionId).catch(err => {
            perfLog(`flushSession-error-${sessionId}`, 0, (err as Error).message);
        });

        workflowSupervisor.observeTaskOutcome(sessionId, { kind: 'cancelled', reason: 'Task cancelled by user.' });

        return successResult('TASK_CANCELLED', 'Task cancelled. Partial output has been saved.', latestPayload ? {
          ...latestPayload,
          outputSummary: assistantOutput,
        } : {
          outputSummary: assistantOutput,
        });
      }

      const accumulateLatestTaskProviderUsage = () => {
        const persistedTasks = taskRepository.listBySession(sessionId);
        const latestTask = persistedTasks[persistedTasks.length - 1] ?? null;
        const latestPayload = extractTaskOutputSummaryPayload(latestTask?.outputSummary);
        sessionService.addProviderUsage(sessionId, latestPayload?.providerUsage);

        return latestPayload;
      };

      if (error instanceof ProviderError) {
        const latestPayload = accumulateLatestTaskProviderUsage();
        workflowSupervisor.observeTaskOutcome(sessionId, {
          kind: 'failed',
          reason: error.message,
        });
        sessionService.addAssistantMessage(sessionId, `Task failed: ${error.message}`, currentTurnId);
        const turnMemory = memoryService.createConversationTurnMemory({
          sessionId,
          turnNumber: turnIndexer.turnNumber,
          userInput: normalizedUserInput,
          assistantOutput: `Task failed: ${error.message}`,
          turnId: currentTurnId,
        });
        addTaskMemoriesToSession({
          sessionId,
          turnMemory,
          memoryService,
          sessionService,
        });
        pepeSupervisor.flushSession(sessionId).catch(err => {
            perfLog(`flushSession-error-${sessionId}`, 0, (err as Error).message);
        });
        return failureResult('TASK_RUN_FAILED', error.message, [
          'Use /model to review the active provider configuration.',
          'Use /provider-config github-copilot login when GitHub Copilot credentials are missing.',
          'Use /provider-config deepseek set-key <apiKey> [defaultModelId] [baseUrl] to configure DeepSeek access.',
        ]);
      }

      workflowSupervisor.observeTaskOutcome(sessionId, {
        kind: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });

      accumulateLatestTaskProviderUsage();

      throw error;
    }
  };

  const startWorkflow = async (
    goal: string,
    workflowType: WorkflowType = PUEBLO_PLAN_WORKFLOW_TYPE,
    routeReason: string = 'explicit',
    uploadedAttachments: InputAttachmentManifest[] = [],
  ) => {
    const trimmedGoal = goal.trim();

    if (!trimmedGoal) {
      return failureResult('WORKFLOW_GOAL_REQUIRED', 'Workflow goal is required', [
        'Use /workflow <goal> or provide a workflow-oriented task description.',
      ]);
    }

    let sessionId = selectionState.sessionId;
    if (!sessionId) {
      const session = sessionService.createSession(createSessionTitle(trimmedGoal), selectionState.modelId, ensureAgentInstance());
      sessionId = session.id;
      syncSelectionFromSession(sessionId);
    }

    const workflow = workflowService.startWorkflow({
      type: workflowType,
      goal: trimmedGoal,
      sessionId,
      agentInstanceId: ensureAgentInstance(),
      targetDirectory: currentWorkspace,
      initialStatus: 'planning',
    });
    const planOutline = createInitialPuebloPlanOutline({ goal: trimmedGoal });
    const planDocument = createInitialPuebloPlanDocument({
      workflow,
      routeReason,
      sessionId,
      outline: planOutline,
    });
    const nextRound = selectNextTodoRound(planDocument);
    const hydratedPlanDocument = nextRound ? applyTodoRound(planDocument, nextRound) : planDocument;
    const planMarkdown = renderPuebloPlanMarkdown(hydratedPlanDocument);
    workflowPlanStore.writePlan(workflow.runtimePlanPath, planMarkdown);

    const planMemory = memoryService.createWorkflowPlanMemory({
      workflow,
      sessionId,
    });
    const todoTasks = nextRound
      ? hydratedPlanDocument.tasks.filter((task) => nextRound.taskIds.includes(task.id))
      : [];
    const todoMemory = nextRound
      ? memoryService.createWorkflowTodoMemory({
        workflow,
        sessionId,
        round: nextRound,
        tasks: todoTasks,
      })
      : null;
    reconcileSessionWorkingMemories({
      sessionId,
      incomingMemoryIds: [planMemory.id, todoMemory?.id ?? null],
      memoryService,
      sessionService,
    });
    workflowService.saveWorkflow({
      ...workflow,
      status: nextRound ? 'round-active' : 'planning',
      activePlanMemoryId: planMemory.id,
      activeTodoMemoryId: todoMemory?.id ?? null,
      activeRoundNumber: nextRound?.roundNumber ?? null,
      updatedAt: new Date().toISOString(),
    });

    const workflowStartData = {
      workflowId: workflow.id,
      workflowType: workflow.type,
      sessionId,
      runtimePlanPath: workflow.runtimePlanPath,
      deliverablePlanPath: workflow.deliverablePlanPath,
      planMemoryId: planMemory.id,
      todoMemoryId: todoMemory?.id ?? null,
      activeRoundNumber: nextRound?.roundNumber ?? null,
      routeReason,
    };

    if (routeReason !== 'explicit') {
      const continuationResult = await continueActiveWorkflow(trimmedGoal, `Workflow handoff (${routeReason})`, uploadedAttachments);
      return mergeWorkflowResult(continuationResult, workflowStartData);
    }

    return successResult('WORKFLOW_STARTED', 'Workflow started', workflowStartData);
  };

  const getActiveWorkflowSessionId = () => selectionState.sessionId ?? currentConfig.defaultSessionId;

  const listSelectedWorkflowMemories = (sessionId: string): MemoryRecord[] => {
    const session = sessionService.getSession(sessionId);
    if (!session) {
      return [];
    }

    return memoryService.resolveMemorySelection(session.selectedMemoryIds)
      .filter((memory) => memory.tags.includes('workflow'));
  };

  const listSessionWorkflowMemories = (sessionId: string): MemoryRecord[] => {
    return memoryService.listSessionMemories(sessionId)
      .filter((memory) => memory.tags.includes('workflow'));
  };

  const extractWorkflowIdFromMemory = (memory: MemoryRecord): string | null => {
    const workflowIdLine = memory.content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith('workflowId:'));

    if (!workflowIdLine) {
      return null;
    }

    const workflowId = workflowIdLine.slice('workflowId:'.length).trim();
    return workflowId.length > 0 ? workflowId : null;
  };

  const isActiveWorkflowStatus = (status: WorkflowInstance['status']) => {
    return ['idle', 'drafting', 'assessing', 'planning', 'round-active', 'round-review'].includes(status);
  };

  const clearSelectedWorkflowMemories = (sessionId: string, memories: MemoryRecord[]) => {
    for (const memory of memories) {
      sessionService.removeSelectedMemory(sessionId, memory.id);
    }
  };

  const clearStaleWorkflowMemories = (workflowId?: string | null) => {
    const sessionId = getActiveWorkflowSessionId();
    if (!sessionId) {
      return failureResult('NO_ACTIVE_SESSION', 'No active session is available.', [
        'Select or create a session before clearing stale workflow state.',
      ]);
    }

    const requestedWorkflowId = workflowId?.trim() || null;
    const activeWorkflow = workflowService.getActiveWorkflowForSession(sessionId);
    if (activeWorkflow && (!requestedWorkflowId || activeWorkflow.id === requestedWorkflowId)) {
      return failureResult('WORKFLOW_STILL_ACTIVE', 'The workflow is still active.', [
        'Use /workflow-cancel to stop the active workflow first.',
      ]);
    }

    const staleWorkflowMemories = (requestedWorkflowId
      ? listSessionWorkflowMemories(sessionId).filter((memory) => extractWorkflowIdFromMemory(memory) === requestedWorkflowId)
      : listSelectedWorkflowMemories(sessionId)
    ).filter((memory) => memory.status === 'active');

    if (staleWorkflowMemories.length === 0) {
      return failureResult('NO_STALE_WORKFLOW_MEMORIES', 'No stale workflow memories matched the current request.', [
        requestedWorkflowId
          ? `No workflow memories were found for workflow ${requestedWorkflowId}.`
          : 'Select stale workflow memories first or pass a workflow id.',
      ]);
    }

    const expiredMemories = memoryService.expireMemories(staleWorkflowMemories.map((memory) => memory.id));
    clearSelectedWorkflowMemories(sessionId, staleWorkflowMemories);

    return successResult('WORKFLOW_STALE_CLEARED', 'Stale workflow memories cleared', {
      sessionId,
      workflowId: requestedWorkflowId,
      clearedMemoryIds: expiredMemories.map((memory) => memory.id),
      clearedCount: expiredMemories.length,
    });
  };

  const resolveActiveWorkflowState = (sessionId: string) => {
    const activeWorkflow = workflowService.getActiveWorkflowForSession(sessionId);
    if (activeWorkflow) {
      return {
        workflow: activeWorkflow,
        recovered: false,
        staleWorkflowMemoryIds: [] as string[],
      };
    }

    const selectedWorkflowMemories = listSelectedWorkflowMemories(sessionId);
    if (selectedWorkflowMemories.length === 0) {
      return {
        workflow: null,
        recovered: false,
        staleWorkflowMemoryIds: [] as string[],
      };
    }

    const candidateWorkflowIds = [...new Set(selectedWorkflowMemories
      .map((memory) => extractWorkflowIdFromMemory(memory))
      .filter((workflowId): workflowId is string => Boolean(workflowId)))];

    for (const workflowId of candidateWorkflowIds) {
      const recoveredWorkflow = workflowService.recoverWorkflowFromRuntimePlan(workflowId)?.workflow
        ?? workflowService.getWorkflow(workflowId);

      if (!recoveredWorkflow || recoveredWorkflow.sessionId !== sessionId) {
        continue;
      }

      if (isActiveWorkflowStatus(recoveredWorkflow.status)) {
        return {
          workflow: recoveredWorkflow,
          recovered: true,
          staleWorkflowMemoryIds: [] as string[],
        };
      }
    }

    clearSelectedWorkflowMemories(sessionId, selectedWorkflowMemories);

    return {
      workflow: null,
      recovered: false,
      staleWorkflowMemoryIds: selectedWorkflowMemories.map((memory) => memory.id),
    };
  };

  const buildNoActiveWorkflowResult = (staleWorkflowMemoryIds: string[] = []) => {
    if (staleWorkflowMemoryIds.length > 0) {
      return failureResult(
        'WORKFLOW_CONTEXT_STALE',
        'No active workflow is available. Stale workflow memories were cleared from the current session.',
        [
          'Start a new /workflow <goal> to continue work.',
          'Inspect the latest runtime or deliverable plan if you expected an active workflow.',
        ],
      );
    }

    return failureResult('NO_ACTIVE_WORKFLOW', 'No active workflow is available for the current session.', [
      'Use /workflow <goal> to start a workflow first.',
    ]);
  };

  const getActiveWorkflow = () => {
    const sessionId = getActiveWorkflowSessionId();
    return sessionId ? resolveActiveWorkflowState(sessionId).workflow : null;
  };

  const buildActiveWorkflowContinuationGoal = (workflow: WorkflowInstance, userInput?: string | null) => {
    const request = userInput?.trim();
    return [
      'Continue the active workflow instead of creating or switching to another plan.',
      `Active workflow goal: ${workflow.goal}`,
      workflow.activeRoundNumber !== null ? `Active round: ${workflow.activeRoundNumber}` : null,
      'User request:',
      request && request.length > 0 ? request : 'Continue the current todo round and report progress.',
    ].filter((line): line is string => Boolean(line)).join('\n');
  };

  const continueActiveWorkflow = async (
    userInput?: string | null,
    trigger = 'Active workflow continuation',
    uploadedAttachments: InputAttachmentManifest[] = [],
  ) => {
    const sessionId = getActiveWorkflowSessionId();
    if (!sessionId) {
      return buildNoActiveWorkflowResult();
    }

    const workflowState = resolveActiveWorkflowState(sessionId);
    if (!workflowState.workflow) {
      return buildNoActiveWorkflowResult(workflowState.staleWorkflowMemoryIds);
    }

    const workflow = workflowState.workflow;

    const workflowGoal = buildActiveWorkflowContinuationGoal(workflow, userInput);

    return runTask(workflowGoal, trigger, userInput ?? 'Continue the active workflow', uploadedAttachments);
  };

  const getActiveWorkflowStatus = () => {
    const sessionId = getActiveWorkflowSessionId();
    if (!sessionId) {
      return buildNoActiveWorkflowResult();
    }

    const workflowState = resolveActiveWorkflowState(sessionId);
    if (!workflowState.workflow) {
      return buildNoActiveWorkflowResult(workflowState.staleWorkflowMemoryIds);
    }

    const workflow = workflowState.workflow;
    const workflowContext = workflowService.getWorkflowContext(sessionId);
    return successResult('WORKFLOW_STATUS', 'Active workflow loaded', {
      workflowId: workflow.id,
      workflowType: workflow.type,
      status: workflow.status,
      recovered: workflowState.recovered,
      goal: workflow.goal,
      activeRoundNumber: workflow.activeRoundNumber,
      runtimePlanPath: workflow.runtimePlanPath,
      deliverablePlanPath: workflow.deliverablePlanPath,
      planMemoryId: workflow.activePlanMemoryId,
      todoMemoryId: workflow.activeTodoMemoryId,
      planSummary: workflowContext?.planSummary ?? null,
      todoSummary: workflowContext?.todoSummary ?? null,
    });
  };

  const cancelActiveWorkflow = (reason?: string | null) => {
    const sessionId = getActiveWorkflowSessionId();
    if (!sessionId) {
      return buildNoActiveWorkflowResult();
    }

    const workflowState = resolveActiveWorkflowState(sessionId);
    if (!workflowState.workflow) {
      return buildNoActiveWorkflowResult(workflowState.staleWorkflowMemoryIds);
    }

    const workflow = workflowState.workflow;
    const transition = workflowService.cancelWorkflow(workflow.id, reason?.trim() || 'Cancelled by user.');
    if (!transition) {
      return failureResult('WORKFLOW_CANCEL_FAILED', 'The active workflow could not be cancelled.', [
        'Retry /workflow-cancel or inspect the runtime plan state.',
      ]);
    }

    if (workflow.activePlanMemoryId) {
      sessionService.removeSelectedMemory(sessionId, workflow.activePlanMemoryId);
    }
    if (workflow.activeTodoMemoryId) {
      sessionService.removeSelectedMemory(sessionId, workflow.activeTodoMemoryId);
    }

    return successResult('WORKFLOW_CANCELLED', 'Workflow cancelled', {
      workflowId: transition.workflow.id,
      workflowType: transition.workflow.type,
      status: transition.workflow.status,
      goal: transition.workflow.goal,
      runtimePlanPath: transition.workflow.runtimePlanPath,
      deliverablePlanPath: transition.workflow.deliverablePlanPath,
    });
  };

  const pauseActiveWorkflow = (reason?: string | null) => {
    const sessionId = getActiveWorkflowSessionId();
    if (!sessionId) {
      return buildNoActiveWorkflowResult();
    }

    const workflowState = resolveActiveWorkflowState(sessionId);
    if (!workflowState.workflow) {
      return buildNoActiveWorkflowResult(workflowState.staleWorkflowMemoryIds);
    }

    const workflow = workflowState.workflow;
    const transition = workflowService.pauseWorkflow(workflow.id);
    if (!transition) {
      return failureResult('WORKFLOW_PAUSE_FAILED', 'The active workflow could not be paused.', [
        'Retry /workflow-pause or inspect the runtime plan state.',
      ]);
    }

    return successResult('WORKFLOW_PAUSED', 'Workflow paused. New input runs as independent tasks until you resume.', {
      workflowId: transition.workflow.id,
      workflowType: transition.workflow.type,
      status: transition.workflow.status,
      goal: transition.workflow.goal,
      reason: reason?.trim() || 'Paused by user.',
    });
  };

  const gcWorkflows = () => {
    const directories = workflowPlanStore.listWorkflowDirectories();
    const knownWorkflowIds = new Set(workflowRepository.list().map((workflow) => workflow.id));
    const removedOrphanedDirs: string[] = [];
    const orphanedRecords = workflowRepository.list()
      .filter((workflow) => !directories.some((entry) => entry.workflowId === workflow.id));

    for (const entry of directories) {
      if (knownWorkflowIds.has(entry.workflowId)) {
        continue;
      }
      if (workflowPlanStore.removeWorkflowDirectory(entry.workflowId)) {
        removedOrphanedDirs.push(entry.workflowId);
      }
    }

    const swept = workflowService.runWatchdogSweep();

    return successResult('WORKFLOW_GC', 'Workflow garbage collection complete', {
      orphanedDirectoriesRemoved: removedOrphanedDirs,
      orphanedDirectoryCount: removedOrphanedDirs.length,
      orphanedRecordCount: orphanedRecords.length,
      watchdogSweptCount: swept.length,
    });
  };

  const mergeWorkflowResult = (
    result: import('../shared/result').CommandResult<unknown>,
    workflowStartData: {
      workflowId: string;
      workflowType: string;
      sessionId: string;
      runtimePlanPath: string;
      deliverablePlanPath: string | null;
      planMemoryId: string;
      todoMemoryId: string | null;
      activeRoundNumber: number | null;
      routeReason: string;
    },
  ) => {
    const data = result.data && typeof result.data === 'object'
      ? result.data as Record<string, unknown>
      : {};
    const nestedWorkflow = data.workflow && typeof data.workflow === 'object'
      ? data.workflow as Record<string, unknown>
      : null;

    return {
      ...result,
      data: {
        ...data,
        sessionId: typeof data.sessionId === 'string' ? data.sessionId : workflowStartData.sessionId,
        workflow: {
          ...workflowStartData,
          ...(nestedWorkflow ?? {}),
        },
      },
    };
  };

  const advanceWorkflowAfterTaskCompletion = (sessionId: string, roundSummary: string | null) => {
    const transition = workflowService.completeActiveRound({
      sessionId,
      roundSummary,
    });
    if (!transition) {
      return null;
    }

    if (transition.previousPlanMemoryId) {
      sessionService.removeSelectedMemory(sessionId, transition.previousPlanMemoryId);
    }
    if (transition.previousTodoMemoryId) {
      sessionService.removeSelectedMemory(sessionId, transition.previousTodoMemoryId);
    }

    const refreshedPlanMemory = memoryService.createWorkflowPlanMemory({
      workflow: transition.workflow,
      sessionId,
    });

    let nextTodoMemoryId: string | null = null;
    if (transition.nextRound) {
      const nextRoundTasks = transition.plan.tasks.filter((task) => transition.nextRound?.taskIds.includes(task.id));
      const todoMemory = memoryService.createWorkflowTodoMemory({
        workflow: transition.workflow,
        sessionId,
        round: transition.nextRound,
        tasks: nextRoundTasks,
      });
      nextTodoMemoryId = todoMemory.id;
    }

    reconcileSessionWorkingMemories({
      sessionId,
      incomingMemoryIds: [refreshedPlanMemory.id, nextTodoMemoryId],
      memoryService,
      sessionService,
    });

    const updatedWorkflow = workflowService.saveWorkflow({
      ...transition.workflow,
      activePlanMemoryId: refreshedPlanMemory.id,
      activeTodoMemoryId: nextTodoMemoryId,
      updatedAt: new Date().toISOString(),
    });

    return {
      workflowId: updatedWorkflow.id,
      workflowType: updatedWorkflow.type,
      status: updatedWorkflow.status,
      completedRoundNumber: transition.completedRound.roundNumber,
      activeRoundNumber: updatedWorkflow.activeRoundNumber,
      planMemoryId: updatedWorkflow.activePlanMemoryId,
      todoMemoryId: updatedWorkflow.activeTodoMemoryId,
      runtimePlanPath: updatedWorkflow.runtimePlanPath,
      exportResult: transition.exportResult,
    };
  };

  const setWorkspaceRoot = (requestedPath?: string | null) => {
    const nextWorkspace = resolveWorkspaceDirectory(requestedPath ?? process.cwd());
    currentWorkspace = nextWorkspace;
    const workspaceMemory = memoryService.setWorkspacePath(nextWorkspace);

    if (activeAgentInstanceId) {
      agentInstanceService.updateWorkspaceRoot(activeAgentInstanceId, nextWorkspace);
    } else {
      // 尚无 agent 实例（例如新页签先设 workspace 再选 profile）：暂存，稍后写回 agent-instance。
      requestedWorkspaceRoot = nextWorkspace;
    }

    return successResult('WORKSPACE_SET', 'Workspace updated', {
      workspace: nextWorkspace,
      memoryId: workspaceMemory.id,
    });
  };

  // 将 agent-instance 的持久化 workspaceRoot 采纳为当前 runtime 的 workspace。
  // 若存在用户显式 set workspace 的暂存值，则以暂存值写回 agent-instance 并采用它。
  const adoptAgentInstanceWorkspace = (agentInstance: { id: string; workspaceRoot: string }): void => {
    if (requestedWorkspaceRoot) {
      if (requestedWorkspaceRoot !== agentInstance.workspaceRoot) {
        agentInstanceService.updateWorkspaceRoot(agentInstance.id, requestedWorkspaceRoot);
      }
      currentWorkspace = requestedWorkspaceRoot;
      requestedWorkspaceRoot = null;
      memoryService.setWorkspacePath(currentWorkspace);
      return;
    }

    if (agentInstance.workspaceRoot && agentInstance.workspaceRoot !== currentWorkspace) {
      currentWorkspace = agentInstance.workspaceRoot;
      memoryService.setWorkspacePath(currentWorkspace);
    }
  };

  const inputRouter = new InputRouter({
    dispatcher,
    runTaskFromText: (text, attachments, skillId, sessionId) => runTask(text, 'Plain-text task execution', undefined, attachments ?? [], skillId, sessionId),
    routeTextInput: async (text, attachments) => {
      const activeWorkflow = getActiveWorkflow();
      if (!activeWorkflow) {
        const decision = workflowRouter.decide({ input: text });
        if (decision.kind === 'handoff') {
          return startWorkflow(decision.normalizedInput, decision.workflowType, decision.reason, attachments ?? []);
        }
        if (decision.kind === 'deferred') {
          return failureResult('WORKFLOW_COMMAND_DEFERRED', 'The /workflow command is not currently available.', [
            'Use /help to inspect available commands.',
          ]);
        }
        if (decision.kind === 'reject') {
          return failureResult('WORKFLOW_REJECTED', decision.message, []);
        }
        return null;
      }

      const policy = resolveContinuation({
        workflow: activeWorkflow,
        input: text,
        defaultAction: currentConfig.workflow.continuation.defaultAction,
      });

      if (policy.decision === 'abandon') {
        return cancelActiveWorkflow('User abandoned the active workflow.');
      }

      if (policy.decision === 'interrupt-and-run') {
        if (!policy.normalizedInput) {
          return failureResult('INTERRUPT_EMPTY', 'No task was provided after the interrupt prefix.', [
            'Usage: !<task description> or /workflow-pause <task description>',
          ]);
        }
        return runTask(policy.normalizedInput, 'Interrupted workflow task', undefined, attachments ?? []);
      }

      return continueActiveWorkflow(policy.normalizedInput, 'Plain-text active workflow continuation', attachments ?? []);
    },
  });

  const syncSelectionFromSession = async (sessionId: string | null): Promise<void> => {
    const previousSessionId = selectionState.sessionId;

    if (previousSessionId && previousSessionId !== sessionId) {
      pepeSupervisor.stopSession(previousSessionId);
    }

    selectionState.sessionId = sessionId;

    if (!sessionId) {
      selectionState.modelId = null;
      activeAgentInstanceId = null;
      return;
    }

    const session = sessionService.getSession(sessionId);
    activeAgentInstanceId = session?.agentInstanceId ?? null;
    activeAgentProfileId = agentInstanceService.getAgentInstance(activeAgentInstanceId)?.profileId ?? activeAgentProfileId;
    if (previousSessionId !== sessionId) {
      pepeSupervisor.startSession(sessionId);
    }

    const resolved = await contextResolver.resolve({
      activeSessionId: sessionId,
      explicitProviderId: selectionState.providerId,
      explicitModelId: selectionState.modelId,
      puebloWorkingDirectory,
      cwd: currentWorkspace,
      workspace: currentWorkspace,
    });
    selectionState.providerId = resolved.runtimeStatus.providerId;
    selectionState.modelId = resolved.runtimeStatus.modelId;
  };

  // Submit input handler for RuntimeCoordinator (also used by the interactive
  // CLI loop so channel input can observe "CLI is busy" via runtimeActiveTurns).
  const submitInputHandler = async (input: IpcInputEnvelope, signal?: AbortSignal) => {
    runtimeActiveTurns += 1;
    // When the caller brings no signal (e.g. channel input), install one so a
    // later `/stop` can abort this turn; otherwise use the caller's.
    const controller = signal ? null : new AbortController();
    if (controller) {
      activeTurnAbort = controller;
    }
    try {
      return await inputAbortSignalContext.run(signal ?? controller?.signal, () => inputRouter.route(input));
    } finally {
      if (controller && activeTurnAbort === controller) {
        activeTurnAbort = null;
      }
      runtimeActiveTurns -= 1;
      // Runtime is idle again — drain channel input that arrived while busy.
      if (runtimeActiveTurns === 0) {
        void channelService.flushPendingInputs();
      }
    }
  };
  // Set up channel (IM integration) service
  const channelRegistry = createChannelRegistry({ credentialStore });
  const createSessionForChannel = async (_channelId: string, message: import('../channel/channel-types').InboundMessage): Promise<string> => {
    const title = message.text ? `Channel: ${message.text.slice(0, 40)}` : 'Channel session';
    const agentId = ensureAgentInstance();
    return (await sessionService.createSession(title, undefined, agentId)).id;
  };

  // 原则 2：channel 只是窗口——以下操作直接作用于 CLI runtime 的同一选择态。
  const toChannelAgentOption = (instance: { id: string; profileId: string; profileName: string }): ChannelAgentOption => ({
    id: instance.id,
    profileId: instance.profileId,
    name: instance.profileName,
    isActive: instance.id === activeAgentInstanceId,
  });
  const toChannelSessionOption = (session: Session): ChannelSessionOption => ({
    id: session.id,
    title: session.title,
    agentInstanceId: session.agentInstanceId ?? null,
    status: session.status,
    updatedAt: session.updatedAt,
  });

  const channelControl: ChannelControl = {
    isRuntimeBusy: () => runtimeActiveTurns > 0,
    listAgents: () => agentInstanceRepository.list().map(toChannelAgentOption),
    selectAgent: async (ref: string) => {
      const instances = agentInstanceRepository.list();
      const byId = instances.find((instance) => instance.id === ref);
      let instance: { id: string; profileId: string; profileName: string; workspaceRoot: string };
      if (byId) {
        instance = agentInstanceService.markActive(byId.id);
      } else {
        // 确认点 1：按 profile id/名称选择；实例不存在则创建（复用默认真例）。
        const profile = agentInstanceService
          .listProfileTemplates()
          .find((candidate) => candidate.id === ref || candidate.name.toLowerCase() === ref.toLowerCase());
        if (!profile) {
          throw new Error(`未找到 Agent：${ref}`);
        }
        instance = agentInstanceService.markActive(
          agentInstanceService.getOrCreateDefaultAgentInstance(profile.id, currentWorkspace).id,
        );
      }
      activeAgentInstanceId = instance.id;
      activeAgentProfileId = instance.profileId;
      adoptAgentInstanceWorkspace(instance);
      const mostRecent = sessionService.getMostRecentSessionForAgentInstance(instance.id);
      const session = mostRecent
        ? sessionService.selectSession(mostRecent.id)
        : sessionService.createSession(`${instance.profileName} session`, selectionState.modelId, instance.id);
      await syncSelectionFromSession(session.id);
      return { agent: toChannelAgentOption(instance), session: toChannelSessionOption(session) };
    },
    listSessions: (agentInstanceId) => {
      const summaries = sessionService.listSessionSummaries();
      const filtered = agentInstanceId
        ? summaries.filter((summary) => summary.agentInstanceId === agentInstanceId)
        : summaries;
      return filtered
        .slice()
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        .map((summary) => ({
          id: summary.id,
          title: summary.title,
          agentInstanceId: summary.agentInstanceId ?? null,
          status: summary.status,
          updatedAt: summary.updatedAt,
        }));
    },
    createSession: async (title, agentInstanceId) => {
      const session = sessionService.createSession(
        title,
        selectionState.modelId,
        agentInstanceId ?? activeAgentInstanceId ?? ensureAgentInstance(),
      );
      await syncSelectionFromSession(session.id);
      return toChannelSessionOption(session);
    },
    selectSession: async (sessionId) => {
      const session = sessionService.selectSession(sessionId);
      await syncSelectionFromSession(session.id);
      return toChannelSessionOption(session);
    },
    getSessionStatus: (sessionId) => {
      // 确认点 2：只读快照，不触发/打断任何任务。
      const session = sessionService.getSession(sessionId);
      const tasks = taskRepository.listBySession(sessionId);
      const latest = tasks.length > 0 ? tasks[tasks.length - 1] : null;
      return {
        sessionId,
        title: session?.title ?? null,
        agentInstanceId: session?.agentInstanceId ?? null,
        sessionStatus: session?.status ?? null,
        taskStatus: latest?.status ?? null,
        goal: latest?.goal ?? null,
        outputSummary: latest?.outputSummary ?? null,
        updatedAt: latest?.completedAt ?? latest?.createdAt ?? session?.updatedAt ?? null,
      };
    },
    stop: async () => {
      if (!activeTurnAbort) {
        return { ok: false, message: '当前没有正在执行的任务。' };
      }
      activeTurnAbort.abort();
      return { ok: true, message: '已请求停止当前任务。' };
    },
    reset: async () => {
      const abandonedSessionId = selectionState.sessionId;
      await syncSelectionFromSession(currentConfig.defaultSessionId ?? null);
      // R1: subagent denials are runtime-only; drop the abandoned session's
      // records so a stale list never survives /reset into the next selection.
      if (abandonedSessionId) {
        subagentDenialRegistry.clear(abandonedSessionId);
      }
    },
  };

  const channelService = new ChannelService({
    runtime: createRuntimeCoordinator({ config: currentConfig, submitInput: submitInputHandler }),
    registry: channelRegistry,
    createSession: createSessionForChannel,
    control: channelControl,
  });
  const setCredential = async (target: string, secret: string): Promise<void> => {
    await credentialStore.writeSecret(target, secret);
  };

  registerCoreCommands(dispatcher, () => currentWorkspace, channelService, setCredential);
  const handleCurrentSessionChange = (sessionId: string | null): void => {
    syncSelectionFromSession(sessionId);
  };

  dispatcher.register('/new', createNewSessionCommand({
    sessionService,
    getAgentInstanceId: () => activeAgentInstanceId,
    onCurrentSessionChange: handleCurrentSessionChange,
  }));
  dispatcher.register('/session-list', createSessionListCommand({ sessionService }));
  dispatcher.register('/session-sel', createSessionSelectCommand({ sessionService, onCurrentSessionChange: handleCurrentSessionChange }));
  dispatcher.register('/session-archive', createSessionArchiveCommand({ sessionService, onCurrentSessionChange: handleCurrentSessionChange }));
  dispatcher.register('/session-restore', createSessionRestoreCommand({ sessionService, onCurrentSessionChange: handleCurrentSessionChange }));
  dispatcher.register('/session-del', createSessionDeleteCommand({ sessionService, onCurrentSessionChange: handleCurrentSessionChange }));
  dispatcher.register('/session-import-memories', createSessionImportMemoriesCommand({
    sessionService,
    onCurrentSessionChange: handleCurrentSessionChange,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/prompt-list', createPromptListCommand({
    promptService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/prompt-add', createPromptAddCommand({
    promptService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/prompt-sel', createPromptSelectCommand({
    promptService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/prompt-del', createPromptDeleteCommand({
    promptService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/skill-list', createSkillListCommand({
    puebloWorkingDirectory,
    config: currentConfig.pepe,
    ensureCurrentAgentInstanceId: ensureAgentInstance,
  }));
  dispatcher.register('/skill-open', createSkillOpenCommand({
    puebloWorkingDirectory,
    config: currentConfig.pepe,
    ensureCurrentAgentInstanceId: ensureAgentInstance,
  }));
  dispatcher.register('/skill-install', createSkillInstallCommand({
    puebloWorkingDirectory,
    config: currentConfig.pepe,
    ensureCurrentAgentInstanceId: ensureAgentInstance,
  }));
  dispatcher.register('/memory-list', createMemoryListCommand({
    memoryService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/memory-add', createMemoryAddCommand({
    memoryService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/memory-sel', createMemorySelectCommand({
    memoryService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/memory-search', createMemorySearchCommand({
    memoryService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/memory-weight', createMemoryWeightCommand({
    memoryService,
    sessionService,
    getCurrentSessionId: () => selectionState.sessionId,
  }));
  dispatcher.register('/workflow', createWorkflowStartCommand({
    startWorkflow,
    defaultWorkflowType: PUEBLO_PLAN_WORKFLOW_TYPE,
  }));
  dispatcher.register('/workflow-status', () => getActiveWorkflowStatus());
  dispatcher.register('/workflow-continue', (args) => continueActiveWorkflow(args.join(' ').trim() || null, 'Manual workflow continuation'));
  dispatcher.register('/workflow-cancel', (args) => cancelActiveWorkflow(args.join(' ').trim() || null));
  dispatcher.register('/workflow-pause', (args) => pauseActiveWorkflow(args.join(' ').trim() || null));
  dispatcher.register('/workflow-clear-stale', (args) => clearStaleWorkflowMemories(args.join(' ').trim() || null));
  dispatcher.register('/workflow-gc', () => gcWorkflows());
  dispatcher.register('/loop', createLoopCommand({
    taskRunner,
    contextResolver,
    sessionService,
    cwd: currentWorkspace,
  }));
  dispatcher.register('/set', (args) => {
    const [settingName, ...settingArgs] = args;

    // Support /set isAllowALL=<value> or /set isAllowALL <value>
    if (settingName?.startsWith('isAllowALL')) {
      let valueStr: string | undefined;

      if (settingName.includes('=')) {
        // Format: isAllowALL=true
        valueStr = settingName.split('=')[1]?.trim().toLowerCase();
      } else {
        // Format: isAllowALL true
        valueStr = settingArgs[0]?.trim().toLowerCase();
      }

      if (valueStr === 'true' || valueStr === '1') {
        taskRunner.setAllowAll(true);
        return successResult('isAllowALL is true','isAllowALL 已设置为 true — 所有工具将自动批准');
      } else if (valueStr === 'false' || valueStr === '0') {
        taskRunner.setAllowAll(false);
        return successResult('isAllowALL is false','isAllowALL 已设置为 false — 工具执行需手动确认');
      } else {
        return failureResult('INVALID_ARGUMENT', '无效值，请使用 true 或 false', [
          '示例: /set isAllowALL=true',
          '示例: /set isAllowALL true',
        ]);
      }
    }

    if (settingName !== 'workspace') {
      return failureResult('SETTING_NOT_SUPPORTED', 'Unsupported setting', [
        'Use /set workspace [path].',
        'Use /set isAllowALL <true|false>.',
      ]);
    }

    return setWorkspaceRoot(settingArgs.join(' ').trim() || process.cwd());
  });

  dispatcher.register('/fast', async () => {
    setAutoSaveEnabled(true);
    taskRunner.setAllowAll(true);
    return successResult('FAST_ENABLED', 'fast mode enabled (auto-save on + isAllowALL=true)');
  });

  dispatcher.register('/amber', async (args) => {
    const [subcommand, ...rest] = args;
    if (subcommand !== 'init') {
      return failureResult('INVALID_SUBCOMMAND',
        `Unknown amber subcommand: ${subcommand ?? '(none)'}`,
        ['Usage: /amber init <requirement description>']);
    }
    const requirement = rest.join(' ').trim();
    if (!requirement) {
      return failureResult('MISSING_ARGUMENT',
        'Requirement description is required',
        ['Usage: /amber init <requirement description>']);
    }
    try {
      const result = await generatePipeline({ requirement });
      const repoPath = process.cwd();

      // Step 1: Run meta-pipeline to generate the actual pipeline via AI analysis
      await amberRun(['--pipeline', result.metaPipelinePath, '--repo-path', repoPath], amberRunner.executeTurn.bind(amberRunner));

      // Step 2: Run the generated pipeline
      await amberRun(['--pipeline', result.pipelinePath, '--repo-path', repoPath], amberRunner.executeTurn.bind(amberRunner));

      return successResult('Pipeline generated and executed',
        `Pipeline generated and executed successfully at ${result.pipelinePath}. Meta: ${result.metaPipelinePath}`);
    } catch (err) {
      return failureResult('AMBER_INIT_FAILED',
        `Amber init failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const providerConfigCommand = createProviderConfigCommand({
    getCurrentConfig: () => currentConfig,
    setCurrentConfig: refreshRuntimeConfig,
    credentialStore,
    runGitHubCopilotLogin: () => maybeRunCliStartupSetup(currentConfig, {
      credentialStore,
      reportProgress: progressReporter ?? undefined,
    }),
    onConfigured: (providerId, nextConfig) => {
      if (providerId === 'deepseek') {
        registerDeepSeekProvider(
          providerRegistry,
          nextConfig,
          nextConfig.providers.find((provider) => provider.providerId === 'deepseek')?.defaultModelId,
          credentialStore,
        );
        applyConfiguredProviderSelection('deepseek', nextConfig);
        return;
      }

      if (providerId === 'github-copilot') {
        registerGitHubCopilotProvider(providerRegistry, nextConfig, credentialStore);
        applyConfiguredProviderSelection('github-copilot', nextConfig);
      }
    },
  });
  dispatcher.register('/provider-config', providerConfigCommand);
  dispatcher.register('/auth-deepseek', (args) => providerConfigCommand(['deepseek', 'set-key', ...args]));
  dispatcher.register('/auth-login', () => providerConfigCommand(['github-copilot', 'login']));
  dispatcher.register(
    '/model',
    createModelCommand({
      modelService,
      getCurrentSessionId: () => selectionState.sessionId,
      setCurrentSessionModel: (sessionId: string, modelId: string): void => {
        sessionService.setCurrentModel(sessionId, modelId);
      },
      setSelection(providerId: string, modelId: string): void {
        selectionState.providerId = providerId;
        selectionState.modelId = modelId;
      },
    }),
  );
  dispatcher.register('/task-run', async (args) => {
    return runTask(args.join(' '), 'CLI task execution');
  });

  // /provider 命令
  dispatcher.register('/provider', createProviderCommand({
    listProviderProfiles: () => providerRegistry.listProfiles(),
    setSelection: (providerId: string, modelId?: string): void => {
      selectionState.providerId = providerId;
      if (modelId !== undefined) {
        selectionState.modelId = modelId;
      }
    },
    getSelection: () => ({
      providerId: selectionState.providerId,
      modelId: selectionState.modelId,
    }),
  }));

  // /agent 命令
  dispatcher.register('/agent', createAgentCommand({
    listAgentProfiles: () => agentInstanceService.listProfileTemplates(),
    startAgentSession: async (profileId: string) => {
      activeAgentProfileId = profileId;
      const agentInstance = agentInstanceService.markActive(
        agentInstanceService.getOrCreateDefaultAgentInstance(profileId, currentWorkspace).id,
      );
      activeAgentInstanceId = agentInstance.id;
      adoptAgentInstanceWorkspace(agentInstance);
      const mostRecentSession = sessionService.getMostRecentSessionForAgentInstance(agentInstance.id);
      const session = mostRecentSession
        ? sessionService.selectSession(mostRecentSession.id)
        : sessionService.createSession(
            `${agentInstance.profileName} session`,
            selectionState.modelId,
            agentInstance.id,
          );
      await syncSelectionFromSession(session.id);
    },
  }));


  const currentSession = options.startNewSession && !options.deferAgentSelection
    ? sessionService.createSession('Desktop session', null, ensureAgentInstance())
    : sessionService.getCurrentSession();
  selectionState.providerId = currentConfig.defaultProviderId;
  selectionState.modelId = currentSession?.currentModelId ?? null;
  syncSelectionFromSession(currentSession?.id ?? currentConfig.defaultSessionId);

  return {
    dispatcher,
    channelService,
    createSessionForChannel,
    listAgentInstances: () => agentInstanceRepository.list(),
    readSessionTaskStatus: (sessionId: string) => {
      const latest = taskRepository.listBySession(sessionId).at(-1) ?? null;
      if (!latest) return null;
      const deniedSubagentTools = subagentDenialRegistry
        .get(sessionId)
        .map((denial) => ({ toolName: denial.toolName, reason: denial.reason }));
      return {
        status: latest.status,
        goal: latest.goal ?? null,
        outputSummary: latest.outputSummary ?? null,
        updatedAt: latest.completedAt ?? latest.createdAt ?? null,
        deniedSubagentTools,
      };
    },
    createSession: (title: string, agentInstanceId: string | null) => {
      const session = sessionService.createSession(
        title,
        selectionState.modelId,
        agentInstanceId ?? activeAgentInstanceId ?? ensureAgentInstance(),
      );
      syncSelectionFromSession(session.id);
      return session;
    },
    submitInput(input: string | IpcInputEnvelope, signal?: AbortSignal) {
      const envelope = typeof input === 'string'
        ? createIpcEnvelopeFromText(input, selectionState.sessionId ?? currentConfig.defaultSessionId)
        : input;
      return submitInputHandler(envelope, signal);
    },
    async getRuntimeStatus() {
      //const t0 = perfStart('cli.getRuntimeStatus');
     // const resolveT0 = perfStart('  contextResolver.resolve');
      const runtimeStatus = (await contextResolver.resolve({
        activeSessionId: selectionState.sessionId ?? currentConfig.defaultSessionId,
        explicitProviderId: selectionState.providerId,
        explicitModelId: selectionState.modelId,
        puebloWorkingDirectory,
        cwd: currentWorkspace,
        workspace: currentWorkspace,
      })).runtimeStatus;
      //perfEnd('  contextResolver.resolve', resolveT0);
      const currentSession = selectionState.sessionId
        ? sessionService.getSession(selectionState.sessionId)
        : sessionService.getCurrentSession();
      const latestTaskPayload = currentSession?.id
        ? extractTaskOutputSummaryPayload((taskRepository.listBySession(currentSession.id).at(-1)?.outputSummary) ?? null)
        : null;
      const activeWorkflow = currentSession?.id
        ? workflowService.getActiveWorkflowForSession(currentSession.id)
        : null;
      //perfEnd('cli.getRuntimeStatus', t0);

      return {
        ...runtimeStatus,
        agentProfileId: runtimeStatus.agentProfileId ?? activeAgentProfileId,
        agentProfileName: runtimeStatus.agentProfileName ?? agentInstanceService.getProfileTemplate(activeAgentProfileId ?? '')?.name ?? null,
        agentInstanceId: runtimeStatus.agentInstanceId ?? activeAgentInstanceId,
        modelMessageCount: lastModelMessageCount,
        modelMessageCharCount: lastModelMessageCharCount,
        workspace: currentWorkspace,
        providerUsageStats: currentSession?.providerUsageStats,
        providerRequestMetrics: lastProviderRequestMetrics ?? latestTaskPayload?.providerRequestMetrics ?? null,
        availableProviders: providerRegistry.listProfiles(),
        providerStatuses: buildDesktopProviderStatuses(currentConfig, credentialStore),
        workflow: {
          hasActiveWorkflow: Boolean(activeWorkflow),
          workflowId: activeWorkflow?.id ?? null,
          workflowType: activeWorkflow?.type ?? null,
          status: activeWorkflow?.status ?? null,
          activeRoundNumber: activeWorkflow?.activeRoundNumber ?? null,
        },
      };
    },
    listAgentProfiles() {
      return agentInstanceService.listProfileTemplates();
    },
    async startAgentSession(profileId: string) {
      activeAgentProfileId = profileId;
      const agentInstance = agentInstanceService.markActive(
        agentInstanceService.getOrCreateDefaultAgentInstance(profileId, currentWorkspace).id,
      );
      activeAgentInstanceId = agentInstance.id;
      adoptAgentInstanceWorkspace(agentInstance);
      const mostRecentSession = sessionService.getMostRecentSessionForAgentInstance(agentInstance.id);
      const session = mostRecentSession
        ? sessionService.selectSession(mostRecentSession.id)
        : sessionService.createSession(`${agentInstance.profileName} session`, selectionState.modelId, agentInstance.id);
      await syncSelectionFromSession(session.id);
      return this.getRuntimeStatus();
    },
    async setWorkspaceRoot(workspacePath: string) {
      setWorkspaceRoot(workspacePath);
      return this.getRuntimeStatus();
    },
    async setProviderSelection(providerId: string, modelId?: string | null) {
      const selection = modelService.selectModel(providerId, modelId ?? undefined);
      selectionState.providerId = selection.provider.id;
      selectionState.modelId = selection.model.id;
      if (selectionState.sessionId) {
        sessionService.setCurrentModel(selectionState.sessionId, selection.model.id);
      }
      return this.getRuntimeStatus();
    },
    listAgentSessions(agentInstanceId: string) {
      return sessionService.listSessionSummaries()
        .filter((session) => session.agentInstanceId === agentInstanceId && session.status !== 'deleted')
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.createdAt.localeCompare(left.createdAt));
    },
    getSession(sessionId: string) {
      return sessionService.getSession(sessionId);
    },
    listSessionMemories(sessionId: string) {
      return memoryService.listSessionMemories(sessionId)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.createdAt.localeCompare(left.createdAt));
    },
    async selectSession(sessionId: string) {
      const session = sessionService.selectSession(sessionId);
      await syncSelectionFromSession(session.id);
      return {
        runtimeStatus: await this.getRuntimeStatus(),
        session,
      };
    },
    listProviderConfigurations() {
      return listGenericProviderConfigurations(currentConfig, credentialStore);
    },
    saveGenericProviderConfiguration(input: GenericProviderConfigurationInput): void {
      const nextConfig = persistGenericProviderConfiguration(currentConfig, input, { credentialStore });
      const provider = nextConfig.genericProviders.find((candidate) => candidate.id === input.id.trim());
      const providerSetting = nextConfig.providers.find((candidate) => candidate.providerId === input.id.trim());
      if (!provider || !providerSetting) {
        throw new Error(`Provider "${input.id}" was saved but could not be resolved.`);
      }

      refreshRuntimeConfig(nextConfig);
      registerGenericProvider(providerRegistry, provider, providerSetting.defaultModelId, credentialStore);
      if (input.setAsDefault) {
        applyConfiguredProviderSelection(provider.id, nextConfig);
      }
    },
    removeGenericProviderConfiguration(providerId: string): void {
      const normalizedProviderId = providerId.trim();
      const nextConfig = removeGenericProviderConfiguration(currentConfig, normalizedProviderId, { credentialStore });
      providerRegistry.unregister(normalizedProviderId);
      refreshRuntimeConfig(nextConfig);

      if (selectionState.providerId === normalizedProviderId) {
        const nextProvider = nextConfig.providers.find((provider) => provider.providerId === nextConfig.defaultProviderId && provider.enabled);
        selectionState.providerId = nextProvider?.providerId ?? null;
        selectionState.modelId = nextProvider?.defaultModelId ?? null;
        if (selectionState.sessionId && selectionState.modelId) {
          sessionService.setCurrentModel(selectionState.sessionId, selectionState.modelId);
        }
      }
    },
    setProgressReporter(reporter: ((update: { title: string; message: string }) => void) | null): void {
      progressReporter = reporter;
    },
    setToolApprovalHandler(handler: ToolApprovalHandler | null): void {
      toolApprovalHandler = handler;
    },
    setToolApprovalBatchHandler(handler: ToolApprovalBatchHandler | null): void {
      toolApprovalBatchHandler = handler;
    },
    setFileReviewHandler(handler: EditReviewHandler | null): void {
      fileReviewHandler = handler;
    },
    getTaskRunner(): AgentTaskRunner {
      return taskRunner;
    },
    getContextResolver(): ContextResolver {
      return contextResolver;
    },
    databaseClose(): void {
      channelService.dispose();
      pepeSupervisor.stopAll();
      workflowSupervisor.stop();
      database.close();
    },
  };

  function ensureAgentInstance(): string {
    if (activeAgentInstanceId) {
      return activeAgentInstanceId;
    }

    const profileId = activeAgentProfileId ?? currentConfig.defaultAgentProfileId ?? 'code-master';
    const agentInstance = agentInstanceService.markActive(
      agentInstanceService.getOrCreateDefaultAgentInstance(profileId, currentWorkspace).id,
    );
    activeAgentProfileId = agentInstance.profileId;
    activeAgentInstanceId = agentInstance.id;
    adoptAgentInstanceWorkspace(agentInstance);
    return agentInstance.id;
  }

  function applyConfiguredProviderSelection(providerId: string, nextConfig: AppConfig): void {
    const configuredProvider = nextConfig.providers.find((provider) => provider.providerId === providerId && provider.enabled);
    const defaultModelId = configuredProvider?.defaultModelId
      ?? (providerId === 'github-copilot' ? 'copilot-chat' : providerId === 'deepseek' ? 'deepseek-v4-flash' : null);

    if (!defaultModelId) {
      throw new Error(`Configured provider "${providerId}" does not have a default model.`);
    }

    selectionState.providerId = providerId;
    selectionState.modelId = defaultModelId;

    if (selectionState.sessionId) {
      sessionService.setCurrentModel(selectionState.sessionId, defaultModelId);
      syncSelectionFromSession(selectionState.sessionId);
    }
  }

  function buildDesktopProviderStatuses(
    config: AppConfig,
    store: CredentialStore,
  ): DesktopProviderStatuses {
    const githubProvider = config.providers.find((provider) => provider.providerId === 'github-copilot');
    const deepSeekProvider = config.providers.find((provider) => provider.providerId === 'deepseek');
    const githubAuth = resolveGitHubCopilotAuth(config, { credentialStore: store });
    const deepSeekAuth = resolveDeepSeekAuth(config, { credentialStore: store });

    return {
      githubCopilot: {
        providerId: 'github-copilot',
        authState: githubAuth.authState,
        credentialSource: githubAuth.credentialSource,
        defaultModelId: githubProvider?.defaultModelId ?? null,
        credentialTarget: config.githubCopilot.credentialTarget?.trim() ?? null,
        oauthClientIdConfigured: Boolean(config.githubCopilot.oauthClientId?.trim()),
      },
      deepseek: {
        providerId: 'deepseek',
        authState: deepSeekAuth.authState,
        credentialSource: deepSeekAuth.credentialSource,
        defaultModelId: deepSeekProvider?.defaultModelId ?? null,
        credentialTarget: config.deepseek.credentialTarget?.trim() ?? null,
        baseUrl: config.deepseek.baseUrl,
      },
    };
  }
}

async function promptForToolApproval(
  request: ToolApprovalRequest,
  readLine: (prompt: string) => Promise<string>,
  write: (text: string) => void,
): Promise<ToolApprovalDecision> {
  write(renderToolApprovalPrompt(request));

  const response = (await readLine('approval> ')).trim().toLowerCase();
  if (response === 'a' || response === 'all' || response === 'allow-all') {
    return 'allow-all';
  }

  if (response === 'y' || response === 'yes' || response === 'o' || response === 'once' || response === 'allow-once') {
    return 'allow-once';
  }

  return 'deny';
}

export function renderToolApprovalPrompt(request: ToolApprovalRequest): string {
  const sections = [
    '',
    `[TOOL APPROVAL] ${request.toolName}`,
    request.title,
  ];

  if (request.summary.trim() && request.summary !== request.title) {
    sections.push(request.summary);
  }

  sections.push(request.detail, 'Approve? (o=Allow once / a=Allow ALL / n=Deny)');

  return sections.join('\n\n');
}

function createSessionTitle(goal: string): string {
  const trimmed = goal.trim();
  return trimmed.length <= 60 ? trimmed : `${trimmed.slice(0, 57)}...`;
}

function createIpcEnvelopeFromText(inputText: string, sessionId: string | null): IpcInputEnvelope {
  const submittedAt = new Date().toISOString();

  return {
    requestId: `${submittedAt}-${Math.random().toString(16).slice(2)}`,
    windowId: 'cli',
    sessionId,
    inputText,
    attachments: [],
    submittedAt,
  };
}

function initializeWorkspacePath(memoryService: MemoryService, fallbackPath: string): string {
  const persistedWorkspace = memoryService.getWorkspacePath();

  if (persistedWorkspace) {
    try {
      return resolveWorkspaceDirectory(persistedWorkspace);
    } catch {
      // Fall back to the current process directory if the persisted workspace is no longer available.
    }
  }

  // Search upward for a project root to avoid defaulting to a non-project directory like C:\Users\xxx
  const projectRoot = findProjectRoot(fallbackPath) ?? fallbackPath;
  const defaultWorkspace = resolveWorkspaceDirectory(projectRoot);
  memoryService.setWorkspacePath(defaultWorkspace);
  return defaultWorkspace;
}

/**
 * Searches upward from {@link startDir} for a directory containing
 * common project markers (package.json, pyproject.toml, src/, etc.).
 * Returns the first matching directory, or null if none found.
 */
function findProjectRoot(startDir: string): string | null {
  const markerNames = [
    'package.json',
    'pyproject.toml',
    'Cargo.toml',
    'go.mod',
    'CMakeLists.txt',
    'pom.xml',
    'build.gradle',
    'src',
  ];

  let current = path.resolve(startDir);
  // Avoid infinite loops by bounding depth
  const maxDepth = 32;
  for (let i = 0; i < maxDepth; i++) {
    for (const marker of markerNames) {
      if (fs.existsSync(path.join(current, marker))) {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      // Reached filesystem root
      break;
    }
    current = parent;
  }

  return null;
}

function addTaskMemoriesToSession(args: {
  readonly sessionId: string;
  readonly turnMemory: ReturnType<MemoryService['createConversationTurnMemory']>;
  readonly memoryService: MemoryService;
  readonly sessionService: SessionService;
}): void {
  reconcileSessionWorkingMemories({
    sessionId: args.sessionId,
    incomingMemoryIds: [args.turnMemory.id],
    memoryService: args.memoryService,
    sessionService: args.sessionService,
  });
}

function reconcileSessionWorkingMemories(args: {
  readonly sessionId: string;
  readonly incomingMemoryIds: Array<string | null | undefined>;
  readonly memoryService: MemoryService;
  readonly sessionService: SessionService;
}): void {
  const currentSession = args.sessionService.getSession(args.sessionId);
  const nextWorkingMemoryIds = args.memoryService.reconcileWorkingMemoryIds({
    workingMemoryIds: currentSession?.workingMemoryIds ?? [],
    incomingMemoryIds: args.incomingMemoryIds.filter((memoryId): memoryId is string => Boolean(memoryId)),
  });
  args.sessionService.setWorkingMemoryIds(args.sessionId, nextWorkingMemoryIds);
}

function resolveWorkspaceDirectory(requestedPath: string): string {
  const normalizedPath = path.resolve(requestedPath.trim() || process.cwd());

  if (!fs.existsSync(normalizedPath)) {
    throw new Error(`Workspace path does not exist: ${normalizedPath}`);
  }

  const stat = fs.statSync(normalizedPath);
  if (stat.isDirectory()) {
    return normalizedPath;
  }

  if (stat.isFile()) {
    return path.dirname(normalizedPath);
  }

  throw new Error(`Workspace path must resolve to a directory: ${normalizedPath}`);
}

function shouldRunGitHubCopilotCliSetup(config: AppConfig): boolean {
  const githubProviderEnabled = config.defaultProviderId === 'github-copilot'
    || config.providers.some((provider) => provider.providerId === 'github-copilot' && provider.enabled);

  if (!githubProviderEnabled) {
    return false;
  }

  return resolveGitHubCopilotAuth(config).authState !== 'configured';
}

function registerGitHubCopilotProvider(
  providerRegistry: ProviderRegistry,
  config: AppConfig,
  credentialStore: CredentialStore = createDefaultCredentialStore(),
): void {
  const githubCopilotAuth = resolveGitHubCopilotAuth(config, { credentialStore });
  const resolvedToken = resolveGitHubCopilotToken(config, { credentialStore });

  providerRegistry.register(
    createGitHubCopilotProfile(githubCopilotAuth.authState),
    new GitHubCopilotAdapter({
      token: resolvedToken?.token ?? '',
      tokenType: resolvedToken?.tokenType,
      apiUrl: config.githubCopilot.apiUrl,
      exchangeUrl: config.githubCopilot.exchangeUrl,
      userAgent: config.githubCopilot.userAgent,
      editorVersion: config.githubCopilot.editorVersion,
      editorPluginVersion: config.githubCopilot.editorPluginVersion,
      integrationId: config.githubCopilot.integrationId,
    }),
  );
}

function registerDeepSeekProvider(
  providerRegistry: ProviderRegistry,
  config: AppConfig,
  defaultModelId?: string | null,
  credentialStore: CredentialStore = createDefaultCredentialStore(),
): void {
  const deepSeekAuth = resolveDeepSeekAuth(config, { credentialStore });
  const resolvedApiKey = resolveDeepSeekApiKey(config, { credentialStore });

  providerRegistry.register(
    createDeepSeekProfile(deepSeekAuth.authState, defaultModelId),
    new DeepSeekAdapter({
      apiKey: resolvedApiKey?.apiKey ?? '',
      baseUrl: config.deepseek.baseUrl,
    }),
  );
}

function createFallbackProviderSetting(
  providerId: string | null,
  githubCredentialSource: ReturnType<typeof resolveGitHubCopilotAuth>['credentialSource'],
  deepseekCredentialSource: ReturnType<typeof resolveDeepSeekAuth>['credentialSource'],
) {
  if (providerId === 'github-copilot') {
    return {
      providerId,
      defaultModelId: 'copilot-chat',
      enabled: true,
      credentialSource: githubCredentialSource,
    };
  }

  if (providerId === 'deepseek') {
    return {
      providerId,
      defaultModelId: 'deepseek-v4-flash',
      enabled: true,
      credentialSource: deepseekCredentialSource,
    };
  }

  return {
    providerId: providerId ?? 'openai',
    defaultModelId: 'gpt-4.1-mini',
    enabled: true,
    credentialSource: 'env' as const,
  };
}

function createTerminalLineReader(): { readLine: (prompt: string) => Promise<string>; close: () => void } {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return {
    readLine(prompt: string): Promise<string> {
      return readline.question(prompt);
    },
    close(): void {
      readline.close();
    },
  };
}

function resolveProjectRoot(startDir: string): string {
  let currentDir = path.resolve(startDir);

  while (true) {
    const packageJsonPath = path.join(currentDir, 'package.json');

    if (fs.existsSync(packageJsonPath)) {
      return currentDir;
    }

    const parentDir = path.dirname(currentDir);

    if (parentDir === currentDir) {
      return path.resolve(startDir);
    }

    currentDir = parentDir;
  }
}

function resolveElectronBinary(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const electronModule = require('electron') as string | { default?: string };

  if (typeof electronModule === 'string' && electronModule.trim()) {
    return electronModule;
  }

  if (typeof electronModule === 'object' && typeof electronModule.default === 'string' && electronModule.default.trim()) {
    return electronModule.default;
  }

  throw new Error('Electron binary path could not be resolved');
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(formatCommandResult(formatError(error)));
    process.exitCode = 1;
  });
}
