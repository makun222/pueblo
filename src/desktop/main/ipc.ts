import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import { createRuntimeCoordinator } from '../../app/runtime';
import type { McpClientManager } from '../../mcp/mcp-client';
import { loadAppConfig } from '../../shared/config';
import type { IpcInputEnvelope } from '../../shared/schema';
import { ATTACHMENT_FILE_DIALOG_FILTERS, ingestInputFiles } from './attachment-ingestion';
import { ChannelService } from '../../channel/channel-service';
import { createChannelRegistry } from '../../channel/channel-registry-factory';
import { createFeishuChannelAdapter } from '../../channel/channels/feishu/feishu-adapter';
import type { ChannelConfig } from '../../channel/channel-types';
import { listChannelBindingsBySession, loadChannelsConfig } from '../../channel/channel-config';
import { registerChannelIpcHandlers } from '../../channel/channel-ipc';
import { channelLogger } from '../../utils/logger.js';
import { DesktopTalkService } from './talk-service';
import { DesktopAgentTabManager } from './desktop-tab-manager';
import { createDesktopChannelControl } from './channel-control';
import { createChannelApprovalBridge } from './channel-approval-bridge';
import type { AppWindow } from './app-window';
import type { DesktopLoopJobManager } from './loop-job-manager';
import type {
  DesktopFastModeRequest,
  DesktopTalkContinuationResponse,
  DesktopTalkRequestResponse,
  DesktopTalkState,
  DesktopTabAgentSessionRequest,
  DesktopTabAgentSessionsRequest,
  DesktopTabEntityRequest,
  DesktopTabInputFilesRequest,
  DesktopTabSubmitRequest,
  DesktopToolApprovalResponse,
  DesktopFileReviewResponse,
  DesktopSaveGenericProviderConfigurationInput,
  DesktopWorkspaceDirectoryRequest,
  DesktopWorkspaceOpenFileRequest,
  DesktopWorkspaceOpenFileResult,
  DesktopWorkspaceDirectoryListing,
} from '../shared/ipc-contract';
import {
  assertWorkspaceFilePath,
  listWorkspaceDirectory,
  WorkspacePathError,
} from './workspace-files';
import {
  deleteInstantNote,
  readInstantNotes,
  resolveInstantNotesStoragePath,
  saveInstantNote,
  type InstantNoteDraft,
  type InstantNoteRecord,
} from '../shared/instant-notes';
import {
  createUserTask,
  deleteUserTask,
  readUserTasks,
  resolveUserTasksStoragePath,
  updateUserTask,
} from './user-tasks-store';
import type { UserTaskDraft, UserTaskUpdate } from '../shared/user-tasks';

const OUTPUT_CHANNEL = 'output';
const TAB_OUTPUT_CHANNEL = 'desktop-tab-output';
const TAB_TOOL_APPROVAL_STATE_CHANNEL = 'desktop-tab-tool-approval-state';
const TALK_STATE_CHANNEL = 'talk-state';
const TABS_CHANGED_CHANNEL = 'desktop-tabs-changed';

const DESKTOP_IPC_CHANNELS = [
  'desktop-tabs:list',
  'desktop-tabs:create',
  'desktop-tabs:update',
  'desktop-tabs:close',
  'get-runtime-status',
  'get-tool-approval-state',
  'get-talk-state',
  'provider-config:list',
  'provider-config:save-generic',
  'provider-config:remove-generic',
  'respond-tool-approval',
  'respond-file-review',
  'set-fast-mode',
  'respond-talk-request',
  'respond-talk-continuation',
  'list-agent-profiles',
  'start-agent-session',
  'list-agent-sessions',
  'get-session',
  'list-session-memories',
  'select-session',
  'notes:list',
  'notes:save',
  'notes:update',
  'notes:delete',
  'notes:queue-next-turn',
  'tasks:list',
  'tasks:create',
  'tasks:update',
  'tasks:delete',
  'notes:queue-subagent',
  'notes:queue-new-agent',
  'select-input-files',
  'select-workspace-directory',
  'workspace-files:list',
  'workspace-files:open',
  'submit-input',
  'cancel-active-submit',
] as const;

export interface DesktopIpcSetupOptions {
  readonly initialWorkspace?: string | null;
}

export function setupIpcHandlers(
  mainWindow: BrowserWindow,
  loopJobManager?: DesktopLoopJobManager,
  appWindow?: AppWindow,
  mcpClientManager?: McpClientManager,
  options: DesktopIpcSetupOptions = {},
): () => void {
  const config = loadAppConfig();
  const instantNotesStoragePath = resolveInstantNotesStoragePath(app.getPath('userData'));
  const userTasksStoragePath = resolveUserTasksStoragePath(app.getPath('userData'));
  const queuedNextTurnNotes: InstantNoteRecord[] = [];
  let currentDefaultTabId: string | null = null;
  let talkTabId: string | null = null;
  let cleanedUp = false;

  const emitOutput = (tabId: string, block: unknown): void => {
    if (cleanedUp || mainWindow.isDestroyed()) {
      return;
    }
    mainWindow.webContents.send(OUTPUT_CHANNEL, block);
    mainWindow.webContents.send(TAB_OUTPUT_CHANNEL, { tabId, block });
  };

  // Declared up front so the approval bridge can close over them; both are
  // assigned immediately after construction and only read at runtime.
  let manager: DesktopAgentTabManager;
  let channelService: ChannelService;

  // Mirrors tool-approval batches to every Feishu conversation bound to the
  // batch's session, so a user away from the PC can answer from their phone.
  const approvalBridge = createChannelApprovalBridge({
    getChannelTabId: () => currentDefaultTabId,
    // Synchronous: the bridge captures the owning session in the same tick the
    // batch is announced, so a slow lookup cannot retarget a stale prompt.
    getActiveSessionId: (tabId) => manager.getCachedActiveSessionId(tabId),
    listTargets: async (sessionId) => {
      const bindings = await listChannelBindingsBySession(sessionId);
      return bindings.map((binding) => ({
        channelId: binding.channelId,
        externalConversationId: binding.externalConversationId,
      }));
    },
    sendText: (target, text) =>
      channelService.send(target.channelId, {
        externalConversationId: target.externalConversationId,
        text,
      }),
    respondApproval: (response) => manager.respondToolApproval(response),
    logger: channelLogger,
  });

  manager = new DesktopAgentTabManager({
    config,
    initialWorkspace: options.initialWorkspace ?? null,
    loopJobManager,
    appWindow,
    mcpClientManager,
    reloadConfig: loadAppConfig,
    onOutput: emitOutput,
    onToolApprovalState: (tabId, state) => {
      // Fan out to bound Feishu conversations regardless of renderer liveness.
      approvalBridge.handleToolApprovalState(tabId, state);
      if (mainWindow.isDestroyed()) {
        return;
      }
      mainWindow.webContents.send(TAB_TOOL_APPROVAL_STATE_CHANNEL, { tabId, state });
    },
    onTabsChanged: (tabs) => {
      currentDefaultTabId = tabs[0]?.id ?? null;
      if (!talkTabId || !tabs.some((tab) => tab.id === talkTabId)) {
        talkTabId = currentDefaultTabId;
      }
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(TABS_CHANGED_CHANNEL, tabs);
      }
    },
  });

  if (loopJobManager) {
    loopJobManager.setCallModel((modelId, prompt) => manager.callModel(modelId, prompt));
  }

  void manager.ready().catch((error) => {
    emitOutput(currentDefaultTabId ?? 'desktop-tab-1', {
      id: `desktop-init-error-${Date.now()}`,
      type: 'error',
      title: 'Desktop Startup Error',
      content: error instanceof Error ? error.message : String(error),
      sourceRefs: [],
      createdAt: new Date().toISOString(),
      collapsed: false,
      fileChanges: [],
      messageTrace: [],
    });
  });

  const channelRuntime = createRuntimeCoordinator({
    config,
    submitInput: async (input, signal) => {
      // Route to the tab that owns `input.sessionId` when it is known; otherwise
      // fall back to the tab bound to this channel window. This keeps channel
      // input aligned with the session it targets across multiple tabs.
      const targetTabId = manager.resolveTabIdForSession(input.sessionId) ?? currentDefaultTabId;
      try {
        const response = await manager.submitInput(targetTabId, input);
        void signal;
        return response.result;
      } finally {
        // This turn has ended — drain anything queued while the runtime was busy.
        void channelService?.flushPendingInputs();
      }
    },
  });
  const channelRegistry = createChannelRegistry();
  channelService = new ChannelService({
    runtime: channelRuntime,
    registry: channelRegistry,
    createSession: async (_channelId, message) => {
      // Reuse the active session when one exists; otherwise create a real one.
      // A synthesized id (the previous fallback) is never persisted, so later
      // approval/pending lookups by session would silently miss it.
      const activeSessionId = manager.getCachedActiveSessionId(currentDefaultTabId);
      if (activeSessionId) {
        return activeSessionId;
      }
      const title = message.text ? `Channel: ${message.text.slice(0, 40)}` : 'Channel session';
      const session = await manager.createChannelSession(currentDefaultTabId, title, null);
      return session.id;
    },
    // Channel commands (/agents, /sessions, /status, ...) operate the tab that
    // owns the channel window, which is the same tab the runtime submits to.
    control: createDesktopChannelControl({
      getChannelTabId: () => currentDefaultTabId,
      stopActiveTurn: () => manager.cancelActiveSubmit(currentDefaultTabId),
      getTabState: (tabId) => manager.getTabState(tabId),
      getRuntimeStatus: (tabId) => manager.getRuntimeStatus(tabId),
      listAgentProfiles: () => manager.listAgentProfiles(),
      listAgentInstances: (tabId) => manager.listAgentInstances(tabId),
      startAgentSession: (tabId, profileId) => manager.startAgentSession(tabId, profileId),
      listAgentSessions: (tabId, agentInstanceId) => manager.listAgentSessions(tabId, agentInstanceId),
      getSession: (tabId, sessionId) => manager.getSession(tabId, sessionId),
      selectSession: (tabId, sessionId) => manager.selectSession(tabId, sessionId),
      readSessionTaskStatus: (tabId, sessionId) => manager.readSessionTaskStatus(tabId, sessionId),
      createSession: (tabId, title, agentInstanceId) => manager.createChannelSession(tabId, title, agentInstanceId),
      pendingApproval: () => approvalBridge.pendingApproval(),
      respondApproval: (decision, requestId) => approvalBridge.respondApproval(decision, requestId),
    }),
  });
  const disposeChannelIpc = registerChannelIpcHandlers(mainWindow, {
    channelService,
    testChannel: async (channelConfig: ChannelConfig) => {
      try {
        const adapter = createFeishuChannelAdapter(channelConfig);
        const result = await adapter.testConnection(channelConfig);
        adapter.dispose();
        return { ok: result.ok, error: result.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });
  loadChannelsConfig()
    .then((channelConfig) => channelService.start(channelConfig.channels))
    .catch((err) => channelLogger.error('[Channel] startup failed:', err));

  const talkService = new DesktopTalkService({
    getRuntimeStatus: async () => manager.getRuntimeStatus(talkTabId ?? currentDefaultTabId),
    executeInput: async (envelope) => manager.submitInput(talkTabId ?? currentDefaultTabId, envelope),
    publishOutput: (block) => {
      const targetTabId = talkTabId ?? currentDefaultTabId ?? 'desktop-tab-1';
      emitOutput(targetTabId, block);
    },
  });
  const disposeTalkStateListener = talkService.onStateChange((state) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send(TALK_STATE_CHANNEL, state);
    }
  });

  const flushQueuedNextTurnNotes = async (): Promise<void> => {
    while (queuedNextTurnNotes.length > 0) {
      const nextNote = queuedNextTurnNotes.shift();
      if (!nextNote) {
        return;
      }

      const runtimeStatus = await manager.getRuntimeStatus(currentDefaultTabId);
      const session = nextNote.sessionId
        ? await manager.getSession(currentDefaultTabId, nextNote.sessionId)
        : (runtimeStatus.activeSessionId ? await manager.getSession(currentDefaultTabId, runtimeStatus.activeSessionId) : null);
      const envelope: IpcInputEnvelope = {
        requestId: `instant-note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        windowId: String(mainWindow.id),
        sessionId: nextNote.sessionId ?? runtimeStatus.activeSessionId ?? null,
        inputText: nextNote.content,
        attachments: [],
        submittedAt: new Date().toISOString(),
      };

      if (session && session.messageHistory.length > 0) {
        const latestTurnIds = Array.from(new Set(
          session.messageHistory
            .map((message) => message.turnId)
            .filter((turnId): turnId is string => typeof turnId === 'string' && turnId.length > 0),
        )).slice(-20);
        if (latestTurnIds.length > 0) {
          envelope.requestId = `instant-note-${latestTurnIds[latestTurnIds.length - 1]}-${Math.random().toString(36).slice(2, 8)}`;
        }
      }

      await manager.submitInput(currentDefaultTabId, envelope);
    }
  };

  const cleanup = () => {
    if (cleanedUp) {
      return;
    }

    cleanedUp = true;
    disposeTalkStateListener();
    void talkService.dispose();
    disposeChannelIpc();
    channelService.dispose();
    channelRuntime.dispose();
    manager.dispose();
    removeDesktopIpcHandlers();
  };

  removeDesktopIpcHandlers();

  ipcMain.handle('desktop-tabs:list', async () => manager.listTabs());
  ipcMain.handle('desktop-tabs:create', async (_event, input) => manager.createTab(input ?? {}));
  ipcMain.handle('desktop-tabs:update', async (_event, input) => manager.updateTab(input));
  ipcMain.handle('desktop-tabs:close', async (_event, tabId: string) => manager.closeTab(tabId));

  ipcMain.handle('get-runtime-status', async (_event, tabId?: string | null) => manager.getRuntimeStatus(normalizeOptionalTabId(tabId)));
  ipcMain.handle('get-tool-approval-state', async (_event, tabId?: string | null) => manager.getToolApprovalState(normalizeOptionalTabId(tabId)));
  ipcMain.handle('get-talk-state', async () => talkService.getState() satisfies DesktopTalkState);

  ipcMain.handle('provider-config:list', async () => manager.listProviderConfigurations());
  ipcMain.handle('provider-config:save-generic', async (_event, input: DesktopSaveGenericProviderConfigurationInput) => {
    return manager.saveGenericProviderConfiguration(input);
  });
  ipcMain.handle('provider-config:remove-generic', async (_event, providerId: string) => {
    return manager.removeGenericProviderConfiguration(providerId);
  });

  ipcMain.handle('respond-tool-approval', async (_event, response: DesktopToolApprovalResponse) => manager.respondToolApproval(response));
  ipcMain.handle('respond-file-review', async (_event, response: DesktopFileReviewResponse) => manager.respondFileReview(response));
  ipcMain.handle('set-fast-mode', async (_event, request: DesktopFastModeRequest) => manager.setFastMode(request));

  ipcMain.handle('respond-talk-request', async (_event, response: DesktopTalkRequestResponse) => {
    talkTabId = normalizeOptionalTabId(response.tabId) ?? talkTabId ?? currentDefaultTabId;
    return talkService.respondToIncomingRequest(response);
  });
  ipcMain.handle('respond-talk-continuation', async (_event, response: DesktopTalkContinuationResponse) => {
    talkTabId = normalizeOptionalTabId(response.tabId) ?? talkTabId ?? currentDefaultTabId;
    return talkService.respondToContinuation(response);
  });

  ipcMain.handle('list-agent-profiles', async () => manager.listAgentProfiles());
  ipcMain.handle('start-agent-session', async (_event, input: string | DesktopTabAgentSessionRequest) => {
    const request = normalizeAgentSessionRequest(input);
    return manager.startAgentSession(request.tabId, request.profileId);
  });
  ipcMain.handle('list-agent-sessions', async (_event, input: string | DesktopTabAgentSessionsRequest) => {
    const request = normalizeAgentSessionsRequest(input);
    return manager.listAgentSessions(request.tabId, request.agentInstanceId);
  });
  ipcMain.handle('get-session', async (_event, input: string | DesktopTabEntityRequest) => {
    const request = normalizeTabEntityRequest(input);
    return manager.getSession(request.tabId, request.sessionId);
  });
  ipcMain.handle('list-session-memories', async (_event, input: string | DesktopTabEntityRequest) => {
    const request = normalizeTabEntityRequest(input);
    return manager.listSessionMemories(request.tabId, request.sessionId);
  });
  ipcMain.handle('select-session', async (_event, input: string | DesktopTabEntityRequest) => {
    const request = normalizeTabEntityRequest(input);
    return manager.selectSession(request.tabId, request.sessionId);
  });

  ipcMain.handle('notes:list', async () => readInstantNotes(instantNotesStoragePath));
  ipcMain.handle('notes:save', async (_event, draft: InstantNoteDraft) => {
    const runtimeStatus = await manager.getRuntimeStatus(currentDefaultTabId);
    const session = runtimeStatus.activeSessionId
      ? await manager.getSession(currentDefaultTabId, runtimeStatus.activeSessionId)
      : null;
    return saveInstantNote(instantNotesStoragePath, draft, runtimeStatus, session);
  });
  ipcMain.handle('notes:update', async (_event, payload: { id: string; content: string }) => {
    const runtimeStatus = await manager.getRuntimeStatus(currentDefaultTabId);
    const session = runtimeStatus.activeSessionId
      ? await manager.getSession(currentDefaultTabId, runtimeStatus.activeSessionId)
      : null;
    return saveInstantNote(instantNotesStoragePath, { ...payload, id: payload.id }, runtimeStatus, session);
  });
  ipcMain.handle('notes:delete', async (_event, noteId: string) => {
    await deleteInstantNote(instantNotesStoragePath, noteId);
  });
  ipcMain.handle('notes:queue-next-turn', async (_event, note: InstantNoteRecord) => {
    queuedNextTurnNotes.push(note);
    await flushQueuedNextTurnNotes();
    return { queued: true, message: '已加入下一轮对话队列' };
  });
  ipcMain.handle('notes:queue-subagent', async () => ({
    queued: false,
    message: '子 agent 入口已预留，暂未实现。',
  }));
  ipcMain.handle('notes:queue-new-agent', async () => ({
    queued: false,
    message: '新 agent 入口已预留，暂未实现。',
  }));

  ipcMain.handle('tasks:list', async () => readUserTasks(userTasksStoragePath));
  ipcMain.handle('tasks:create', async (_event, draft: UserTaskDraft) => createUserTask(userTasksStoragePath, draft));
  ipcMain.handle('tasks:update', async (_event, update: UserTaskUpdate) => updateUserTask(userTasksStoragePath, update));
  ipcMain.handle('tasks:delete', async (_event, taskId: string) => deleteUserTask(userTasksStoragePath, taskId));

  ipcMain.handle('select-input-files', async (_event, input: string | null | DesktopTabInputFilesRequest) => {
    const request = normalizeInputFilesRequest(input);
    const selection = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: ATTACHMENT_FILE_DIALOG_FILTERS,
    });

    if (selection.canceled || selection.filePaths.length === 0) {
      return [];
    }

    return ingestInputFiles({
      filePaths: selection.filePaths,
      workspaceRoot: await manager.selectInputFilesWorkspace(request.tabId),
      sessionId: request.sessionId,
    });
  });

  ipcMain.handle('select-workspace-directory', async (_event, tabId?: string | null) => {
    const runtimeStatus = await manager.getRuntimeStatus(tabId ?? currentDefaultTabId);
    const currentWorkspace = runtimeStatus.workspace?.trim();
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: 'Select workspace folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: currentWorkspace && currentWorkspace.length > 0 ? currentWorkspace : undefined,
    });

    if (selection.canceled || selection.filePaths.length === 0) {
      return null;
    }

    return selection.filePaths[0];
  });

  const resolveTabWorkspaceRoot = async (tabId?: string | null): Promise<string> => {
    const runtimeStatus = await manager.getRuntimeStatus(tabId ?? currentDefaultTabId);
    const workspace = runtimeStatus.workspace?.trim();
    if (!workspace) {
      throw new WorkspacePathError('No workspace folder is configured for this tab.');
    }
    return workspace;
  };

  const normalizeWorkspaceDirectoryRequest = (input: unknown): DesktopWorkspaceDirectoryRequest => {
    if (typeof input === 'string') {
      return { tabId: null, path: input };
    }
    if (typeof input === 'object' && input !== null) {
      const candidate = input as { tabId?: unknown; path?: unknown };
      return {
        tabId: typeof candidate.tabId === 'string' ? candidate.tabId : null,
        path: typeof candidate.path === 'string' ? candidate.path : null,
      };
    }
    return { tabId: null, path: null };
  };

  ipcMain.handle('workspace-files:list', async (_event, input: unknown): Promise<DesktopWorkspaceDirectoryListing> => {
    const request = normalizeWorkspaceDirectoryRequest(input);
    const root = await resolveTabWorkspaceRoot(request.tabId);
    return listWorkspaceDirectory(root, request.path ?? '');
  });

  ipcMain.handle('workspace-files:open', async (_event, input: unknown): Promise<DesktopWorkspaceOpenFileResult> => {
    if (typeof input !== 'object' || input === null || typeof (input as { path?: unknown }).path !== 'string') {
      throw new WorkspacePathError('No file path was provided.');
    }
    const request = input as DesktopWorkspaceOpenFileRequest;
    const root = await resolveTabWorkspaceRoot(request.tabId);
    const file = await assertWorkspaceFilePath(root, request.path);
    // Delegate to the OS default handler: Pueblo deliberately has no editor.
    const launchError = await shell.openPath(file.absolutePath);
    return {
      opened: launchError.length === 0,
      path: file.path,
      error: launchError.length > 0 ? launchError : null,
    };
  });

  ipcMain.handle('submit-input', async (_event, input: IpcInputEnvelope | DesktopTabSubmitRequest) => {
    const request = normalizeSubmitRequest(input);
    const trimmedInput = request.envelope.inputText.trim();
    if (trimmedInput.startsWith('/talkto')) {
      talkTabId = request.tabId ?? talkTabId ?? currentDefaultTabId;
      const talkResult = await talkService.handleTalkCommand(trimmedInput);
      if (!talkResult) {
        return manager.submitInput(request.tabId, request.envelope);
      }
      return {
        result: talkResult,
        blocks: [],
        runtimeStatus: await manager.getRuntimeStatus(request.tabId),
        tabId: request.tabId ?? currentDefaultTabId ?? undefined,
      };
    }

    if (!talkService.canAcceptUserInput()) {
      const result = talkService.createLockedResult();
      return {
        result,
        blocks: [],
        runtimeStatus: await manager.getRuntimeStatus(request.tabId),
        tabId: request.tabId ?? currentDefaultTabId ?? undefined,
      };
    }

    // A UI/CLI-originated turn completed — let the channel service drain any
    // inbound messages it deferred while this turn held the runtime busy.
    try {
      return await manager.submitInput(request.tabId, request.envelope);
    } finally {
      void channelService?.flushPendingInputs();
    }
  });

  ipcMain.handle('cancel-active-submit', async (_event, tabId?: string | null) => {
    await manager.cancelActiveSubmit(normalizeOptionalTabId(tabId));
  });

  mainWindow.once('closed', cleanup);
  return cleanup;
}

function removeDesktopIpcHandlers(): void {
  for (const channel of DESKTOP_IPC_CHANNELS) {
    ipcMain.removeHandler(channel);
  }
}

function normalizeOptionalTabId(tabId?: string | null): string | null {
  if (typeof tabId !== 'string') {
    return null;
  }
  const trimmed = tabId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAgentSessionRequest(input: string | DesktopTabAgentSessionRequest): DesktopTabAgentSessionRequest {
  return typeof input === 'string'
    ? { profileId: input, tabId: null }
    : input;
}

function normalizeAgentSessionsRequest(input: string | DesktopTabAgentSessionsRequest): DesktopTabAgentSessionsRequest {
  return typeof input === 'string'
    ? { agentInstanceId: input, tabId: null }
    : input;
}

function normalizeTabEntityRequest(input: string | DesktopTabEntityRequest): DesktopTabEntityRequest {
  return typeof input === 'string'
    ? { sessionId: input, tabId: null }
    : input;
}

function normalizeInputFilesRequest(input: string | null | DesktopTabInputFilesRequest): DesktopTabInputFilesRequest {
  return typeof input === 'object' && input !== null
    ? input
    : { sessionId: input, tabId: null };
}

function normalizeSubmitRequest(input: IpcInputEnvelope | DesktopTabSubmitRequest): DesktopTabSubmitRequest {
  return typeof input === 'object' && input !== null && 'envelope' in input
    ? input
    : { envelope: input, tabId: null };
}
