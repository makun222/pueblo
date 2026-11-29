import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileExplorer } from './FileExplorer';
import { ToolbarIcon } from './icons';
import type { AgentProfileTemplate, AgentSessionSummary, InputAttachmentManifest, IpcInputEnvelope, MemoryRecord, ProviderProfile, ProviderUsageStats, RendererAction, RendererExecCommand, RendererFileChange, RendererMessageTraceStep, RendererOutputBlock, Session, SessionMessage } from '../../shared/schema';
import type {
  DesktopFileReviewRequest,
  DesktopAgentTab,
  DesktopCloseTabResult,
  DesktopCreateTabInput,
  DesktopGenericProviderConfiguration,
  DesktopMenuAction,
  DesktopProviderConfigurationList,
  DesktopProviderStatus,
  DesktopRuntimeStatus,
  DesktopSaveGenericProviderConfigurationInput,
  DesktopSessionSelectionResponse,
  DesktopSubmitResponse,
  DesktopTalkActiveConversation,
  DesktopTalkContinuationPrompt,
  DesktopTalkContinuationResponse,
  DesktopTalkRequestResponse,
  DesktopTalkState,
  DesktopToolApprovalBatch,
  DesktopToolApprovalState,
  DesktopWorkspaceDirectoryListing,
  DesktopWorkspaceDirectoryRequest,
  DesktopWorkspaceOpenFileRequest,
  DesktopWorkspaceOpenFileResult,
  McpServerConfig,
  McpConnectionSummary,
  McpCredentialSaveResult,
} from '../shared/ipc-contract';
import { isTaskCancellationError } from '../../shared/task-cancellation.js';
import './styles.css';
import { McpManager } from './mcp-manager';
import puebloAvatarUrl from '../../shared/resources/e80433aa7a48c8ee1c8b59382d1a1a7e.jpg';
import { resolveAgentAvatarSrc } from './agent-avatars';

const THINKING_PLACEHOLDER = 'Thinking through the next step...';
const STREAM_CHUNK_SIZE = 24;
const STREAM_TICK_MS = 18;
const VISIBLE_TRANSCRIPT_GROUP_LIMIT = 10;
const MESSAGE_TRACE_INITIAL_STEP_LIMIT = 100;
const MESSAGE_TRACE_STEP_PAGE_SIZE = 100;
const MESSAGE_TRACE_INITIAL_MESSAGE_LIMIT = 25;
const MESSAGE_TRACE_MESSAGE_PAGE_SIZE = 25;
const ACTION_HINT_DURATION_MS = 2400;
const MAX_INPUT_HEIGHT = 120;
const TOOL_APPROVAL_SIDEBAR_MIN_WIDTH = 280;
const TOOL_APPROVAL_SIDEBAR_DEFAULT_WIDTH = 336;
const TOOL_APPROVAL_SIDEBAR_MAX_WIDTH = 560;
const EMPTY_TOOL_APPROVAL_STATE: DesktopToolApprovalState = {
  activeBatch: null,
  activeFileReview: null,
};
const EMPTY_TALK_STATE: DesktopTalkState = {
  localPid: null,
  incomingRequest: null,
  activeConversation: null,
};

interface WorkflowTodoItem {
  readonly id: string;
  readonly title: string;
}

interface UserTranscriptEntry {
  readonly id: string;
  readonly role: 'user';
  readonly content: string;
  readonly createdAt: string;
  readonly messageTrace: RendererMessageTraceStep[];
}

interface AssistantTranscriptEntry {
  readonly id: string;
  readonly role: 'assistant';
  readonly content: string;
  readonly createdAt: string;
  readonly startedAtMs?: number;
  readonly completedAtMs?: number | null;
  readonly messageTrace: RendererMessageTraceStep[];
  readonly fileChanges: RendererFileChange[];
  readonly actions?: readonly RendererAction[];
  readonly status: 'pending' | 'streaming' | 'complete' | 'cancelled';
  readonly blockType: 'task-result' | 'command-result' | 'error' | 'assistant';
}

type TranscriptEntry = UserTranscriptEntry | AssistantTranscriptEntry | RendererOutputBlock;
type ExecCommandTranscriptEntry = RendererOutputBlock & {
  readonly type: 'tool-result';
  readonly execCommand: RendererExecCommand;
};
function isExecCommandEntry(entry: TranscriptEntry): entry is ExecCommandTranscriptEntry {
  return !('role' in entry) && entry.type === 'tool-result' && Boolean(entry.execCommand);
}
interface TranscriptGroup {
  readonly id: string;
  readonly entries: TranscriptEntry[];
  readonly createdAt: string;
  readonly searchText: string;
}

type ProviderConfigMode = 'github-copilot' | 'deepseek' | 'generic-openai';
type SessionSortMode = 'updated-desc' | 'updated-asc';
const GENERIC_PROVIDER_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const EMPTY_RUNTIME_STATUS: DesktopRuntimeStatus = {
  providerId: null,
  providerName: null,
  agentProfileId: null,
  agentProfileName: null,
  agentInstanceId: null,
  modelId: null,
  modelName: null,
  workspace: null,
  activeSessionId: null,
  contextCount: {
    estimatedTokens: 0,
    contextWindowLimit: null,
    utilizationRatio: null,
    messageCount: 0,
    selectedPromptCount: 0,
    selectedMemoryCount: 0,
    derivedMemoryCount: 0,
    breakdown: {
      systemPromptTokens: 0,
      userInputTokens: 0,
      toolResultTokens: 0,
    },
  },
  modelMessageCount: 0,
  modelMessageCharCount: 0,
  providerUsageStats: {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    promptCacheHitTokens: 0,
    promptCacheMissTokens: 0,
    cachedPromptTokens: 0,
    reasoningTokens: 0,
    promptTokensSent: 0,
    cacheHitRatio: null,
  },
  providerRequestMetrics: null,
  selectedStepSummaryCount: 0,
  compactContextMode: false,
  selectedPromptCount: 0,
  selectedMemoryCount: 0,
  availableProviders: [],
  backgroundSummaryStatus: {
    state: 'idle',
    activeSummarySessionId: null,
    lastSummaryAt: null,
    lastSummaryMemoryId: null,
  },
  workflow: {
    hasActiveWorkflow: false,
    workflowId: null,
    workflowType: null,
    status: null,
    activeRoundNumber: null,
  },
  providerStatuses: {
    githubCopilot: {
      providerId: 'github-copilot',
      authState: 'missing',
      credentialSource: 'env',
      defaultModelId: null,
      credentialTarget: null,
      oauthClientIdConfigured: false,
    },
    deepseek: {
      providerId: 'deepseek',
      authState: 'missing',
      credentialSource: 'env',
      defaultModelId: null,
      credentialTarget: null,
      baseUrl: 'https://api.deepseek.com',
    },
  },
};

declare global {
  interface Window {
    electronAPI: {
      listProviderConfigurations: () => Promise<DesktopProviderConfigurationList>;
      listDesktopTabs?: () => Promise<DesktopAgentTab[]>;
      createDesktopTab?: (input?: DesktopCreateTabInput) => Promise<DesktopAgentTab>;
      updateDesktopTab?: (input: { tabId: string; profileId?: string | null; providerId?: string | null; modelId?: string | null; workspace?: string | null }) => Promise<DesktopAgentTab>;
      closeDesktopTab?: (tabId: string) => Promise<DesktopCloseTabResult>;
      onDesktopTabsChanged?: (callback: (tabs: DesktopAgentTab[]) => void) => (() => void);
      onTabOutput?: (callback: (event: { tabId: string; block: RendererOutputBlock }) => void) => (() => void);
      onTabToolApprovalState?: (callback: (event: { tabId: string; state: DesktopToolApprovalState }) => void) => (() => void);
      saveGenericProviderConfiguration: (input: DesktopSaveGenericProviderConfigurationInput) => Promise<DesktopGenericProviderConfiguration>;
      removeGenericProviderConfiguration: (providerId: string) => Promise<void>;
      submitInput: (input: IpcInputEnvelope | { tabId: string; envelope: IpcInputEnvelope }) => Promise<DesktopSubmitResponse>;
      cancelActiveSubmit: (tabId?: string) => Promise<void>;
      selectInputFiles: (input: string | null | { tabId: string; sessionId: string | null }) => Promise<InputAttachmentManifest[]>;
      selectWorkspaceDirectory?: (tabId?: string) => Promise<string | null>;
      listWorkspaceDirectory?: (request: DesktopWorkspaceDirectoryRequest) => Promise<DesktopWorkspaceDirectoryListing>;
      openWorkspaceFile?: (request: DesktopWorkspaceOpenFileRequest) => Promise<DesktopWorkspaceOpenFileResult>;
      getRuntimeStatus: (tabId?: string) => Promise<DesktopRuntimeStatus>;
      setFastMode?: (request: { tabId?: string | null; enabled: boolean }) => Promise<DesktopRuntimeStatus>;
      getToolApprovalState: (tabId?: string) => Promise<DesktopToolApprovalState>;
      getTalkState: () => Promise<DesktopTalkState>;
      respondToolApproval: (response: { tabId?: string | null; batchId: string; decision: 'allow' | 'allow-all' | 'deny'; selectedRequestIds: string[] }) => Promise<DesktopToolApprovalState>;
      respondFileReview: (response: { tabId?: string | null; reviewId: string; decision: 'keep' | 'discard' }) => Promise<DesktopToolApprovalState>;
      respondTalkRequest: (response: DesktopTalkRequestResponse) => Promise<DesktopTalkState>;
      respondTalkContinuation: (response: DesktopTalkContinuationResponse) => Promise<DesktopTalkState>;
      listAgentProfiles: () => Promise<AgentProfileTemplate[]>;
      startAgentSession: (input: string | { tabId: string; profileId: string }) => Promise<DesktopRuntimeStatus>;
      listAgentSessions: (input: string | { tabId: string; agentInstanceId: string }) => Promise<AgentSessionSummary[]>;
      getSession: (input: string | { tabId: string; sessionId: string }) => Promise<Session | null>;
      listSessionMemories: (input: string | { tabId: string; sessionId: string }) => Promise<MemoryRecord[]>;
      selectSession: (input: string | { tabId: string; sessionId: string }) => Promise<DesktopSessionSelectionResponse>;
      onMenuAction: (callback: (action: DesktopMenuAction) => void) => (() => void);
      onToolApprovalState: (callback: (state: DesktopToolApprovalState) => void) => (() => void);
      onTalkState: (callback: (state: DesktopTalkState) => void) => (() => void);
      onOutput: (callback: (event: unknown, data: RendererOutputBlock) => void) => void;
      removeAllListeners: (event: string) => void;
      focusMonitor: () => Promise<void>;
      /** MCP server management */
      mcpListServers: () => Promise<McpServerConfig[]>;
      mcpAddServer: (config: McpServerConfig) => Promise<McpServerConfig>;
      mcpUpdateServer: (config: McpServerConfig) => Promise<McpServerConfig>;
      mcpRemoveServer: (serverId: string) => Promise<void>;
      mcpRestartServer: (serverId: string) => Promise<void>;
      mcpTestConnection: (config: McpServerConfig) => Promise<{ success: boolean; toolCount: number; error?: string }>;
      mcpGetConnectionStates: () => Promise<McpConnectionSummary[]>;
      mcpListCredentials: () => Promise<string[]>;
      mcpSaveCredential: (serverId: string, value: string) => Promise<McpCredentialSaveResult>;
      mcpDeleteCredential: (serverId: string) => Promise<McpCredentialSaveResult>;
      /**
       * Main -> renderer broadcast after every MCP server mutation. The embedded
       * `McpManager` panel subscribes to it; App itself holds no server list.
       */
      onMcpServerListChanged: (listener: (servers: McpServerConfig[]) => void) => () => void;
    };
  }
}

export function App() {
  const [input, setInput] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<InputAttachmentManifest[]>([]);
  const [transcriptEntries, setTranscriptEntries] = useState<TranscriptEntry[]>([]);
  const [archivedTranscriptGroups, setArchivedTranscriptGroups] = useState<TranscriptGroup[]>([]);
  const [runtimeStatus, setRuntimeStatus] = useState<DesktopRuntimeStatus>(EMPTY_RUNTIME_STATUS);
  const [desktopTabs, setDesktopTabs] = useState<DesktopAgentTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [isCreatingTab, setIsCreatingTab] = useState(false);
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  const [isBrowsingWorkspace, setIsBrowsingWorkspace] = useState(false);
  const [agentProfiles, setAgentProfiles] = useState<AgentProfileTemplate[]>([]);
  const activeAgentProfile = useMemo<AgentProfileTemplate | null>(() => {
    const tabProfileId = desktopTabs.find((tab) => tab.id === activeTabId)?.runtimeStatus.agentProfileId ?? null;
    const profileId = tabProfileId ?? runtimeStatus.agentProfileId;
    if (!profileId) {
      return null;
    }
    return agentProfiles.find((profile) => profile.id === profileId) ?? null;
  }, [desktopTabs, activeTabId, runtimeStatus.agentProfileId, agentProfiles]);
  const activeAgentAvatarSrc = resolveAgentAvatarSrc(activeAgentProfile, puebloAvatarUrl);
  const activeAgentLabel = activeAgentProfile?.name ?? runtimeStatus.agentProfileName ?? 'Pueblo';
  const [startupError, setStartupError] = useState<string | null>(null);
  const [startingProfileId, setStartingProfileId] = useState<string | null>(null);
  const [isAgentPickerOpen, setIsAgentPickerOpen] = useState(false);
  const [isProviderConfigOpen, setIsProviderConfigOpen] = useState(false);
  const [isSessionSidebarOpen, setIsSessionSidebarOpen] = useState(false);
  const [isFileExplorerOpen, setIsFileExplorerOpen] = useState(true);
  const [isToolApprovalSidebarOpen, setIsToolApprovalSidebarOpen] = useState(true);
  const [isTodoSidebarOpen, setIsTodoSidebarOpen] = useState(true);
  const [isSessionRailCollapsed, setIsSessionRailCollapsed] = useState(false);
  const [theme, setTheme] = useState<'legacy' | 'pueblo' | 'dark'>(() => {
    if (typeof window === 'undefined') {
      return 'legacy';
    }
    const stored = window.localStorage.getItem('pueblo.theme');
    if (stored === 'legacy' || stored === 'pueblo' || stored === 'dark') {
      return stored;
    }
    if (typeof window.matchMedia !== 'function') {
      return 'legacy';
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'legacy';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('pueblo.theme', theme);
    }
  }, [theme]);
  const [providerConfigMode, setProviderConfigMode] = useState<ProviderConfigMode>('github-copilot');
  const [providerConfigError, setProviderConfigError] = useState<string | null>(null);
  const [providerConfigPending, setProviderConfigPending] = useState<string | null>(null);
  const [deepSeekApiKey, setDeepSeekApiKey] = useState('');
  const [deepSeekModelId, setDeepSeekModelId] = useState('deepseek-v4-flash');
  const [deepSeekBaseUrl, setDeepSeekBaseUrl] = useState('https://api.deepseek.com');
  const [isDeepSeekEditing, setIsDeepSeekEditing] = useState(false);
  const [isGenericProvidersLoading, setIsGenericProvidersLoading] = useState(false);
  const [genericProviderConfigurations, setGenericProviderConfigurations] = useState<DesktopGenericProviderConfiguration[]>([]);
  const [editingGenericProviderId, setEditingGenericProviderId] = useState<string | null>(null);
  const [genericProviderId, setGenericProviderId] = useState('');
  const [genericProviderDisplayName, setGenericProviderDisplayName] = useState('');
  const [genericProviderBaseUrl, setGenericProviderBaseUrl] = useState(GENERIC_PROVIDER_DEFAULT_BASE_URL);
  const [genericProviderApiKey, setGenericProviderApiKey] = useState('');
  const [genericProviderModelsInput, setGenericProviderModelsInput] = useState('');
  const [genericProviderDefaultModelId, setGenericProviderDefaultModelId] = useState('');
  const [genericProviderEnabled, setGenericProviderEnabled] = useState(true);
  const [genericProviderSetAsDefault, setGenericProviderSetAsDefault] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submittingTabIds, setSubmittingTabIds] = useState<Set<string>>(new Set());
  const [agentSessions, setAgentSessions] = useState<AgentSessionSummary[]>([]);
  const [activeSessionDetails, setActiveSessionDetails] = useState<Session | null>(null);
  const [selectedSidebarSessionId, setSelectedSidebarSessionId] = useState<string | null>(null);
  const [sessionSearchQuery, setSessionSearchQuery] = useState('');
  const [sessionSortMode, setSessionSortMode] = useState<SessionSortMode>('updated-desc');
  const [isNewSessionComposerOpen, setIsNewSessionComposerOpen] = useState(false);
  const [newSessionTitle, setNewSessionTitle] = useState('');
  const [sessionPanelError, setSessionPanelError] = useState<string | null>(null);
  const [sessionInspectorSession, setSessionInspectorSession] = useState<AgentSessionSummary | null>(null);
  const [sessionInspectorMemories, setSessionInspectorMemories] = useState<MemoryRecord[]>([]);
  const [activeSessionMemories, setActiveSessionMemories] = useState<MemoryRecord[]>([]);
  const [toolApprovalState, setToolApprovalState] = useState<DesktopToolApprovalState>(EMPTY_TOOL_APPROVAL_STATE);
  const [talkState, setTalkState] = useState<DesktopTalkState>(EMPTY_TALK_STATE);
  const [selectedToolApprovalIds, setSelectedToolApprovalIds] = useState<string[]>([]);
  const [hasEditedToolApprovalSelection, setHasEditedToolApprovalSelection] = useState(false);
  const [isResolvingToolApproval, setIsResolvingToolApproval] = useState(false);
  const [isFastModeUpdating, setIsFastModeUpdating] = useState(false);
  const [isResolvingFileReview, setIsResolvingFileReview] = useState(false);
  const [isRespondingTalkRequest, setIsRespondingTalkRequest] = useState(false);
  const [isRespondingTalkContinuation, setIsRespondingTalkContinuation] = useState(false);
  const [sessionInspectorError, setSessionInspectorError] = useState<string | null>(null);
  const [isSessionInspectorLoading, setIsSessionInspectorLoading] = useState(false);
  const [isSessionSelecting, setIsSessionSelecting] = useState(false);
  const [selectedFileChange, setSelectedFileChange] = useState<RendererFileChange | null>(null);
  const [transcriptSearchInput, setTranscriptSearchInput] = useState('');
  const [transcriptSearchTerm, setTranscriptSearchTerm] = useState('');
  const [isTranscriptHistoryExpanded, setIsTranscriptHistoryExpanded] = useState(false);
  const [isContextBreakdownOpen, setIsContextBreakdownOpen] = useState(false);
  const [isMcpManagerOpen, setIsMcpManagerOpen] = useState(false);
  const [toolApprovalSidebarWidth, setToolApprovalSidebarWidth] = useState(TOOL_APPROVAL_SIDEBAR_DEFAULT_WIDTH);
  const [isResizingToolApprovalSidebar, setIsResizingToolApprovalSidebar] = useState(false);
  const [activeAnswerTimer, setActiveAnswerTimer] = useState<{ entryId: string; startedAtMs: number } | null>(null);
  const [answerTimerNowMs, setAnswerTimerNowMs] = useState(() => Date.now());
  const [actionInputHint, setActionInputHint] = useState<string | null>(null);
  const runtimeStatusRef = useRef(runtimeStatus);
  const activeTabIdRef = useRef<string | null>(null);
  const submittingTabIdsRef = useRef<Set<string>>(new Set());
  const selectedToolApprovalIdsRef = useRef<string[]>([]);
  const pendingAssistantEntryIdRef = useRef<string | null>(null);
  const pendingAssistantDraftRef = useRef('');
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamRunIdRef = useRef(0);
  const actionHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const outputPaneRef = useRef<HTMLElement | null>(null);
  const toolApprovalSidebarRef = useRef<HTMLElement | null>(null);
  const contextBreakdownRef = useRef<HTMLDivElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const setTabSubmitting = (tabId: string | null, submitting: boolean) => {
    if (!tabId) {
      setIsSubmitting(submitting);
      return;
    }

    const next = new Set(submittingTabIdsRef.current);
    if (submitting) {
      next.add(tabId);
    } else {
      next.delete(tabId);
    }
    submittingTabIdsRef.current = next;
    setSubmittingTabIds(next);
    if (activeTabIdRef.current === tabId) {
      setIsSubmitting(submitting);
    }
  };

  const refreshActiveSessionMemories = async (sessionId: string | null, tabId = activeTabIdRef.current) => {
    if (!sessionId) {
      setActiveSessionMemories([]);
      return;
    }

    try {
      const memories = await window.electronAPI.listSessionMemories(tabId ? { tabId, sessionId } : sessionId);
      setActiveSessionMemories(memories);
    } catch {
      setActiveSessionMemories([]);
    }
  };

  useEffect(() => {
    const loadTab = (tabId: string | null) => void window.electronAPI.getRuntimeStatus(tabId ?? undefined).then((status) => {
      setRuntimeStatus(status);
      void refreshAgentSessions(status, { hydrateCurrentSession: true }, tabId);
      void refreshActiveSessionMemories(status.activeSessionId, tabId);
    }).catch(() => {
      setRuntimeStatus(EMPTY_RUNTIME_STATUS);
    });
    const loadTabs = async () => {
      if (!window.electronAPI.listDesktopTabs) {
        loadTab(null);
        return;
      }
      const tabs = await window.electronAPI.listDesktopTabs();
      setDesktopTabs(tabs);
      const tabId = tabs[0]?.id ?? null;
      activeTabIdRef.current = tabId;
      setActiveTabId(tabId);
      loadTab(tabId);
      void window.electronAPI.getToolApprovalState(tabId ?? undefined).then(setToolApprovalState).catch(() => setToolApprovalState(EMPTY_TOOL_APPROVAL_STATE));
    };
    void loadTabs().catch((error) => setStartupError(error instanceof Error ? error.message : 'Failed to load agent tabs.'));
    const hasTabApprovalEvents = typeof window.electronAPI.onTabToolApprovalState === 'function';
    if (!hasTabApprovalEvents) {
      void window.electronAPI.getToolApprovalState().then(setToolApprovalState).catch(() => {
        setToolApprovalState(EMPTY_TOOL_APPROVAL_STATE);
      });
    }
    if (typeof window.electronAPI.getTalkState === 'function') {
      void window.electronAPI.getTalkState().then(setTalkState).catch(() => {
        setTalkState(EMPTY_TALK_STATE);
      });
    }
    void window.electronAPI.listAgentProfiles().then(setAgentProfiles).catch((error) => {
      setStartupError(error instanceof Error ? error.message : 'Failed to load agent profiles.');
    });
    const disposeTabToolApprovalListener = window.electronAPI.onTabToolApprovalState
      ? window.electronAPI.onTabToolApprovalState(({ tabId, state }) => {
        if (tabId === activeTabIdRef.current) {
          setToolApprovalState(state);
        }
      })
      : () => {};
    const disposeToolApprovalListener = !hasTabApprovalEvents
      ? window.electronAPI.onToolApprovalState((state) => {
        setToolApprovalState(state);
      })
      : () => {};
    const disposeTalkStateListener = typeof window.electronAPI.onTalkState === 'function'
      ? window.electronAPI.onTalkState((state) => {
        setTalkState(state);
      })
      : () => {};

    const handleOutput = (data: RendererOutputBlock) => {
      if (data.type === 'system' && data.title === 'Assistant Draft') {
        appendPendingAssistantDraft(data.content);
        return;
      }

      if (data.type === 'system' && data.title === 'Agent Activity') {
        void window.electronAPI.getRuntimeStatus(activeTabIdRef.current ?? undefined).then(setRuntimeStatus).catch(() => {});
        updatePendingAssistantProgress(data.content);
        return;
      }

      if (!shouldDisplayRendererBlock(data)) {
        return;
      }

      if (isAnswerBlock(data) && pendingAssistantEntryIdRef.current) {
        streamAssistantResponse(data);
        setTabSubmitting(activeTabIdRef.current, false);
        return;
      }

      updateTranscriptEntries((previous) => upsertRendererBlock(previous, data));
    };
    const disposeTabListener = window.electronAPI.onTabOutput
      ? window.electronAPI.onTabOutput(({ tabId, block }) => {
        if (tabId === activeTabIdRef.current) handleOutput(block);
      })
      : () => {};
    if (!window.electronAPI.onTabOutput) {
      window.electronAPI.onOutput((_event, data) => handleOutput(data));
    }
    const disposeTabsChanged = window.electronAPI.onDesktopTabsChanged?.(setDesktopTabs) ?? (() => {});

    return () => {
      if (streamTimerRef.current) {
        clearTimeout(streamTimerRef.current);
        streamTimerRef.current = null;
      }
      disposeTabToolApprovalListener();
      disposeToolApprovalListener();
      disposeTalkStateListener();
      disposeTabListener();
      disposeTabsChanged();
      window.electronAPI.removeAllListeners('output');
    };
  }, []);

  useEffect(() => {
    const activeBatchId = toolApprovalState.activeBatch?.id ?? null;

    if (!activeBatchId) {
      setSelectedToolApprovalIds([]);
      selectedToolApprovalIdsRef.current = [];
      setHasEditedToolApprovalSelection(false);
      setIsResolvingToolApproval(false);
      return;
    }

    const nextSelectedIds = toolApprovalState.activeBatch?.requests.map((request) => request.id) ?? [];
    setSelectedToolApprovalIds(nextSelectedIds);
    selectedToolApprovalIdsRef.current = nextSelectedIds;
    setHasEditedToolApprovalSelection(false);
    setIsToolApprovalSidebarOpen(true);
    setIsResolvingToolApproval(false);
  }, [toolApprovalState.activeBatch?.id]);

  useEffect(() => {
    if (!toolApprovalState.activeFileReview) {
      setIsResolvingFileReview(false);
      return;
    }

    setIsToolApprovalSidebarOpen(true);
    setIsResolvingFileReview(false);
  }, [toolApprovalState.activeFileReview?.id]);

  useEffect(() => {
    if (!talkState.incomingRequest) {
      setIsRespondingTalkRequest(false);
    }
  }, [talkState.incomingRequest?.conversationId]);

  useEffect(() => {
    if (!talkState.activeConversation?.continuationPrompt) {
      setIsRespondingTalkContinuation(false);
    }
  }, [talkState.activeConversation?.conversationId, talkState.activeConversation?.continuationPrompt?.roundCount]);

  useEffect(() => {
    runtimeStatusRef.current = runtimeStatus;
  }, [runtimeStatus]);
  useEffect(() => {
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);
  useEffect(() => {
    setWorkspaceDraft(runtimeStatus.workspace ?? '');
  }, [activeTabId, runtimeStatus.workspace]);

  useEffect(() => () => {
    if (actionHintTimerRef.current) {
      clearTimeout(actionHintTimerRef.current);
      actionHintTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!activeAnswerTimer) {
      return;
    }

    setAnswerTimerNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setAnswerTimerNowMs(Date.now());
    }, 100);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [activeAnswerTimer]);

  useEffect(() => {
    setTranscriptSearchInput('');
    setTranscriptSearchTerm('');
    setIsTranscriptHistoryExpanded(false);
    setIsContextBreakdownOpen(false);
    setPendingAttachments([]);
    setActionInputHint(null);
  }, [runtimeStatus.activeSessionId]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [transcriptEntries]);

  useEffect(() => {
    if (!isResizingToolApprovalSidebar) {
      return;
    }

    const handleMouseMove = (event: MouseEvent) => {
      const sidebarRect = toolApprovalSidebarRef.current?.getBoundingClientRect();
      if (!sidebarRect) {
        return;
      }

      setToolApprovalSidebarWidth(clampToolApprovalSidebarWidth(sidebarRect.right - event.clientX));
    };

    const stopResizing = () => {
      setIsResizingToolApprovalSidebar(false);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', stopResizing);

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', stopResizing);
    };
  }, [isResizingToolApprovalSidebar]);

  useEffect(() => {
    if (!isContextBreakdownOpen) {
      return;
    }

    const handleMouseDown = (event: MouseEvent) => {
      if (!contextBreakdownRef.current?.contains(event.target as Node)) {
        setIsContextBreakdownOpen(false);
      }
    };

    window.addEventListener('mousedown', handleMouseDown);

    return () => {
      window.removeEventListener('mousedown', handleMouseDown);
    };
  }, [isContextBreakdownOpen]);

  useEffect(() => {
    const disposeMenuAction = window.electronAPI.onMenuAction((action) => {
      if (action === 'show-monitor') {
        window.electronAPI.focusMonitor();
        return;
      }

      const currentRuntimeStatus = runtimeStatusRef.current;

      if (action === 'configure-provider') {
        const activeProviderId = currentRuntimeStatus.providerId;
        const nextMode: ProviderConfigMode = activeProviderId === 'deepseek'
          ? 'deepseek'
          : activeProviderId === 'github-copilot' || !activeProviderId
            ? 'github-copilot'
            : 'generic-openai';

        setProviderConfigError(null);
        setProviderConfigMode(nextMode);
        setIsDeepSeekEditing((nextMode === 'deepseek'
          ? (currentRuntimeStatus.providerStatuses?.deepseek?.authState ?? 'missing') !== 'configured'
          : false));
        if (nextMode === 'generic-openai') {
          resetGenericProviderForm();
          void loadProviderConfigurations();
        }
        setIsProviderConfigOpen(true);
        setIsAgentPickerOpen(false);
        return;
      }

      if (action === 'new-conversation') {
        console.log('TODO: implement new conversation');
        return;
      }

      if (action === 'show-tool-approvals') {
        console.log('TODO: implement instrumentation panel');
        return;
      }

      if (action === 'open-mcp-manager') {
        setIsMcpManagerOpen(true);
        return;
      }
      if (action === 'open-cron-scheduler') {
        console.log('TODO: implement Cron Scheduler');
        return;
      }
      if (action === 'open-hooks') {
        console.log('TODO: implement Hooks');
        return;
      }


      // default: switch-agent
      setStartupError(null);
      setIsAgentPickerOpen(true);
      setIsProviderConfigOpen(false);
    });

    return () => {
      disposeMenuAction();
    };
  }, []);

  const appendErrorBlock = (title: string, message: string) => {
    updateTranscriptEntries((previous) => [
      ...previous,
      {
        id: `${new Date().toISOString()}-${Math.random().toString(16).slice(2)}`,
        type: 'error',
        title,
        content: message,
        collapsed: false,
        messageTrace: [],
        fileChanges: [],
        sourceRefs: [],
        createdAt: new Date().toISOString(),
      },
    ]);
  };

  const updateTranscriptEntries = (updater: (previous: TranscriptEntry[]) => TranscriptEntry[]) => {
    setTranscriptEntries((previous) => {
      const nextEntries = updater(previous);
      const nextPartition = partitionTranscriptEntries(nextEntries);

      if (nextPartition.archivedGroups.length > 0) {
        setArchivedTranscriptGroups((previousGroups) => [...previousGroups, ...nextPartition.archivedGroups]);
      }

      return nextPartition.visibleEntries;
    });
  };

  const hydrateSessionTranscript = (session: Session | null) => {
    setActiveSessionDetails(session);

    if (!session) {
      setArchivedTranscriptGroups([]);
      setTranscriptEntries([]);
      return;
    }

    const nextTranscript = partitionTranscriptEntries(createTranscriptEntriesFromSession(session));
    setArchivedTranscriptGroups(nextTranscript.archivedGroups);
    setTranscriptEntries(nextTranscript.visibleEntries);
  };

  const refreshAgentSessions = async (
    nextRuntimeStatus: DesktopRuntimeStatus,
    options: { hydrateCurrentSession?: boolean } = {},
    tabId = activeTabIdRef.current,
  ) => {
    const agentInstanceId = nextRuntimeStatus.agentInstanceId;

    if (!agentInstanceId) {
      setAgentSessions([]);
      setSelectedSidebarSessionId(null);
      setSessionPanelError(null);
      setActiveSessionMemories([]);
      if (options.hydrateCurrentSession) {
        hydrateSessionTranscript(null);
      }
      return;
    }

    try {
      const sessions = await window.electronAPI.listAgentSessions(tabId ? { tabId, agentInstanceId } : agentInstanceId);
      setAgentSessions(sessions);
      setSessionPanelError(null);

      if (options.hydrateCurrentSession) {
        const activeSessionSummary = sessions.find((session) => session.id === nextRuntimeStatus.activeSessionId) ?? null;
        setSelectedSidebarSessionId(activeSessionSummary?.id ?? null);
        const activeSession = activeSessionSummary
          ? await window.electronAPI.getSession(tabId ? { tabId, sessionId: activeSessionSummary.id } : activeSessionSummary.id)
          : null;
        hydrateSessionTranscript(activeSession);
      } else if (!sessions.some((session) => session.id === selectedSidebarSessionId)) {
        setSelectedSidebarSessionId(nextRuntimeStatus.activeSessionId ?? sessions[0]?.id ?? null);
      }
    } catch (error) {
      setSessionPanelError(error instanceof Error ? error.message : 'Failed to load sessions.');
      setAgentSessions([]);
    }
  };

  const appendPendingAssistantEntry = (createdAt: string): string => {
    const assistantEntryId = `${createdAt}-assistant-${Math.random().toString(16).slice(2)}`;
    const startedAtMs = Date.now();
    pendingAssistantEntryIdRef.current = assistantEntryId;
    pendingAssistantDraftRef.current = '';
    setActiveAnswerTimer({ entryId: assistantEntryId, startedAtMs });
    updateTranscriptEntries((previous) => [
      ...previous,
      {
        id: assistantEntryId,
        role: 'assistant',
        content: THINKING_PLACEHOLDER,
        createdAt,
        startedAtMs,
        completedAtMs: null,
        messageTrace: [],
        fileChanges: [],
        status: 'pending',
        blockType: 'task-result',
      },
    ]);
    return assistantEntryId;
  };

  const appendPendingAssistantDraft = (delta: string) => {
    const assistantEntryId = pendingAssistantEntryIdRef.current;
    if (!assistantEntryId || !delta) {
      return;
    }

    pendingAssistantDraftRef.current += delta;

    updateTranscriptEntries((previous) => previous.map((entry) => {
      if (!('role' in entry) || entry.role !== 'assistant' || entry.id !== assistantEntryId) {
        return entry;
      }

      return {
        ...entry,
        content: pendingAssistantDraftRef.current,
        status: 'streaming',
      };
    }));
  };

  const updatePendingAssistantProgress = (message: string) => {
    const assistantEntryId = pendingAssistantEntryIdRef.current;
    if (!assistantEntryId) {
      return;
    }

    updateTranscriptEntries((previous) => previous.map((entry) => {
      if (!('role' in entry) || entry.role !== 'assistant' || entry.id !== assistantEntryId || entry.status !== 'pending') {
        return entry;
      }

      return {
        ...entry,
        content: `${THINKING_PLACEHOLDER}\n\n${message}`,
      };
    }));
  };

  const streamAssistantResponse = (block: RendererOutputBlock) => {
    const assistantEntryId = pendingAssistantEntryIdRef.current;
    if (!assistantEntryId) {
      updateTranscriptEntries((previous) => upsertRendererBlock(previous, block));
      return;
    }

    if (!isAnswerBlock(block)) {
      updateTranscriptEntries((previous) => upsertRendererBlock(previous, block));
      return;
    }

    const answerBlockType = block.type;
    const initialCursor = pendingAssistantDraftRef.current && block.content.startsWith(pendingAssistantDraftRef.current)
      ? pendingAssistantDraftRef.current.length
      : 0;

    if (initialCursor === 0) {
      pendingAssistantDraftRef.current = '';
    }

    streamRunIdRef.current += 1;
    const currentRunId = streamRunIdRef.current;

    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }

    const streamFrame = (cursor: number) => {
      if (streamRunIdRef.current !== currentRunId) {
        return;
      }

      const nextCursor = Math.min(cursor + STREAM_CHUNK_SIZE, block.content.length);
      const nextContent = block.content.slice(0, nextCursor);
      pendingAssistantDraftRef.current = nextContent;

      updateTranscriptEntries((previous) => previous.map((entry) => {
        if (!('role' in entry) || entry.role !== 'assistant' || entry.id !== assistantEntryId) {
          return entry;
        }

        return {
          ...entry,
          content: nextContent,
          messageTrace: block.messageTrace,
          fileChanges: block.fileChanges,
          actions: block.actions,
          status: nextCursor >= block.content.length ? 'complete' : 'streaming',
          completedAtMs: nextCursor >= block.content.length ? Date.now() : null,
          blockType: answerBlockType,
        };
      }));

      if (nextCursor >= block.content.length) {
        pendingAssistantEntryIdRef.current = null;
        pendingAssistantDraftRef.current = '';
        setActiveAnswerTimer(null);
        streamTimerRef.current = null;
        return;
      }

      streamTimerRef.current = setTimeout(() => {
        streamFrame(nextCursor);
      }, STREAM_TICK_MS);
    };

    if (initialCursor >= block.content.length) {
      updateTranscriptEntries((previous) => previous.map((entry) => {
        if (!('role' in entry) || entry.role !== 'assistant' || entry.id !== assistantEntryId) {
          return entry;
        }

        return {
          ...entry,
          content: block.content,
          messageTrace: block.messageTrace,
          fileChanges: block.fileChanges,
          actions: block.actions,
          status: 'complete',
          completedAtMs: Date.now(),
          blockType: answerBlockType,
        };
      }));
      pendingAssistantEntryIdRef.current = null;
      pendingAssistantDraftRef.current = '';
      setActiveAnswerTimer(null);
      return;
    }

    streamFrame(initialCursor);
  };

  const executeInput = async (
    submittedInput: string,
    options: { recordUserEntry: boolean; attachments?: InputAttachmentManifest[] } = { recordUserEntry: true },
  ) => {
    const trimmedInput = submittedInput.trim();
    const requestTabId = activeTabIdRef.current;
    const requestRuntimeStatus = runtimeStatusRef.current;

    if (!trimmedInput || !requestRuntimeStatus.agentProfileId || !requestRuntimeStatus.activeSessionId) {
      return null;
    }

    const createdAt = new Date().toISOString();
    const transcriptEntryId = `${createdAt}-${Math.random().toString(16).slice(2)}`;
    const shouldShowPendingAssistant = options.recordUserEntry && !trimmedInput.startsWith('/');
    let assistantEntryId: string | null = null;

    try {
      if (options.recordUserEntry) {
        updateTranscriptEntries((previous) => [
          ...previous,
          {
            id: transcriptEntryId,
            role: 'user',
            content: trimmedInput,
            createdAt,
            messageTrace: [],
          },
        ]);

        if (shouldShowPendingAssistant) {
          assistantEntryId = appendPendingAssistantEntry(createdAt);
        }
      }

      setTabSubmitting(requestTabId, true);
      const envelope = createRendererInputEnvelope({
        inputText: trimmedInput,
        sessionId: requestRuntimeStatus.activeSessionId,
        attachments: options.attachments ?? [],
      });
      const response = await window.electronAPI.submitInput(requestTabId ? { tabId: requestTabId, envelope } : envelope);
      if (assistantEntryId && !response.blocks.some((block) => isAnswerBlock(block))) {
        pendingAssistantEntryIdRef.current = null;
        pendingAssistantDraftRef.current = '';
        setActiveAnswerTimer(null);
        updateTranscriptEntries((previous) => previous.filter((entry) => !('role' in entry) || entry.id !== assistantEntryId));
      }

      const shouldHydrateCurrentSession = response.runtimeStatus.activeSessionId !== requestRuntimeStatus.activeSessionId;
      if (requestTabId === activeTabIdRef.current) {
        setRuntimeStatus(response.runtimeStatus);
      }
      if ((options.attachments ?? []).length > 0 && requestTabId === activeTabIdRef.current) {
        setPendingAttachments([]);
      }
      if (requestTabId === activeTabIdRef.current) {
        void refreshAgentSessions(response.runtimeStatus, { hydrateCurrentSession: shouldHydrateCurrentSession }, requestTabId);
        void refreshActiveSessionMemories(response.runtimeStatus.activeSessionId, requestTabId);
      }
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';

      if (isTaskCancellationError(error)) {
        // User cancelled: preserve the assistant entry with whatever content has streamed.
        // Just clean up pending refs and timer; setIsSubmitting(false) happens in finally.
        if (assistantEntryId) {
          pendingAssistantEntryIdRef.current = null;
          pendingAssistantDraftRef.current = '';
          setActiveAnswerTimer(null);
          updateTranscriptEntries((previous) => previous.map((entry) => {
            if (!('role' in entry) || entry.role !== 'assistant' || entry.id !== assistantEntryId) {
              return entry;
            }
            return {
              ...entry,
              content: entry.content.trim().length > 0
                ? `${entry.content}\n\n[Task cancelled. Partial output preserved.]`
                : 'Task cancelled before any assistant output was available.',
              status: 'cancelled',
              completedAtMs: Date.now(),
              blockType: 'assistant',
            };
          }));
        }
        return null;
      }

      if (assistantEntryId) {
        pendingAssistantEntryIdRef.current = null;
        pendingAssistantDraftRef.current = '';
        setActiveAnswerTimer(null);
        updateTranscriptEntries((previous) => previous.map((entry) => {
          if (!('role' in entry) || entry.role !== 'assistant' || entry.id !== assistantEntryId) {
            return entry;
          }

          return {
            ...entry,
            content: message,
            status: 'complete',
            completedAtMs: Date.now(),
            blockType: 'error',
          };
        }));
      }

      updateTranscriptEntries((previous) => [
        ...previous,
        {
          id: `${createdAt}-${Math.random().toString(16).slice(2)}`,
          type: 'error',
          title: 'Submission Error',
          content: message,
          collapsed: false,
          messageTrace: [],
          fileChanges: [],
          sourceRefs: [],
          createdAt,
        },
      ]);

      return null;
    } finally {
      setTabSubmitting(requestTabId, false);
    }
  };

  useEffect(() => {
    const el = inputRef.current;
    if (!el) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  }, [input]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const submittedInput = input;
    const trimmedInput = submittedInput.trim();

    if (!trimmedInput || needsAgentSelection || isSubmitting) {
      return;
    }

    setActionInputHint(null);
    setInput('');
    await executeInput(submittedInput, { recordUserEntry: true, attachments: pendingAttachments });
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit(e as unknown as React.FormEvent);
    }
  };

  const handleActionClick = (prompt: string) => {
    setInput(prompt);
    setActionInputHint('Suggested next step loaded. Press Enter to send.');
    if (actionHintTimerRef.current) {
      clearTimeout(actionHintTimerRef.current);
    }
    actionHintTimerRef.current = setTimeout(() => {
      setActionInputHint(null);
      actionHintTimerRef.current = null;
    }, ACTION_HINT_DURATION_MS);

    inputRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    inputRef.current?.focus({ preventScroll: true });
    window.requestAnimationFrame(() => {
      const field = inputRef.current;
      if (!field) {
        return;
      }

      field.setSelectionRange(prompt.length, prompt.length);
    });
  };

  const handleStartAgentSession = async (profileId: string) => {
    setStartingProfileId(profileId);
    setStartupError(null);

    try {
      const nextRuntimeStatus = await window.electronAPI.startAgentSession(
        activeTabIdRef.current ? { tabId: activeTabIdRef.current, profileId } : profileId,
      );
      setInput('');
      setRuntimeStatus(nextRuntimeStatus);
      await refreshAgentSessions(nextRuntimeStatus, { hydrateCurrentSession: true }, activeTabIdRef.current);
      await refreshActiveSessionMemories(nextRuntimeStatus.activeSessionId, activeTabIdRef.current);
      setIsAgentPickerOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to start agent session.';
      setStartupError(message);
      appendErrorBlock('Agent Switch Error', message);
    } finally {
      setStartingProfileId(null);
    }
  };

  const handleSelectTab = async (tabId: string) => {
    if (tabId === activeTabIdRef.current) {
      return;
    }

    activeTabIdRef.current = tabId;
    setActiveTabId(tabId);
    setIsSubmitting(submittingTabIds.has(tabId) || submittingTabIdsRef.current.has(tabId));
    setInput('');
    setPendingAttachments([]);
    setActiveSessionDetails(null);
    hydrateSessionTranscript(null);
    setToolApprovalState(EMPTY_TOOL_APPROVAL_STATE);
    pendingAssistantEntryIdRef.current = null;
    pendingAssistantDraftRef.current = '';
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }

    try {
      const [status, approvalState] = await Promise.all([
        window.electronAPI.getRuntimeStatus(tabId),
        window.electronAPI.getToolApprovalState(tabId),
      ]);
      setRuntimeStatus(status);
      setWorkspaceDraft(status.workspace ?? '');
      setToolApprovalState(approvalState);
      await refreshAgentSessions(status, { hydrateCurrentSession: true }, tabId);
      await refreshActiveSessionMemories(status.activeSessionId, tabId);
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to activate agent tab.');
    }
  };

  const handleCreateTab = async () => {
    if (isCreatingTab || !window.electronAPI.createDesktopTab || desktopTabs.length >= agentProfiles.length) {
      if (agentProfiles.length > 0 && desktopTabs.length >= agentProfiles.length) {
        setStartupError('Each agent profile can only be used by one tab. Close a tab before adding another.');
      }
      return;
    }

    setIsCreatingTab(true);
    try {
      const tab = await window.electronAPI.createDesktopTab();
      await handleSelectTab(tab.id);
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to create agent tab.');
    } finally {
      setIsCreatingTab(false);
    }
  };

  const handleCloseTab = async (tabId: string) => {
    if (!window.electronAPI.closeDesktopTab) {
      return;
    }

    try {
      const result = await window.electronAPI.closeDesktopTab(tabId);
      setDesktopTabs(result.tabs);
      if (tabId === activeTabIdRef.current && result.fallbackTabId) {
        await handleSelectTab(result.fallbackTabId);
      }
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to close agent tab.');
    }
  };

  const persistWorkspace = async (workspace: string) => {
    const tabId = activeTabIdRef.current;
    const updateDesktopTab = window.electronAPI.updateDesktopTab;
    if (!tabId || !workspace || !updateDesktopTab) {
      setWorkspaceDraft(runtimeStatus.workspace ?? '');
      return;
    }

    try {
      const tab = await updateDesktopTab({ tabId, workspace });
      setDesktopTabs((tabs) => tabs.map((current) => current.id === tab.id ? tab : current));
      setRuntimeStatus(tab.runtimeStatus);
      setWorkspaceDraft(tab.runtimeStatus.workspace ?? '');
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to set workspace.');
      setWorkspaceDraft(runtimeStatus.workspace ?? '');
    }
  };

  const handleWorkspaceUpdate = async () => {
    await persistWorkspace(workspaceDraft.trim());
  };

  const handleBrowseWorkspace = async () => {
    const tabId = activeTabIdRef.current;
    const selectWorkspaceDirectory = window.electronAPI.selectWorkspaceDirectory;
    if (!tabId || !selectWorkspaceDirectory || isBrowsingWorkspace) {
      return;
    }

    setIsBrowsingWorkspace(true);
    try {
      const selected = await selectWorkspaceDirectory(tabId);
      if (!selected) {
        return;
      }
      setWorkspaceDraft(selected);
      await persistWorkspace(selected);
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to choose workspace folder.');
    } finally {
      setIsBrowsingWorkspace(false);
    }
  };

  const fastModeEnabled = Boolean(runtimeStatus.autoApproveTools);
  const handleToggleFastMode = async () => {
    const tabId = activeTabIdRef.current;
    if (!tabId || isFastModeUpdating || !window.electronAPI.setFastMode) {
      return;
    }

    setIsFastModeUpdating(true);
    try {
      const nextStatus = await window.electronAPI.setFastMode({ tabId, enabled: !fastModeEnabled });
      setRuntimeStatus(nextStatus);
      setDesktopTabs((tabs) => tabs.map((tab) => tab.id === tabId ? { ...tab, runtimeStatus: nextStatus } : tab));
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to toggle fast mode.');
    } finally {
      setIsFastModeUpdating(false);
    }
  };

  const handleOpenSessionInspector = async (session: AgentSessionSummary) => {
    setSessionInspectorSession(session);
    setSessionInspectorMemories([]);
    setSessionInspectorError(null);
    setIsSessionInspectorLoading(true);

    try {
      const memories = await window.electronAPI.listSessionMemories(
        activeTabIdRef.current ? { tabId: activeTabIdRef.current, sessionId: session.id } : session.id,
      );
      setSessionInspectorMemories(memories);
    } catch (error) {
      setSessionInspectorError(error instanceof Error ? error.message : 'Failed to load session memories.');
    } finally {
      setIsSessionInspectorLoading(false);
    }
  };

  const handleCloseSessionInspector = () => {
    setSessionInspectorSession(null);
    setSessionInspectorMemories([]);
    setSessionInspectorError(null);
    setIsSessionInspectorLoading(false);
    setIsSessionSelecting(false);
  };

  const handleSelectInspectedSession = async () => {
    if (!sessionInspectorSession) {
      return;
    }

    setIsSessionSelecting(true);
    setSessionInspectorError(null);

    try {
      const response = await window.electronAPI.selectSession(
        activeTabIdRef.current ? { tabId: activeTabIdRef.current, sessionId: sessionInspectorSession.id } : sessionInspectorSession.id,
      );
      setRuntimeStatus(response.runtimeStatus);
      setSelectedSidebarSessionId(response.session?.id ?? response.runtimeStatus.activeSessionId);
      hydrateSessionTranscript(response.session);
      await refreshAgentSessions(response.runtimeStatus);
      await refreshActiveSessionMemories(response.runtimeStatus.activeSessionId);
      handleCloseSessionInspector();
    } catch (error) {
      setSessionInspectorError(error instanceof Error ? error.message : 'Failed to switch session.');
    } finally {
      setIsSessionSelecting(false);
    }
  };

  const handleProviderSelection = async (providerId: string) => {
    if (!providerId || providerId === runtimeStatus.providerId) {
      return;
    }

    const response = await executeInput(`/model ${providerId}`, { recordUserEntry: false });

    if (!response || !response.result.ok) {
      const message = response?.result.message ?? 'Failed to switch provider.';
      setStartupError(message);
      appendErrorBlock('Provider Switch Error', message);
      return;
    }

    setStartupError(null);
  };

  const handleCreateSessionFromSidebar = async () => {
    if (isSubmitting || needsAgentSelection) {
      return;
    }

    const trimmedTitle = newSessionTitle.trim();
    if (!trimmedTitle) {
      return;
    }

    await executeInput(`/new ${trimmedTitle}`, { recordUserEntry: false });
    setNewSessionTitle('');
    setIsNewSessionComposerOpen(false);
  };

  const sortedAndFilteredSessions = sortSessions(
    filterSessions(agentSessions, sessionSearchQuery),
    sessionSortMode,
  );

  const handleModelSelection = async (providerId: string, modelId: string) => {
    if (!providerId || !modelId || (providerId === runtimeStatus.providerId && modelId === runtimeStatus.modelId)) {
      return;
    }

    const response = await executeInput(`/model ${providerId} ${modelId}`, { recordUserEntry: false });

    if (!response || !response.result.ok) {
      const message = response?.result.message ?? 'Failed to switch model.';
      setStartupError(message);
      appendErrorBlock('Model Switch Error', message);
      return;
    }

    setStartupError(null);
  };

  const resetGenericProviderForm = () => {
    setEditingGenericProviderId(null);
    setGenericProviderId('');
    setGenericProviderDisplayName('');
    setGenericProviderBaseUrl(GENERIC_PROVIDER_DEFAULT_BASE_URL);
    setGenericProviderApiKey('');
    setGenericProviderModelsInput('');
    setGenericProviderDefaultModelId('');
    setGenericProviderEnabled(true);
    setGenericProviderSetAsDefault(false);
  };

  const startEditingGenericProvider = (provider: DesktopGenericProviderConfiguration) => {
    setEditingGenericProviderId(provider.id);
    setGenericProviderId(provider.id);
    setGenericProviderDisplayName(provider.displayName);
    setGenericProviderBaseUrl(provider.baseUrl);
    setGenericProviderApiKey('');
    setGenericProviderModelsInput(provider.modelIds.join('\n'));
    setGenericProviderDefaultModelId(provider.defaultModelId ?? provider.modelIds[0] ?? '');
    setGenericProviderEnabled(provider.enabled);
    setGenericProviderSetAsDefault(provider.isDefault);
    setProviderConfigError(null);
  };

  const loadProviderConfigurations = async () => {
    setIsGenericProvidersLoading(true);
    try {
      const configurations = await window.electronAPI.listProviderConfigurations();
      setGenericProviderConfigurations(configurations.genericOpenAIProviders);
    } catch (error) {
      setGenericProviderConfigurations([]);
      setProviderConfigError(error instanceof Error ? error.message : 'Failed to load provider configurations.');
    } finally {
      setIsGenericProvidersLoading(false);
    }
  };

  const handleGenericProviderSave = async (event: React.FormEvent) => {
    event.preventDefault();

    const providerId = genericProviderId.trim();
    const displayName = genericProviderDisplayName.trim();
    const baseUrl = genericProviderBaseUrl.trim();
    const modelIds = parseGenericProviderModelIds(genericProviderModelsInput);
    const defaultModelId = genericProviderDefaultModelId.trim();
    const apiKey = genericProviderApiKey.trim();
    const isEditing = editingGenericProviderId !== null;

    if (!providerId) {
      setProviderConfigError('Provider id is required.');
      return;
    }

    if (!isValidGenericProviderId(providerId)) {
      setProviderConfigError('Provider id can only include lowercase letters, numbers, "-" and "_".');
      return;
    }

    if (!displayName) {
      setProviderConfigError('Display name is required.');
      return;
    }

    if (!baseUrl) {
      setProviderConfigError('Base URL is required.');
      return;
    }

    if (modelIds.length === 0) {
      setProviderConfigError('At least one model id is required.');
      return;
    }

    if (!defaultModelId) {
      setProviderConfigError('Default model id is required.');
      return;
    }

    if (!modelIds.includes(defaultModelId)) {
      setProviderConfigError('Default model id must be listed in model ids.');
      return;
    }

    if (!isEditing && !apiKey) {
      setProviderConfigError('API key is required when creating a provider.');
      return;
    }

    setProviderConfigPending('generic-openai-save');
    setProviderConfigError(null);

    try {
      await window.electronAPI.saveGenericProviderConfiguration({
        id: providerId,
        displayName,
        baseUrl,
        apiKey: apiKey.length > 0 ? apiKey : null,
        modelIds,
        defaultModelId,
        enabled: genericProviderEnabled,
        setAsDefault: genericProviderSetAsDefault,
      });
      await loadProviderConfigurations();
      resetGenericProviderForm();
    } catch (error) {
      setProviderConfigError(error instanceof Error ? error.message : 'Failed to save provider configuration.');
    } finally {
      setProviderConfigPending(null);
    }
  };

  const handleGenericProviderDelete = async (providerId: string) => {
    if (!providerId.trim()) {
      setProviderConfigError('Provider id is required.');
      return;
    }

    setProviderConfigPending(`generic-openai-delete:${providerId}`);
    setProviderConfigError(null);
    try {
      await window.electronAPI.removeGenericProviderConfiguration(providerId);
      await loadProviderConfigurations();
      if (editingGenericProviderId === providerId) {
        resetGenericProviderForm();
      }
    } catch (error) {
      setProviderConfigError(error instanceof Error ? error.message : 'Failed to remove provider configuration.');
    } finally {
      setProviderConfigPending(null);
    }
  };

  const handleGitHubProviderLogin = async () => {
    setProviderConfigPending('github-copilot');
    setProviderConfigError(null);

    const response = await executeInput('/provider-config github-copilot login', { recordUserEntry: false });

    if (!response || !response.result.ok) {
      setProviderConfigError(response?.result.message ?? 'Failed to configure GitHub Copilot.');
      setProviderConfigPending(null);
      return;
    }

    setProviderConfigPending(null);
    setIsProviderConfigOpen(false);
  };

  const handleDeepSeekProviderSave = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!deepSeekApiKey.trim()) {
      setProviderConfigError('DeepSeek API key is required.');
      return;
    }

    setProviderConfigPending('deepseek');
    setProviderConfigError(null);

    const response = await executeInput(
      `/provider-config deepseek set-key ${deepSeekApiKey.trim()} ${deepSeekModelId} ${deepSeekBaseUrl.trim()}`,
      { recordUserEntry: false },
    );

    if (!response || !response.result.ok) {
      setProviderConfigError(response?.result.message ?? 'Failed to configure DeepSeek.');
      setProviderConfigPending(null);
      return;
    }

    setProviderConfigPending(null);
    setDeepSeekApiKey('');
    setIsDeepSeekEditing(false);
    setIsProviderConfigOpen(false);
  };

  const needsAgentSelection = !runtimeStatus.agentProfileId || !runtimeStatus.activeSessionId;
  const showAgentPicker = needsAgentSelection || isAgentPickerOpen;
  const showProviderConfig = !showAgentPicker && (isProviderConfigOpen || !runtimeStatus.providerId);
  const githubProviderStatus = runtimeStatus.providerStatuses?.githubCopilot ?? EMPTY_RUNTIME_STATUS.providerStatuses!.githubCopilot;
  const deepSeekProviderStatus = runtimeStatus.providerStatuses?.deepseek ?? EMPTY_RUNTIME_STATUS.providerStatuses!.deepseek;
  const availableProviders = runtimeStatus.availableProviders ?? EMPTY_RUNTIME_STATUS.availableProviders ?? [];
  const selectedProviderProfile = findProviderProfile(availableProviders, runtimeStatus.providerId);
  const availableModels = selectedProviderProfile?.models ?? [];
  const isEditingGenericProvider = editingGenericProviderId !== null;
  const activeToolApprovalBatch = toolApprovalState.activeBatch;
  const activeFileReview = toolApprovalState.activeFileReview;
  const activeTalkConversation = talkState.activeConversation;
  const activeTalkContinuationPrompt = activeTalkConversation?.continuationPrompt ?? null;
  const hasActiveWorkflow = runtimeStatus.workflow?.hasActiveWorkflow ?? false;
  const todoMemory = selectSelectedTodoMemory(activeSessionMemories, activeSessionDetails?.selectedMemoryIds ?? [], hasActiveWorkflow);
  const todoItems = parseTodoMemoryItems(todoMemory);
  const staleTodoMemory = !hasActiveWorkflow ? selectLatestTodoMemory(activeSessionMemories) : null;
  const staleTodoItems = parseTodoMemoryItems(staleTodoMemory);

  useEffect(() => {
    if (!showProviderConfig || providerConfigMode !== 'generic-openai') {
      return;
    }

    void loadProviderConfigurations();
  }, [showProviderConfig, providerConfigMode]);

  const transcriptGroups = useMemo(() => createTranscriptGroups(transcriptEntries), [transcriptEntries]);
  const allTranscriptGroups = useMemo(() => [...archivedTranscriptGroups, ...transcriptGroups], [archivedTranscriptGroups, transcriptGroups]);
  const filteredTranscriptGroups = transcriptSearchTerm.trim().length > 0
    ? allTranscriptGroups.filter((group) => doesTranscriptGroupMatch(group, transcriptSearchTerm))
    : transcriptGroups;
  const hiddenTranscriptGroups = transcriptSearchTerm.trim().length > 0
    ? []
    : archivedTranscriptGroups;
  const visibleTranscriptGroups = transcriptSearchTerm.trim().length > 0
    ? filteredTranscriptGroups
    : transcriptGroups;
  const displayedProviderUsageStats = selectDisplayedProviderUsageStats(
    runtimeStatus.providerUsageStats,
    activeSessionDetails?.providerUsageStats,
  );
  const totalTokens = displayedProviderUsageStats.totalTokens;
  const cacheHitRatio = displayedProviderUsageStats.cacheHitRatio;
  const providerRequestMetrics = runtimeStatus.providerRequestMetrics ?? null;
  const selectedStepSummaryCount = runtimeStatus.selectedStepSummaryCount ?? 0;
  const compactContextMode = runtimeStatus.compactContextMode ?? false;
  const submittedContextTokens = providerRequestMetrics?.submittedTokens ?? runtimeStatus.contextCount.estimatedTokens;
  const contextWindowSummary = formatContextWindowSummary(
    submittedContextTokens,
    runtimeStatus.contextCount.contextWindowLimit,
  );
  const contextUtilizationRatio = resolveContextUtilizationRatio(
    submittedContextTokens,
    runtimeStatus.contextCount.contextWindowLimit,
    runtimeStatus.contextCount.utilizationRatio,
  );
  const contextBreakdownItems = createContextBreakdownItems(runtimeStatus.contextCount);
  const workspaceColumns = [
    ...(isFileExplorerOpen ? ['minmax(220px, 18vw)'] : []),
    'minmax(0, 1fr)',
    ...(isSessionSidebarOpen ? ['minmax(280px, 24vw)'] : []),
    ...(isToolApprovalSidebarOpen ? [`minmax(${TOOL_APPROVAL_SIDEBAR_MIN_WIDTH}px, ${toolApprovalSidebarWidth}px)`] : []),
    ...(isTodoSidebarOpen ? ['minmax(260px, 21vw)'] : []),
  ].join(' ');
  const effectiveSelectedToolApprovalIds = activeToolApprovalBatch && !hasEditedToolApprovalSelection
    ? activeToolApprovalBatch.requests.map((request) => request.id)
    : selectedToolApprovalIds;
  const desktopProcessId = runtimeStatus.desktopProcessId ?? talkState.localPid;
  const inputPlaceholder = needsAgentSelection
    ? 'Select an agent profile to begin...'
    : activeTalkConversation
      ? `Talking to pid ${activeTalkConversation.peerPid}. Only /talkto ${activeTalkConversation.peerPid} end is accepted.`
      : 'Enter command or task...';

  const handleToggleToolApprovalSelection = (requestId: string) => {
    const currentSelection = hasEditedToolApprovalSelection
      ? selectedToolApprovalIdsRef.current
      : activeToolApprovalBatch?.requests.map((request) => request.id) ?? selectedToolApprovalIdsRef.current;
    const nextSelection = currentSelection.includes(requestId)
      ? currentSelection.filter((id) => id !== requestId)
      : [...currentSelection, requestId];

    setHasEditedToolApprovalSelection(true);
    selectedToolApprovalIdsRef.current = nextSelection;
    setSelectedToolApprovalIds(nextSelection);
  };

  const handleResolveToolApproval = async (decision: 'allow' | 'allow-all' | 'deny') => {
    if (!activeToolApprovalBatch || isResolvingToolApproval) {
      return;
    }

    setIsResolvingToolApproval(true);

    try {
      const nextState = await window.electronAPI.respondToolApproval({
        ...(activeTabIdRef.current ? { tabId: activeTabIdRef.current } : {}),
        batchId: activeToolApprovalBatch.id,
        decision,
        selectedRequestIds: selectedToolApprovalIdsRef.current,
      });
      setToolApprovalState(nextState);
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to resolve tool approval.');
    } finally {
      setIsResolvingToolApproval(false);
    }
  };

  const handleResolveFileReview = async (decision: 'keep' | 'discard') => {
    if (!activeFileReview || isResolvingFileReview) {
      return;
    }

    setIsResolvingFileReview(true);

    try {
      const nextState = await window.electronAPI.respondFileReview({
        ...(activeTabIdRef.current ? { tabId: activeTabIdRef.current } : {}),
        reviewId: activeFileReview.id,
        decision,
      });
      setToolApprovalState(nextState);
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : 'Failed to resolve file review.');
    } finally {
      setIsResolvingFileReview(false);
    }
  };

  const handleRespondTalkRequest = async (decision: 'accept' | 'reject') => {
    const incomingRequest = talkState.incomingRequest;
    if (!incomingRequest || isRespondingTalkRequest) {
      return;
    }

    setIsRespondingTalkRequest(true);

    try {
      if (typeof window.electronAPI.respondTalkRequest !== 'function') {
        return;
      }

      const nextState = await window.electronAPI.respondTalkRequest({
        conversationId: incomingRequest.conversationId,
        decision,
      });
      setTalkState(nextState);
    } finally {
      setIsRespondingTalkRequest(false);
    }
  };

  const handleRespondTalkContinuation = async (decision: 'continue' | 'end') => {
    const activeConversation = talkState.activeConversation;
    if (!activeConversation?.continuationPrompt || isRespondingTalkContinuation) {
      return;
    }

    setIsRespondingTalkContinuation(true);

    try {
      if (typeof window.electronAPI.respondTalkContinuation !== 'function') {
        return;
      }

      const nextState = await window.electronAPI.respondTalkContinuation({
        conversationId: activeConversation.conversationId,
        decision,
      });
      setTalkState(nextState);
    } finally {
      setIsRespondingTalkContinuation(false);
    }
  };

  const handleRequeueStaleTodo = async () => {
    if (!staleTodoMemory || isSubmitting) {
      return;
    }

    await executeInput(`/workflow ${buildWorkflowGoalFromTodo(staleTodoMemory, staleTodoItems)}`, { recordUserEntry: true });
  };

  const handleClearStaleTodo = async () => {
    if (!staleTodoMemory || isSubmitting) {
      return;
    }

    const workflowId = extractWorkflowIdFromMemory(staleTodoMemory);
    const command = workflowId
      ? `/workflow-clear-stale ${workflowId}`
      : '/workflow-clear-stale';

    await executeInput(command, { recordUserEntry: true });
  };

  const handleStartToolApprovalSidebarResize = (event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    setIsResizingToolApprovalSidebar(true);
  };

  const handleTranscriptSearchSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setTranscriptSearchTerm(transcriptSearchInput.trim());
    setIsTranscriptHistoryExpanded(false);
  };

  const handleClearTranscriptSearch = () => {
    setTranscriptSearchInput('');
    setTranscriptSearchTerm('');
  };

  const handleSelectInputFiles = async () => {
    try {
      const nextAttachments = await window.electronAPI.selectInputFiles(runtimeStatus.activeSessionId);
      if (nextAttachments.length === 0) {
        return;
      }

      setPendingAttachments((current) => {
        const seenIds = new Set(current.map((attachment) => attachment.attachmentId));
        const uniqueNext = nextAttachments.filter((attachment) => !seenIds.has(attachment.attachmentId));
        return [...current, ...uniqueNext];
      });
    } catch (error) {
      appendErrorBlock('Attachment Upload Error', error instanceof Error ? error.message : 'Failed to select files.');
    }
  };

  const handleRemovePendingAttachment = (attachmentId: string) => {
    setPendingAttachments((current) => current.filter((attachment) => attachment.attachmentId !== attachmentId));
  };

  return (
    <div className="app">
      <header className="app-toolbar" aria-label="window-toolbar">
        <div className="app-toolbar-copy">
          <span className="app-toolbar-title">Pueblo</span>
          <div className="app-toolbar-copy-meta">
            <span className="app-toolbar-subtitle">{runtimeStatus.agentProfileName ?? 'No agent selected'}</span>
            <span className="app-toolbar-pid">PID {desktopProcessId ?? 'n/a'}</span>
          </div>
        </div>
        <div className="app-toolbar-actions">
          <button
            type="button"
            className="app-toolbar-icon"
            aria-label={isSessionSidebarOpen ? 'Hide session sidebar' : 'Show session sidebar'}
            onClick={() => {
              setIsSessionSidebarOpen((current) => !current);
            }}
          >
            <ToolbarIcon name="session" theme={theme} />
          </button>
          <button
            type="button"
            className="app-toolbar-icon"
            aria-label={isToolApprovalSidebarOpen ? 'Hide tool approval sidebar' : 'Show tool approval sidebar'}
            onClick={() => {
              setIsToolApprovalSidebarOpen((current) => !current);
            }}
          >
            <ToolbarIcon name="approvals" theme={theme} />
          </button>
          <button
            type="button"
            className="app-toolbar-icon"
            aria-label={isTodoSidebarOpen ? 'Hide todo sidebar' : 'Show todo sidebar'}
            aria-pressed={isTodoSidebarOpen}
            onClick={() => {
              setIsTodoSidebarOpen((current) => !current);
            }}
          >
            <ToolbarIcon name="todo" theme={theme} />
          </button>
          <button
            type="button"
            className={`app-toolbar-icon ${isFileExplorerOpen ? 'app-toolbar-icon-active' : ''}`}
            aria-label={isFileExplorerOpen ? 'Hide file explorer' : 'Show file explorer'}
            aria-pressed={isFileExplorerOpen}
            title={isFileExplorerOpen ? 'Hide file explorer' : 'Show file explorer'}
            onClick={() => {
              setIsFileExplorerOpen((current) => !current);
            }}
          >
            <ToolbarIcon name="folder" theme={theme} />
          </button>
          <button
            type="button"
            className={`app-toolbar-icon ${fastModeEnabled ? 'app-toolbar-icon-active' : ''}`}
            aria-label={fastModeEnabled ? 'Disable fast mode' : 'Enable fast mode (auto-approve tool calls)'}
            aria-pressed={fastModeEnabled}
            title={fastModeEnabled
              ? 'Fast mode: on. Ordinary tool calls auto-approve; dangerous commands still prompt.'
              : 'Fast mode: off. Click to auto-approve ordinary tool calls.'}
            disabled={!activeTabId || isFastModeUpdating}
            onClick={() => {
              void handleToggleFastMode();
            }}
          >
            <ToolbarIcon name="bolt" theme={theme} />
          </button>
          <button
            type="button"
            className="app-toolbar-icon"
            aria-label={`Color theme: ${theme}. Activate to switch to the next color theme.`}
            title={`Color theme: ${theme} (click to cycle)`}
            onClick={() => {
              setTheme((current) => (current === 'legacy' ? 'pueblo' : current === 'pueblo' ? 'dark' : 'legacy'));
            }}
          >
            <ToolbarIcon name="theme" theme={theme} />
          </button>
          <img
            className="app-toolbar-avatar"
            src={puebloAvatarUrl}
            alt=""
            aria-hidden="true"
          />
        </div>
      </header>
      <div
        className={`app-body ${desktopTabs.length > 0 ? 'app-body-with-rail' : ''} ${
          desktopTabs.length > 0 && isSessionRailCollapsed ? 'app-body-rail-collapsed' : ''
        }`}
      >
        {desktopTabs.length > 0 ? (
          <>
            <nav className="session-rail" aria-label="agent sessions">
              <div className="session-rail-body" inert={isSessionRailCollapsed}>
                <div className="session-rail-list">
                  {desktopTabs.map((tab, index) => (
                    <div key={tab.id} className={`session-rail-item ${tab.id === activeTabId ? 'session-rail-item-active' : ''}`}>
                      <img
                        className="session-rail-avatar"
                        src={resolveAgentAvatarSrc(
                          agentProfiles.find((profile) => profile.id === tab.runtimeStatus.agentProfileId) ?? null,
                          puebloAvatarUrl,
                        )}
                        alt=""
                        aria-hidden="true"
                      />
                      <button type="button" className="session-rail-select" onClick={() => { void handleSelectTab(tab.id); }}>
                        <span className="session-rail-name">{tab.runtimeStatus.agentProfileName ?? `Agent ${index + 1}`}</span>
                        {tab.isSubmitting ? <span className="session-rail-busy">Working</span> : null}
                      </button>
                      <button
                        type="button"
                        className="session-rail-close"
                        aria-label={`Close ${tab.runtimeStatus.agentProfileName ?? `agent ${index + 1}`} tab`}
                        disabled={desktopTabs.length === 1}
                        onClick={() => { void handleCloseTab(tab.id); }}
                      >
                        <ToolbarIcon name="close" theme={theme} />
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="session-rail-add"
                  aria-label="Add agent tab"
                  title={desktopTabs.length >= agentProfiles.length ? 'All agent profiles are already assigned' : 'Add agent tab'}
                  disabled={isCreatingTab || agentProfiles.length === 0 || desktopTabs.length >= agentProfiles.length}
                  onClick={() => { void handleCreateTab(); }}
                >
                  <ToolbarIcon name="plus" theme={theme} />
                  <span>PorkBrain</span>
                </button>
              </div>
            </nav>
            <button
              type="button"
              className="session-rail-toggle"
              aria-label={isSessionRailCollapsed ? 'Show agent sessions' : 'Hide agent sessions'}
              aria-expanded={!isSessionRailCollapsed}
              title={isSessionRailCollapsed ? 'Show agent sessions' : 'Hide agent sessions'}
              onClick={() => {
                setIsSessionRailCollapsed((current) => !current);
              }}
            >
              <ToolbarIcon name="chevron" theme={theme} />
            </button>
          </>
        ) : null}
        <div className="workspace-shell" style={{ ['--workspace-columns' as string]: workspaceColumns }}>
          {isFileExplorerOpen ? (
            <FileExplorer
              tabId={activeTabId}
              workspace={runtimeStatus.workspace ?? null}
              theme={theme}
              refreshToken={0}
            />
          ) : null}
          <section ref={outputPaneRef} className="output-pane" aria-label="output-region">
            {activeTalkConversation ? renderTalkBanner({ conversation: activeTalkConversation }) : null}
            {showAgentPicker ? renderAgentPicker(
              agentProfiles,
              new Set(desktopTabs
                .filter((tab) => tab.id !== activeTabId)
                .map((tab) => tab.runtimeStatus.agentProfileId)
                .filter((profileId): profileId is string => profileId !== null)),
              startingProfileId,
              startupError,
              handleStartAgentSession,
              !needsAgentSelection ? () => {
                setIsAgentPickerOpen(false);
                setStartupError(null);
              } : null,
            ) : showProviderConfig ? renderProviderConfigPanel({
              providerConfigMode,
              providerConfigError,
              providerConfigPending,
              deepSeekApiKey,
              deepSeekModelId,
              deepSeekBaseUrl,
              genericProviderConfigurations,
              isGenericProvidersLoading,
              isEditingGenericProvider,
              genericProviderId,
              genericProviderDisplayName,
              genericProviderBaseUrl,
              genericProviderApiKey,
              genericProviderModelsInput,
              genericProviderDefaultModelId,
              genericProviderEnabled,
              genericProviderSetAsDefault,
              githubProviderStatus,
              deepSeekProviderStatus,
              isDeepSeekEditing,
              onSelectMode: (mode) => {
                setProviderConfigMode(mode);
                setProviderConfigError(null);
                setIsDeepSeekEditing(mode === 'deepseek' ? deepSeekProviderStatus.authState !== 'configured' : false);
                if (mode === 'generic-openai') {
                  resetGenericProviderForm();
                  void loadProviderConfigurations();
                }
              },
              onClose: runtimeStatus.providerId ? () => {
                setIsProviderConfigOpen(false);
                setProviderConfigError(null);
                setIsDeepSeekEditing(false);
                resetGenericProviderForm();
              } : null,
              onGitHubLogin: () => {
                void handleGitHubProviderLogin();
              },
              onStartDeepSeekEdit: () => {
                setProviderConfigError(null);
                setDeepSeekApiKey('');
                setDeepSeekModelId(deepSeekProviderStatus.defaultModelId ?? 'deepseek-v4-flash');
                setDeepSeekBaseUrl(deepSeekProviderStatus.baseUrl ?? 'https://api.deepseek.com');
                setIsDeepSeekEditing(true);
              },
              onCancelDeepSeekEdit: () => {
                setProviderConfigError(null);
                setDeepSeekApiKey('');
                setDeepSeekModelId(deepSeekProviderStatus.defaultModelId ?? 'deepseek-v4-flash');
                setDeepSeekBaseUrl(deepSeekProviderStatus.baseUrl ?? 'https://api.deepseek.com');
                setIsDeepSeekEditing(false);
              },
              onDeepSeekApiKeyChange: setDeepSeekApiKey,
              onDeepSeekModelChange: setDeepSeekModelId,
              onDeepSeekBaseUrlChange: setDeepSeekBaseUrl,
              onDeepSeekSubmit: (event) => {
                void handleDeepSeekProviderSave(event);
              },
              onStartGenericProviderCreate: () => {
                resetGenericProviderForm();
                setProviderConfigError(null);
              },
              onStartGenericProviderEdit: (provider) => {
                startEditingGenericProvider(provider);
              },
              onGenericProviderIdChange: setGenericProviderId,
              onGenericProviderDisplayNameChange: setGenericProviderDisplayName,
              onGenericProviderBaseUrlChange: setGenericProviderBaseUrl,
              onGenericProviderApiKeyChange: setGenericProviderApiKey,
              onGenericProviderModelsInputChange: setGenericProviderModelsInput,
              onGenericProviderDefaultModelIdChange: setGenericProviderDefaultModelId,
              onGenericProviderEnabledChange: setGenericProviderEnabled,
              onGenericProviderSetAsDefaultChange: setGenericProviderSetAsDefault,
              onGenericProviderSubmit: (event) => {
                void handleGenericProviderSave(event);
              },
              onGenericProviderDelete: (providerId) => {
                void handleGenericProviderDelete(providerId);
              },
            }) : (
              <>
                <div className="output-pane-toolbar">
                  {renderTranscriptToolbar({
                    transcriptSearchInput,
                    transcriptSearchTerm,
                    onSearchInputChange: setTranscriptSearchInput,
                    onSubmit: handleTranscriptSearchSubmit,
                    onClear: handleClearTranscriptSearch,
                  })}
                </div>
                <div className="output-pane-transcript">
                  {transcriptEntries.length === 0 ? (
                    <div className="output-empty">No output yet.</div>
                  ) : filteredTranscriptGroups.length === 0 ? (
                    <div className="output-empty">No chat records matched the current search.</div>
                  ) : (
                    <>
                      {hiddenTranscriptGroups.length > 0 ? renderCollapsedTranscriptHistory({
                        groups: hiddenTranscriptGroups,
                        isOpen: isTranscriptHistoryExpanded,
                        onToggle: setIsTranscriptHistoryExpanded,
                        onOpenFileChange: setSelectedFileChange,
                        onActionClick: handleActionClick,
                        activeActionPrompt: input.trim(),
                        answerTimerNowMs,
                        answerAvatarSrc: activeAgentAvatarSrc,
                        answerLabel: activeAgentLabel,
                      }) : null}
                      {visibleTranscriptGroups.map((group) => renderTranscriptGroup(group, {
                        onOpenFileChange: setSelectedFileChange,
                        answerTimerNowMs,
                        onActionClick: handleActionClick,
                        activeActionPrompt: input.trim(),
                        answerAvatarSrc: activeAgentAvatarSrc,
                        answerLabel: activeAgentLabel,
                      }))}
                    </>
                  )}
                  <div ref={transcriptEndRef} className="output-pane-end" aria-hidden="true" />
                </div>
              </>
            )}
          </section>
          {isSessionSidebarOpen ? (
            <aside className="workspace-sidebar workspace-sidebar-session" aria-label="workspace-session-sidebar">
              {renderSessionSidebar({
                sessions: sortedAndFilteredSessions,
                activeSessionId: runtimeStatus.activeSessionId,
                selectedSessionId: selectedSidebarSessionId,
                agentProfileName: runtimeStatus.agentProfileName,
                error: sessionPanelError,
                disabled: needsAgentSelection,
                isCreatingSession: isSubmitting,
                sessionSearchQuery,
                sessionSortMode,
                isNewSessionComposerOpen,
                newSessionTitle,
                onCreateSession: () => {
                  void handleCreateSessionFromSidebar();
                },
                onOpenNewSessionComposer: () => {
                  setIsNewSessionComposerOpen(true);
                },
                onCancelNewSessionComposer: () => {
                  setIsNewSessionComposerOpen(false);
                  setNewSessionTitle('');
                },
                onNewSessionTitleChange: setNewSessionTitle,
                onSessionSearchQueryChange: setSessionSearchQuery,
                onSessionSortModeChange: setSessionSortMode,
                onSelectSession: (session) => {
                  setSelectedSidebarSessionId(session.id);
                },
                onInspectSession: (session) => {
                  void handleOpenSessionInspector(session);
                },
              })}
            </aside>
          ) : null}
          {isToolApprovalSidebarOpen ? (
            <aside
              ref={toolApprovalSidebarRef}
              className={`workspace-sidebar workspace-sidebar-approval ${isResizingToolApprovalSidebar ? 'workspace-sidebar-approval-resizing' : ''}`}
              aria-label="workspace-tool-approval-sidebar"
            >
              <button
                type="button"
                className="workspace-sidebar-resize-handle"
                aria-label="Resize tool approval sidebar"
                onMouseDown={handleStartToolApprovalSidebarResize}
              />
              {renderToolApprovalSidebar({
                toolApprovalBatch: activeToolApprovalBatch,
                fileReviewRequest: activeFileReview,
                selectedRequestIds: effectiveSelectedToolApprovalIds,
                isResolvingToolApproval,
                isResolvingFileReview,
                onToggleRequest: handleToggleToolApprovalSelection,
                onOpenFileReviewPreview: setSelectedFileChange,
                onAllow: () => {
                  void handleResolveToolApproval('allow');
                },
                onAllowAll: () => {
                  void handleResolveToolApproval('allow-all');
                },
                onDeny: () => {
                  void handleResolveToolApproval('deny');
                },
                onKeepFileReview: () => {
                  void handleResolveFileReview('keep');
                },
                onDiscardFileReview: () => {
                  void handleResolveFileReview('discard');
                },
              })}
            </aside>
          ) : null}
          {isTodoSidebarOpen ? (
            <aside className="workspace-sidebar workspace-sidebar-todo" aria-label="workspace-todo-sidebar">
              {renderTodoSidebar({
                todoMemory,
                todoItems,
                hasActiveWorkflow,
                staleTodoMemory,
                staleTodoItems,
                isSubmitting,
                onRequeueStaleTodo: () => {
                  void handleRequeueStaleTodo();
                },
                onClearStaleTodo: () => {
                  void handleClearStaleTodo();
                },
              })}
            </aside>
          ) : null}
        </div>
      </div>
      <section className="status-strip" aria-label="runtime-status">
        <div className="status-strip-controls">
          <label className="status-chip status-chip-select">
            <span className="status-chip-label">Agent</span>
            <select
              className="status-chip-select-control"
              value={runtimeStatus.agentProfileId ?? ''}
              onChange={(event) => {
                void handleStartAgentSession(event.target.value);
              }}
              disabled={startingProfileId !== null || agentProfiles.length === 0}
            >
              {agentProfiles.length === 0 ? <option value="">No agents available</option> : null}
              {agentProfiles.map((profile) => (
                <option
                  key={profile.id}
                  value={profile.id}
                  disabled={desktopTabs.some((tab) => tab.id !== activeTabId && tab.runtimeStatus.agentProfileId === profile.id)}
                >
                  {profile.name}
                </option>
              ))}
            </select>
          </label>
          <label className="status-chip status-chip-select">
            <span className="status-chip-label">Provider</span>
            <select
              className="status-chip-select-control"
              value={runtimeStatus.providerId ?? ''}
              onChange={(event) => {
                void handleProviderSelection(event.target.value);
              }}
              disabled={availableProviders.length === 0}
            >
              {availableProviders.length === 0 ? <option value="">No providers available</option> : null}
              {availableProviders.map((provider) => (
                <option
                  key={provider.id}
                  value={provider.id}
                  disabled={provider.status !== 'active' || provider.authState !== 'configured'}
                >
                  {provider.name}{provider.authState !== 'configured' ? ' (not configured)' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="status-chip status-chip-select">
            <span className="status-chip-label">Model</span>
            <select
              className="status-chip-select-control"
              value={runtimeStatus.modelId ?? ''}
              onChange={(event) => {
                if (runtimeStatus.providerId) {
                  void handleModelSelection(runtimeStatus.providerId, event.target.value);
                }
              }}
              disabled={!runtimeStatus.providerId || availableModels.length === 0}
            >
              {availableModels.length === 0 ? <option value="">No models available</option> : null}
              {availableModels.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          <div className="status-chip status-chip-workspace" title={runtimeStatus.workspace ?? 'No workspace selected'}>
            <span className="status-chip-label">Workspace</span>
            <input
              className="status-chip-workspace-input"
              aria-label="Workspace path"
              value={workspaceDraft}
              placeholder="Set workspace path"
              onChange={(event) => setWorkspaceDraft(event.target.value)}
              onBlur={() => { void handleWorkspaceUpdate(); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleWorkspaceUpdate();
                }
              }}
            />
            <button
              type="button"
              className="status-chip-workspace-browse"
              aria-label="Choose workspace folder"
              title="Choose workspace folder"
              disabled={isBrowsingWorkspace || !activeTabId}
              onClick={() => { void handleBrowseWorkspace(); }}
            >
              <ToolbarIcon name="folder" theme={theme} />
            </button>
          </div>
        </div>
        <div className="status-strip-context">
          <div
            ref={contextBreakdownRef}
            className={`context-window-chip ${isContextBreakdownOpen ? 'context-window-chip-open' : ''}`}
          >
            <button
              type="button"
              className="context-window-button"
              aria-label="Show context window breakdown"
              aria-expanded={isContextBreakdownOpen}
              onClick={() => {
                setIsContextBreakdownOpen((current) => !current);
              }}
            >
              <span className="status-chip-label">Context Window</span>
              <span className="context-window-summary">
                <span className="context-window-value">{contextWindowSummary}</span>
                <span className="context-window-ratio">{formatRatioPercent(contextUtilizationRatio)}</span>
              </span>
              <span className="context-window-bar" aria-hidden="true">
                <span
                  className="context-window-bar-fill"
                  style={{ width: `${formatProgressPercent(contextUtilizationRatio)}%` }}
                />
              </span>
            </button>
            {isContextBreakdownOpen ? (
              <div className="context-breakdown-popover" role="dialog" aria-label="context-breakdown">
                <div className="context-breakdown-header">
                  <span className="status-chip-label">Current Step</span>
                  <span className="context-breakdown-total">{formatCompactInteger(submittedContextTokens)} tokens</span>
                </div>
                <div className="context-breakdown-header">
                  <span className="status-chip-label">Selected Context Mix</span>
                  <span className="context-breakdown-total">{formatCompactInteger(runtimeStatus.contextCount.estimatedTokens)} tokens</span>
                </div>
                <div className="context-breakdown-list">
                  {contextBreakdownItems.map((item) => (
                    <div key={item.key} className="context-breakdown-item">
                      <span className={`context-breakdown-swatch context-breakdown-swatch-${item.key}`} aria-hidden="true" />
                      <span className="context-breakdown-name">{item.label}</span>
                      <span className="context-breakdown-share">{formatPercentage(item.share)}</span>
                      <span className="context-breakdown-tokens">{formatCompactInteger(item.tokens)} tokens</span>
                      <span className="context-breakdown-bar" aria-hidden="true">
                        <span
                          className={`context-breakdown-bar-fill context-breakdown-bar-fill-${item.key}`}
                          style={{ width: `${item.share}%` }}
                        />
                      </span>
                    </div>
                  ))}
                </div>
                <div className="context-breakdown-footer">
                  <div className="context-breakdown-header">
                    <span className="status-chip-label">Runtime Stats</span>
                  </div>
                  <div className="context-breakdown-stats">
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Message Length</span>
                      <span className="context-breakdown-total">{runtimeStatus.modelMessageCharCount} chars</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Selected Context</span>
                      <span className="context-breakdown-total">{formatCompactInteger(runtimeStatus.contextCount.estimatedTokens)} tokens</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Total Tokens</span>
                      <span className="context-breakdown-total">{formatCompactInteger(totalTokens)} tokens</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Cache Hit</span>
                      <span className="context-breakdown-total">{formatCacheHitRatio(cacheHitRatio)}</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Last Request</span>
                      <span className="context-breakdown-total">{formatRequestSize(providerRequestMetrics?.bodyBytes)}</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Request Compaction</span>
                      <span className="context-breakdown-total">{formatRequestCompaction(providerRequestMetrics)}</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Active Step Context</span>
                      <span className="context-breakdown-total">{formatStepSummaryHits(selectedStepSummaryCount)}</span>
                    </div>
                    <div className="context-breakdown-stat">
                      <span className="context-breakdown-name">Compact Context</span>
                      <span className="context-breakdown-total">{formatCompactContextMode(compactContextMode)}</span>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </section>
      <form className="input-pane" aria-label="input-region" onSubmit={handleSubmit}>
        {pendingAttachments.length > 0 ? (
          <div className="input-attachments" aria-label="pending-attachments">
            {pendingAttachments.map((attachment) => (
              <div key={attachment.attachmentId} className="input-attachment-chip">
                <div className="input-attachment-chip-copy">
                  <span className="input-attachment-chip-name">{attachment.source.fileName}</span>
                  <span className="input-attachment-chip-meta">
                    {attachment.kind} · {attachment.summary.isLarge ? 'read via JSON' : 'inline JSON'}
                  </span>
                </div>
                <button
                  type="button"
                  className="input-attachment-chip-remove"
                  aria-label={`Remove ${attachment.source.fileName}`}
                  onClick={() => {
                    handleRemovePendingAttachment(attachment.attachmentId);
                  }}
                >
                  <ToolbarIcon name="remove" theme={theme} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <button type="button" className="input-label input-label-upload" onClick={() => { void handleSelectInputFiles(); }}>pueblo&gt;</button>
        <textarea
          ref={inputRef}
          id="pueblo-input"
          rows={1}
          className={actionInputHint ? 'input-pane-input input-pane-input-suggested' : 'input-pane-input'}
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            setActionInputHint(null);
          }}
          onKeyDown={handleInputKeyDown}
          placeholder={inputPlaceholder}
          disabled={needsAgentSelection || isSubmitting}
          autoFocus
        />
        {isSubmitting ? (
          <button
            type="button"
            className="cancel-submit-button"
            title="Cancel current request"
            onClick={() => { void window.electronAPI.cancelActiveSubmit(activeTabIdRef.current ?? undefined); }}
            aria-label="Cancel current request"
          >
            <ToolbarIcon name="close" theme={theme} />
          </button>
        ) : (
          <button type="submit" aria-label="Send message" disabled={needsAgentSelection}><ToolbarIcon name="send" theme={theme} /></button>
        )}
        {actionInputHint ? <div className="input-action-hint" aria-live="polite">{actionInputHint}</div> : null}
      </form>
      {talkState.incomingRequest ? renderTalkRequestModal({
        request: talkState.incomingRequest,
        isPending: isRespondingTalkRequest,
        onAccept: () => {
          void handleRespondTalkRequest('accept');
        },
        onReject: () => {
          void handleRespondTalkRequest('reject');
        },
      }) : null}
      {activeTalkConversation && activeTalkContinuationPrompt ? renderTalkContinuationModal({
        conversation: activeTalkConversation,
        prompt: activeTalkContinuationPrompt,
        isPending: isRespondingTalkContinuation,
        onContinue: () => {
          void handleRespondTalkContinuation('continue');
        },
        onEnd: () => {
          void handleRespondTalkContinuation('end');
        },
      }) : null}
      {sessionInspectorSession ? renderSessionInspectorModal({
        session: sessionInspectorSession,
        memories: sessionInspectorMemories,
        activeSessionId: runtimeStatus.activeSessionId,
        error: sessionInspectorError,
        isLoading: isSessionInspectorLoading,
        isSelecting: isSessionSelecting,
        onClose: handleCloseSessionInspector,
        onSelect: () => {
          void handleSelectInspectedSession();
        },
      }) : null}
      {selectedFileChange ? renderFileChangePreviewModal({
        fileChange: selectedFileChange,
        onClose: () => {
          setSelectedFileChange(null);
        },
      }) : null}
      {isMcpManagerOpen ? (
        <McpManager
          onClose={() => {
            setIsMcpManagerOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}

function formatCompactInteger(value: number): string {
  if (value >= 1_000_000) {
    return formatCompactUnit(value / 1_000_000, 'M');
  }

  if (value >= 1_000) {
    return formatCompactUnit(value / 1_000, 'K');
  }

  return new Intl.NumberFormat('en-US').format(value);
}

function formatCompactUnit(value: number, suffix: 'K' | 'M'): string {
  const rounded = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return `${rounded.replace(/\.0$/, '')}${suffix}`;
}

function resolveContextUtilizationRatio(
  estimatedTokens: number,
  contextWindowLimit: number | null,
  fallbackRatio: number | null,
): number | null {
  if (contextWindowLimit && contextWindowLimit > 0) {
    return Math.min(estimatedTokens / contextWindowLimit, 1);
  }

  if (fallbackRatio === null) {
    return null;
  }

  return Math.min(Math.max(fallbackRatio, 0), 1);
}

function formatContextWindowSummary(estimatedTokens: number, contextWindowLimit: number | null): string {
  if (!contextWindowLimit || contextWindowLimit <= 0) {
    return `${formatCompactInteger(estimatedTokens)} / n/a`;
  }

  return `${formatCompactInteger(estimatedTokens)} / ${formatCompactInteger(contextWindowLimit)}`;
}

function formatRatioPercent(value: number | null): string {
  if (value === null) {
    return 'n/a';
  }

  return `${(value * 100).toFixed(1)}%`;
}

function formatProgressPercent(value: number | null): number {
  if (value === null) {
    return 0;
  }

  return Number((Math.min(Math.max(value, 0), 1) * 100).toFixed(1));
}

function formatPercentage(value: number): string {
  return `${value.toFixed(1)}%`;
}

function createContextBreakdownItems(contextCount: DesktopRuntimeStatus['contextCount']): Array<{
  key: 'system' | 'user' | 'tool';
  label: string;
  tokens: number;
  share: number;
}> {
  const totalTokens = contextCount.estimatedTokens;
  const breakdown = contextCount.breakdown ?? {
    systemPromptTokens: 0,
    userInputTokens: 0,
    toolResultTokens: 0,
  };
  const createShare = (tokens: number) => (totalTokens > 0 ? Number(((tokens / totalTokens) * 100).toFixed(1)) : 0);

  return [
    {
      key: 'system',
      label: 'System Prompt',
      tokens: breakdown.systemPromptTokens,
      share: createShare(breakdown.systemPromptTokens),
    },
    {
      key: 'user',
      label: 'User Input',
      tokens: breakdown.userInputTokens,
      share: createShare(breakdown.userInputTokens),
    },
    {
      key: 'tool',
      label: 'Tool Result',
      tokens: breakdown.toolResultTokens,
      share: createShare(breakdown.toolResultTokens),
    },
  ];
}

function selectDisplayedProviderUsageStats(
  runtimeUsage: ProviderUsageStats | undefined,
  sessionUsage: ProviderUsageStats | undefined,
): ProviderUsageStats {
  if (hasMeaningfulProviderUsage(runtimeUsage)) {
    return runtimeUsage;
  }

  if (hasMeaningfulProviderUsage(sessionUsage)) {
    return sessionUsage;
  }

  return runtimeUsage ?? sessionUsage ?? EMPTY_RUNTIME_STATUS.providerUsageStats!;
}

function hasMeaningfulProviderUsage(stats: ProviderUsageStats | undefined): stats is ProviderUsageStats {
  if (!stats) {
    return false;
  }

  return stats.promptTokens > 0
    || stats.completionTokens > 0
    || stats.totalTokens > 0
    || stats.promptCacheHitTokens > 0
    || stats.promptCacheMissTokens > 0
    || stats.cachedPromptTokens > 0
    || stats.reasoningTokens > 0
    || stats.promptTokensSent > 0
    || stats.cacheHitRatio !== null;
}

function formatCacheHitRatio(value: number | null): string {
  if (value === null) {
    return 'n/a';
  }

  const percentage = Number((value * 100).toFixed(1));
  return `${percentage}%`;
}

function formatRequestSize(value: number | null | undefined): string {
  if (!value || value <= 0) {
    return 'n/a';
  }

  if (value >= 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  }

  if (value >= 1024) {
    return `${Math.round(value / 102.4) / 10} KB`;
  }

  return `${value} B`;
}

function formatRequestCompaction(metrics: DesktopRuntimeStatus['providerRequestMetrics']): string {
  if (!metrics) {
    return 'n/a';
  }

  if (!metrics.compacted) {
    return 'none';
  }

  return `${metrics.compactionStage} · ${metrics.compactedToolMessages} tool`;
}

function formatStepSummaryHits(value: number): string {
  return `${value} step`;
}

function formatCompactContextMode(value: boolean): string {
  return value ? 'active' : 'inactive';
}

function formatThinkingDuration(startedAtMs: number, endedAtMs: number): string {
  const elapsedMs = Math.max(endedAtMs - startedAtMs, 0);
  const elapsedSeconds = elapsedMs / 1000;

  if (elapsedSeconds < 60) {
    return `${elapsedSeconds.toFixed(1)}s`;
  }

  const totalSeconds = Math.floor(elapsedSeconds);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}min${seconds}sec`;
}

function createRendererInputEnvelope(args: {
  inputText: string;
  sessionId: string | null;
  attachments: InputAttachmentManifest[];
}): IpcInputEnvelope {
  const submittedAt = new Date().toISOString();

  return {
    requestId: `${submittedAt}-${Math.random().toString(16).slice(2)}`,
    windowId: 'desktop-window',
    sessionId: args.sessionId,
    inputText: args.inputText,
    attachments: args.attachments,
    submittedAt,
  };
}

function renderTranscriptToolbar(args: {
  transcriptSearchInput: string;
  transcriptSearchTerm: string;
  onSearchInputChange: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  onClear: () => void;
}) {
  const canClear = args.transcriptSearchInput.trim().length > 0 || args.transcriptSearchTerm.trim().length > 0;

  return (
    <form className="transcript-toolbar" aria-label="transcript-search" onSubmit={args.onSubmit}>
      <div className="transcript-search-field">
        <input
          type="search"
          aria-label="Search transcript"
          value={args.transcriptSearchInput}
          onChange={(event) => args.onSearchInputChange(event.target.value)}
          placeholder="Search chat records and press Enter"
        />
      </div>
      <div className="transcript-toolbar-actions">
        <button type="submit" className="transcript-search-button">Find</button>
        <button type="button" className="transcript-search-clear" onClick={args.onClear} disabled={!canClear}>Clear</button>
      </div>
    </form>
  );
}

function renderCollapsedTranscriptHistory(args: {
  groups: TranscriptGroup[];
  isOpen: boolean;
  onToggle: (isOpen: boolean) => void;
  onOpenFileChange: (fileChange: RendererFileChange) => void;
  onActionClick: (prompt: string) => void;
  activeActionPrompt: string;
  answerTimerNowMs: number;
  answerAvatarSrc: string;
  answerLabel: string;
}) {
  const firstGroup = args.groups[0];
  const lastGroup = args.groups[args.groups.length - 1];

  return (
    <details
      className="transcript-history"
      open={args.isOpen}
      onToggle={(event) => {
        args.onToggle(event.currentTarget.open);
      }}
    >
      <summary className="transcript-history-summary">
        <span className="transcript-history-title">Earlier interactions</span>
        <span className="transcript-history-count">{args.groups.length}</span>
        <span className="transcript-history-range">
          {formatTimestamp(firstGroup.createdAt)} to {formatTimestamp(lastGroup.createdAt)}
        </span>
      </summary>
      {args.isOpen ? (
        <div className="transcript-history-content">
          {args.groups.map((group) => renderTranscriptGroup(group, {
            onOpenFileChange: args.onOpenFileChange,
            answerTimerNowMs: args.answerTimerNowMs,
            onActionClick: args.onActionClick,
            activeActionPrompt: args.activeActionPrompt,
            answerAvatarSrc: args.answerAvatarSrc,
            answerLabel: args.answerLabel,
          }))}
        </div>
      ) : null}
    </details>
  );
}

function renderTranscriptGroup(
  group: TranscriptGroup,
  actions: {
    readonly onOpenFileChange: (fileChange: RendererFileChange) => void;
    readonly answerTimerNowMs: number;
    readonly onActionClick: (prompt: string) => void;
    readonly activeActionPrompt: string;
    readonly answerAvatarSrc: string;
    readonly answerLabel: string;
  },
) {
  return (
    <div key={group.id} className="transcript-group">
      {renderTranscriptGroupEntries(group.entries, actions)}
    </div>
  );
}

function renderTranscriptGroupEntries(
  entries: readonly TranscriptEntry[],
  actions: {
    readonly onOpenFileChange: (fileChange: RendererFileChange) => void;
    readonly answerTimerNowMs: number;
    readonly onActionClick: (prompt: string) => void;
    readonly activeActionPrompt: string;
    readonly answerAvatarSrc: string;
    readonly answerLabel: string;
  },
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let index = 0;

  while (index < entries.length) {
    const entry = entries[index];

    // Collapse every consecutive run of shell command executions into a single
    // foldable region, so a turn with a dozen tool calls stays one compact row.
    if (isExecCommandEntry(entry)) {
      const run: ExecCommandTranscriptEntry[] = [];
      while (index < entries.length && isExecCommandEntry(entries[index])) {
        run.push(entries[index] as ExecCommandTranscriptEntry);
        index += 1;
      }

      nodes.push(<ExecCommandGroup key={`exec-command-group-${run[0].id}`} commands={run} />);
      for (const command of run) {
        nodes.push(
          <React.Fragment key={`${command.id}-messages`}>
            {renderMessageTrace(`${command.id}-messages`, command.messageTrace, { scrollable: false })}
          </React.Fragment>,
        );
      }
      continue;
    }

    nodes.push(renderTranscriptEntry(entry, actions));
    index += 1;
  }

  return nodes;
}

function renderToolApprovalSidebar(args: {
  toolApprovalBatch: DesktopToolApprovalBatch | null;
  fileReviewRequest: DesktopFileReviewRequest | null;
  selectedRequestIds: string[];
  isResolvingToolApproval: boolean;
  isResolvingFileReview: boolean;
  onToggleRequest: (requestId: string) => void;
  onOpenFileReviewPreview: (fileChange: RendererFileChange) => void;
  onAllow: () => void;
  onAllowAll: () => void;
  onDeny: () => void;
  onKeepFileReview: () => void;
  onDiscardFileReview: () => void;
}) {
  const groupedRequests = groupToolApprovalRequests(args.toolApprovalBatch?.requests ?? []);
  const hasQueuedApprovals = groupedRequests.command.length > 0 || groupedRequests.fileEdit.length > 0 || groupedRequests.other.length > 0;

  return (
    <section className="workflow-sidebar-panel">
      <header className="workflow-sidebar-header">
        <div className="workflow-sidebar-header-main">
          <p className="workflow-sidebar-eyebrow">Tool Approval</p>
          <h2>Queued Calls</h2>
        </div>
        {args.toolApprovalBatch ? <span className="workflow-sidebar-badge">{args.toolApprovalBatch.requests.length}</span> : null}
      </header>
      {args.fileReviewRequest ? (
        <>
          <div className="workflow-sidebar-section-header">
            <p className="workflow-sidebar-eyebrow">Staged Review</p>
            <h3>Edited Copy Ready</h3>
          </div>
          <p className="workflow-sidebar-copy">The file was edited in a shadow worktree copy. Keep applies it to the workspace; discard removes the staged copy.</p>
          <article className="file-review-card">
            <button
              type="button"
              className="file-review-path"
              onClick={() => {
                args.onOpenFileReviewPreview(args.fileReviewRequest!.fileChange);
              }}
            >
              {args.fileReviewRequest.fileChange.path}
            </button>
            <p className="workflow-sidebar-meta">{formatFileChangeType(args.fileReviewRequest.fileChange.changeType)} staged in shadow copy</p>
            <p className="workflow-sidebar-copy">{args.fileReviewRequest.summary}</p>
          </article>
          <div className="tool-approval-actions">
            <button
              type="button"
              className="tool-approval-action-button tool-approval-allow-button"
              onClick={args.onKeepFileReview}
              disabled={args.isResolvingFileReview}
            >
              {args.isResolvingFileReview ? 'Applying...' : 'Keep'}
            </button>
            <button
              type="button"
              className="tool-approval-action-button tool-approval-deny-button"
              onClick={args.onDiscardFileReview}
              disabled={args.isResolvingFileReview}
            >
              Discard
            </button>
          </div>
        </>
      ) : null}
      {hasQueuedApprovals ? (
        <>
          <p className="workflow-sidebar-copy">Use the + button to keep or remove it from the current approval set.</p>
          {groupedRequests.command.length > 0 ? (
            <div className="tool-approval-group">
              <div className="workflow-sidebar-section-header">
                <p className="workflow-sidebar-eyebrow">Commands</p>
                <h3>{groupedRequests.command.length}</h3>
              </div>
              <div className="tool-approval-list" role="list" aria-label="tool-approval-command-list">
                {groupedRequests.command.map((request) => {
                  const isSelected = args.selectedRequestIds.includes(request.id);
                  return renderToolApprovalRow(request, isSelected, args.onToggleRequest, args.isResolvingToolApproval);
                })}
              </div>
            </div>
          ) : null}
          {groupedRequests.fileEdit.length > 0 ? (
            <div className="tool-approval-group">
              <div className="workflow-sidebar-section-header">
                <p className="workflow-sidebar-eyebrow">File Edits</p>
                <h3>{groupedRequests.fileEdit.length}</h3>
              </div>
              <div className="tool-approval-list" role="list" aria-label="tool-approval-file-list">
                {groupedRequests.fileEdit.map((request) => {
                  const isSelected = args.selectedRequestIds.includes(request.id);
                  return renderToolApprovalRow(request, isSelected, args.onToggleRequest, args.isResolvingToolApproval);
                })}
              </div>
            </div>
          ) : null}
          {groupedRequests.other.length > 0 ? (
            <div className="tool-approval-group">
              <div className="workflow-sidebar-section-header">
                <p className="workflow-sidebar-eyebrow">Other</p>
                <h3>{groupedRequests.other.length}</h3>
              </div>
              <div className="tool-approval-list" role="list" aria-label="tool-approval-other-list">
                {groupedRequests.other.map((request) => {
                  const isSelected = args.selectedRequestIds.includes(request.id);
                  return renderToolApprovalRow(request, isSelected, args.onToggleRequest, args.isResolvingToolApproval);
                })}
              </div>
            </div>
          ) : null}
          <div className="tool-approval-actions">
            <button
              type="button"
              className="tool-approval-action-button tool-approval-allow-button"
              onClick={args.onAllow}
              disabled={args.isResolvingToolApproval}
            >
              {args.isResolvingToolApproval ? 'Applying...' : 'Allow'}
            </button>
            <button
              type="button"
              className="tool-approval-action-button tool-approval-allow-all-button"
              onClick={args.onAllowAll}
              disabled={args.isResolvingToolApproval}
            >
              Allow All
            </button>
            <button
              type="button"
              className="tool-approval-action-button tool-approval-deny-button"
              onClick={args.onDeny}
              disabled={args.isResolvingToolApproval}
            >
              Deny
            </button>
          </div>
        </>
      ) : args.fileReviewRequest ? null : (
        <p className="session-panel-empty">No pending tool approvals.</p>
      )}
    </section>
  );
}

function renderToolApprovalRow(
  request: DesktopToolApprovalBatch['requests'][number],
  isSelected: boolean,
  onToggleRequest: (requestId: string) => void,
  isResolvingToolApproval: boolean,
) {
  const displayText = getToolApprovalPrimaryDisplayText(request);
  const actionLabel = truncateToolApprovalText(displayText || request.operationLabel || request.toolName, 80);

  return (
    <article
      key={request.id}
      className={`tool-approval-row ${isSelected ? 'tool-approval-row-selected' : 'tool-approval-row-muted'}`}
    >
      <div className="tool-approval-row-main">
        <div className="tool-approval-row-line">
          <span className="tool-approval-primary">{displayText}</span>
          <button
            type="button"
            className={`tool-approval-toggle ${isSelected ? 'tool-approval-toggle-selected' : ''}`}
            aria-pressed={isSelected}
            aria-label={isSelected ? `Deselect ${actionLabel}` : `Select ${actionLabel}`}
            onClick={() => onToggleRequest(request.id)}
            disabled={isResolvingToolApproval}
          >
            +
          </button>
        </div>
      </div>
    </article>
  );
}

function groupToolApprovalRequests(requests: DesktopToolApprovalBatch['requests']) {
  return {
    command: requests.filter((request) => request.kind === 'command'),
    fileEdit: requests.filter((request) => request.kind === 'file-edit'),
    other: requests.filter((request) => request.kind === 'other'),
  };
}

function getToolApprovalPrimaryDisplayText(request: DesktopToolApprovalBatch['requests'][number]): string {
  if (request.kind === 'file-edit') {
    return getToolApprovalDisplayLabel(request.primaryText);
  }

  const trimmed = request.primaryText.trim();
  return trimmed.length > 0 ? trimmed : request.targetLabel;
}

function renderTodoSidebar(args: {
  todoMemory: MemoryRecord | null;
  todoItems: WorkflowTodoItem[];
  hasActiveWorkflow: boolean;
  staleTodoMemory: MemoryRecord | null;
  staleTodoItems: WorkflowTodoItem[];
  isSubmitting: boolean;
  onRequeueStaleTodo: () => void;
  onClearStaleTodo: () => void;
}) {
  const visibleTodoCount = args.hasActiveWorkflow ? args.todoItems.length : args.staleTodoItems.length;

  return (
    <section className="workflow-sidebar-panel">
      <header className="workflow-sidebar-header">
        <div className="workflow-sidebar-header-main">
          <p className="workflow-sidebar-eyebrow">Todo</p>
          <h2>{args.hasActiveWorkflow ? 'Current Tasks' : 'Historical Tasks'}</h2>
        </div>
        {visibleTodoCount > 0 ? <span className="workflow-sidebar-badge">{visibleTodoCount}</span> : null}
      </header>
      {args.todoMemory ? (
        <>
          <p className="workflow-sidebar-copy">{args.todoMemory.title}</p>
          <p className="workflow-sidebar-meta">Updated {formatTimestamp(args.todoMemory.updatedAt)}</p>
          {args.todoItems.length > 0 ? (
            <div className="todo-list" role="list" aria-label="todo-list">
              {args.todoItems.map((item) => (
                <article key={`${item.id}-${item.title}`} className="todo-item">
                  <span className="todo-item-id">{item.id}</span>
                  <p className="todo-item-title">{item.title}</p>
                </article>
              ))}
            </div>
          ) : (
            <p className="session-panel-empty">Todo memory exists, but no task rows were parsed.</p>
          )}
        </>
      ) : args.staleTodoMemory ? (
        <>
          <p className="workflow-sidebar-copy">
            No active workflow is running. These tasks come from a historical workflow todo memory and are not currently scheduled.
          </p>
          <p className="workflow-sidebar-copy">{args.staleTodoMemory.title}</p>
          <p className="workflow-sidebar-meta">Updated {formatTimestamp(args.staleTodoMemory.updatedAt)}</p>
          {args.staleTodoItems.length > 0 ? (
            <div className="todo-list" role="list" aria-label="stale-todo-list">
              {args.staleTodoItems.map((item) => (
                <article key={`${item.id}-${item.title}`} className="todo-item">
                  <span className="todo-item-id">{item.id}</span>
                  <p className="todo-item-title">{item.title}</p>
                </article>
              ))}
            </div>
          ) : null}
          <div className="todo-sidebar-actions">
            <button
              type="button"
              className="provider-config-primary"
              onClick={args.onRequeueStaleTodo}
              disabled={args.isSubmitting}
            >
              Re-dispatch Tasks
            </button>
            <button
              type="button"
              className="provider-config-secondary"
              onClick={args.onClearStaleTodo}
              disabled={args.isSubmitting}
            >
              Clear Stale Workflow
            </button>
          </div>
        </>
      ) : (
        <p className="session-panel-empty">No todo list is available for the current session.</p>
      )}
    </section>
  );
}

function renderProviderConfigPanel(args: {
  providerConfigMode: ProviderConfigMode;
  providerConfigError: string | null;
  providerConfigPending: string | null;
  deepSeekApiKey: string;
  deepSeekModelId: string;
  deepSeekBaseUrl: string;
  genericProviderConfigurations: DesktopGenericProviderConfiguration[];
  isGenericProvidersLoading: boolean;
  isEditingGenericProvider: boolean;
  genericProviderId: string;
  genericProviderDisplayName: string;
  genericProviderBaseUrl: string;
  genericProviderApiKey: string;
  genericProviderModelsInput: string;
  genericProviderDefaultModelId: string;
  genericProviderEnabled: boolean;
  genericProviderSetAsDefault: boolean;
  githubProviderStatus: DesktopProviderStatus;
  deepSeekProviderStatus: DesktopProviderStatus;
  isDeepSeekEditing: boolean;
  onSelectMode: (mode: ProviderConfigMode) => void;
  onClose: (() => void) | null;
  onGitHubLogin: () => void;
  onStartDeepSeekEdit: () => void;
  onCancelDeepSeekEdit: () => void;
  onDeepSeekApiKeyChange: (value: string) => void;
  onDeepSeekModelChange: (value: string) => void;
  onDeepSeekBaseUrlChange: (value: string) => void;
  onDeepSeekSubmit: (event: React.FormEvent) => void;
  onStartGenericProviderCreate: () => void;
  onStartGenericProviderEdit: (provider: DesktopGenericProviderConfiguration) => void;
  onGenericProviderIdChange: (value: string) => void;
  onGenericProviderDisplayNameChange: (value: string) => void;
  onGenericProviderBaseUrlChange: (value: string) => void;
  onGenericProviderApiKeyChange: (value: string) => void;
  onGenericProviderModelsInputChange: (value: string) => void;
  onGenericProviderDefaultModelIdChange: (value: string) => void;
  onGenericProviderEnabledChange: (value: boolean) => void;
  onGenericProviderSetAsDefaultChange: (value: boolean) => void;
  onGenericProviderSubmit: (event: React.FormEvent) => void;
  onGenericProviderDelete: (providerId: string) => void;
}) {
  const deepSeekConfigured = args.deepSeekProviderStatus.authState === 'configured';

  return (
    <section className="provider-config" aria-label="provider-config-panel">
      <header className="provider-config-header">
        <div>
          <p className="provider-config-eyebrow">Provider Setup</p>
          <h1>Configure model access</h1>
          <p className="provider-config-copy">Desktop reuses the same provider configuration commands as the CLI, but keeps secrets out of the visible transcript.</p>
        </div>
        {args.onClose ? (
          <button type="button" className="provider-config-close" onClick={args.onClose}>
            Close
          </button>
        ) : null}
      </header>
      <div className="provider-config-tabs" role="tablist" aria-label="provider-config-modes">
        <button
          type="button"
          className={`provider-config-tab ${args.providerConfigMode === 'github-copilot' ? 'provider-config-tab-active' : ''}`}
          onClick={() => args.onSelectMode('github-copilot')}
        >
          GitHub Copilot
        </button>
        <button
          type="button"
          className={`provider-config-tab ${args.providerConfigMode === 'deepseek' ? 'provider-config-tab-active' : ''}`}
          onClick={() => args.onSelectMode('deepseek')}
        >
          DeepSeek
        </button>
        <button
          type="button"
          className={`provider-config-tab ${args.providerConfigMode === 'generic-openai' ? 'provider-config-tab-active' : ''}`}
          onClick={() => args.onSelectMode('generic-openai')}
        >
          OpenAI Compatible
        </button>
      </div>
      {args.providerConfigError ? <p className="provider-config-error">{args.providerConfigError}</p> : null}
      {args.providerConfigMode === 'github-copilot' ? (
        <div className="provider-config-card">
          <div className="provider-config-status-list">
            <p className="provider-config-status-item"><strong>Status:</strong> {formatProviderAuthState(args.githubProviderStatus.authState)}</p>
            <p className="provider-config-status-item"><strong>Credential storage:</strong> {formatCredentialSource(args.githubProviderStatus.credentialSource)}</p>
            <p className="provider-config-status-item"><strong>Default model:</strong> {args.githubProviderStatus.defaultModelId ?? 'copilot-chat'}</p>
          </div>
          <p className="provider-config-copy">
            This action starts GitHub's device flow login. Pueblo opens the browser to GitHub, shows the one-time code in the output pane, then stores the resulting token in Windows Credential Manager.
          </p>
          {!args.githubProviderStatus.oauthClientIdConfigured ? (
            <p className="provider-config-error">GitHub OAuth client id is missing from .pueblo/config.json.</p>
          ) : null}
          <button
            type="button"
            className="provider-config-primary"
            onClick={args.onGitHubLogin}
            disabled={args.providerConfigPending !== null}
          >
            {args.providerConfigPending === 'github-copilot'
              ? 'Starting device login...'
              : args.githubProviderStatus.authState === 'configured'
                ? 'Run GitHub device login again'
                : 'Start GitHub device login'}
          </button>
        </div>
      ) : args.providerConfigMode === 'deepseek' ? deepSeekConfigured && !args.isDeepSeekEditing ? (
        <div className="provider-config-card">
          <div className="provider-config-status-list">
            <p className="provider-config-status-item"><strong>Status:</strong> Configured</p>
            <p className="provider-config-status-item"><strong>Credential storage:</strong> {formatCredentialSource(args.deepSeekProviderStatus.credentialSource)}</p>
            <p className="provider-config-status-item"><strong>Default model:</strong> {args.deepSeekProviderStatus.defaultModelId ?? 'deepseek-v4-flash'}</p>
            <p className="provider-config-status-item"><strong>Base URL:</strong> {args.deepSeekProviderStatus.baseUrl ?? 'https://api.deepseek.com'}</p>
          </div>
          <p className="provider-config-copy">
            DeepSeek access is already configured. This screen stays available for rotating the API key or changing the default model/base URL, but you should not need to revisit it for normal use.
          </p>
          <button type="button" className="provider-config-secondary" onClick={args.onStartDeepSeekEdit}>
            Update DeepSeek configuration
          </button>
        </div>
      ) : (
        <form className="provider-config-card provider-config-form" onSubmit={args.onDeepSeekSubmit}>
          <p className="provider-config-copy">
            {deepSeekConfigured
              ? 'Update the saved DeepSeek configuration. Leave this alone unless you are rotating the API key or changing the default model/base URL.'
              : 'DeepSeek setup is usually a one-time action. The API key is stored outside the visible transcript.'}
          </p>
          <label className="provider-config-field">
            <span>API Key</span>
            <input
              type="password"
              value={args.deepSeekApiKey}
              onChange={(event) => args.onDeepSeekApiKeyChange(event.target.value)}
              placeholder="DeepSeek API key"
            />
          </label>
          <label className="provider-config-field">
            <span>Default Model</span>
            <select value={args.deepSeekModelId} onChange={(event) => args.onDeepSeekModelChange(event.target.value)}>
              <option value="deepseek-v4-flash">deepseek-v4-flash</option>
              <option value="deepseek-v4-pro">deepseek-v4-pro</option>
              <option value="deepseek-v4-flash-vision-exp">deepseek-v4-flash-vision-exp</option>
            </select>
          </label>
          <label className="provider-config-field">
            <span>Base URL</span>
            <input
              type="url"
              value={args.deepSeekBaseUrl}
              onChange={(event) => args.onDeepSeekBaseUrlChange(event.target.value)}
              placeholder="https://api.deepseek.com"
            />
          </label>
          <button type="submit" className="provider-config-primary" disabled={args.providerConfigPending !== null}>
            {args.providerConfigPending === 'deepseek' ? 'Saving...' : 'Save DeepSeek Configuration'}
          </button>
          {deepSeekConfigured ? (
            <button type="button" className="provider-config-secondary" onClick={args.onCancelDeepSeekEdit}>
              Cancel
            </button>
          ) : null}
        </form>
      ) : (
        <div className="provider-config-generic-layout">
          <section className="provider-config-card provider-config-generic-list" aria-label="generic-provider-list">
            <header className="provider-config-generic-header">
              <div>
                <p className="provider-config-eyebrow">Configured Providers</p>
                <p className="provider-config-copy">API keys are never displayed here after saving.</p>
              </div>
              <button
                type="button"
                className="provider-config-secondary"
                onClick={args.onStartGenericProviderCreate}
                disabled={args.providerConfigPending !== null}
              >
                Add Provider
              </button>
            </header>
            {args.isGenericProvidersLoading ? (
              <p className="provider-config-copy">Loading provider configurations...</p>
            ) : args.genericProviderConfigurations.length === 0 ? (
              <p className="provider-config-copy">No OpenAI-compatible providers configured yet.</p>
            ) : (
              <div className="provider-config-generic-provider-list">
                {args.genericProviderConfigurations.map((provider) => (
                  <article key={provider.id} className="provider-config-generic-provider-item">
                    <div className="provider-config-status-list">
                      <p className="provider-config-status-item"><strong>Name:</strong> {provider.displayName}</p>
                      <p className="provider-config-status-item"><strong>ID:</strong> {provider.id}</p>
                      <p className="provider-config-status-item"><strong>Base URL:</strong> {provider.baseUrl}</p>
                      <p className="provider-config-status-item"><strong>Models:</strong> {provider.modelIds.join(', ') || 'None configured'}</p>
                      <p className="provider-config-status-item"><strong>Default model:</strong> {provider.defaultModelId ?? 'Not set'}</p>
                      <p className="provider-config-status-item"><strong>Enabled:</strong> {provider.enabled ? 'Yes' : 'No'}</p>
                      <p className="provider-config-status-item"><strong>Default provider:</strong> {provider.isDefault ? 'Yes' : 'No'}</p>
                      <p className="provider-config-status-item"><strong>API key:</strong> {provider.apiKeyConfigured ? 'Configured' : 'Missing'}</p>
                    </div>
                    <div className="provider-config-generic-provider-actions">
                      <button
                        type="button"
                        className="provider-config-secondary"
                        onClick={() => args.onStartGenericProviderEdit(provider)}
                        disabled={args.providerConfigPending !== null}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="provider-config-secondary provider-config-danger"
                        onClick={() => args.onGenericProviderDelete(provider.id)}
                        disabled={args.providerConfigPending !== null}
                      >
                        {args.providerConfigPending === `generic-openai-delete:${provider.id}` ? 'Deleting...' : 'Delete'}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
          <form className="provider-config-card provider-config-form provider-config-generic-form" onSubmit={args.onGenericProviderSubmit}>
            <p className="provider-config-copy">
              {args.isEditingGenericProvider
                ? 'Update provider metadata, model ids, or optional API key rotation.'
                : 'Add a new OpenAI-compatible provider. API key is required for the first save and stored securely.'}
            </p>
            <label className="provider-config-field">
              <span>Provider ID</span>
              <input
                type="text"
                value={args.genericProviderId}
                onChange={(event) => args.onGenericProviderIdChange(event.target.value)}
                placeholder="my-openai-provider"
                disabled={args.isEditingGenericProvider}
              />
            </label>
            <label className="provider-config-field">
              <span>Display Name</span>
              <input
                type="text"
                value={args.genericProviderDisplayName}
                onChange={(event) => args.onGenericProviderDisplayNameChange(event.target.value)}
                placeholder="My OpenAI Provider"
              />
            </label>
            <label className="provider-config-field">
              <span>Base URL</span>
              <input
                type="url"
                value={args.genericProviderBaseUrl}
                onChange={(event) => args.onGenericProviderBaseUrlChange(event.target.value)}
                placeholder="https://api.openai.com/v1"
              />
            </label>
            <label className="provider-config-field">
              <span>API Key</span>
              <input
                type="password"
                value={args.genericProviderApiKey}
                onChange={(event) => args.onGenericProviderApiKeyChange(event.target.value)}
                placeholder={args.isEditingGenericProvider ? 'Leave blank to keep current key' : 'Provider API key'}
              />
            </label>
            <label className="provider-config-field">
              <span>Models (one per line or comma-separated)</span>
              <textarea
                value={args.genericProviderModelsInput}
                onChange={(event) => args.onGenericProviderModelsInputChange(event.target.value)}
                placeholder={'gpt-5\ngpt-5-mini'}
                rows={4}
              />
            </label>
            <label className="provider-config-field">
              <span>Default Model ID</span>
              <input
                type="text"
                value={args.genericProviderDefaultModelId}
                onChange={(event) => args.onGenericProviderDefaultModelIdChange(event.target.value)}
                placeholder="gpt-5-mini"
              />
            </label>
            <label className="provider-config-checkbox">
              <input
                type="checkbox"
                checked={args.genericProviderEnabled}
                onChange={(event) => args.onGenericProviderEnabledChange(event.target.checked)}
              />
              <span>Enabled</span>
            </label>
            <label className="provider-config-checkbox">
              <input
                type="checkbox"
                checked={args.genericProviderSetAsDefault}
                onChange={(event) => args.onGenericProviderSetAsDefaultChange(event.target.checked)}
              />
              <span>Use as default provider</span>
            </label>
            <div className="provider-config-generic-form-actions">
              <button type="submit" className="provider-config-primary" disabled={args.providerConfigPending !== null}>
                {args.providerConfigPending === 'generic-openai-save'
                  ? 'Saving...'
                  : args.isEditingGenericProvider
                    ? 'Update Provider'
                    : 'Save Provider'}
              </button>
              <button
                type="button"
                className="provider-config-secondary"
                onClick={args.onStartGenericProviderCreate}
                disabled={args.providerConfigPending !== null}
              >
                {args.isEditingGenericProvider ? 'Cancel Edit' : 'Clear Form'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}

function renderTalkBanner(args: {
  conversation: DesktopTalkActiveConversation;
}) {
  const continuationPrompt = args.conversation.continuationPrompt;

  return (
    <section className="talk-banner" aria-label="talk-banner">
      <div className="talk-banner-copy">
        <p className="talk-banner-eyebrow">Agent Talk</p>
        <h2>
          {args.conversation.status === 'requesting'
            ? `Requesting pid ${args.conversation.peerPid}`
            : `Talking to pid ${args.conversation.peerPid}`}
        </h2>
        <p className="talk-banner-meta">
          Turns {args.conversation.turnCount}
          {' · '}
          Limit {args.conversation.turnLimit}
          {' · '}
          {args.conversation.initiatedBy === 'local' ? 'Started here' : 'Accepted here'}
        </p>
        <p className="talk-banner-copyline">
          {continuationPrompt
            ? `Waiting for both sides to continue after ${continuationPrompt.roundCount} turns.`
            : `Only /talkto ${args.conversation.peerPid} end is accepted while this talk session is active.`}
        </p>
      </div>
    </section>
  );
}

function renderTalkRequestModal(args: {
  request: DesktopTalkState['incomingRequest'];
  isPending: boolean;
  onAccept: () => void;
  onReject: () => void;
}) {
  if (!args.request) {
    return null;
  }

  return (
    <div className="session-modal-overlay" role="dialog" aria-modal="true" aria-label="talk-request-dialog">
      <section className="session-modal talk-modal">
        <header className="session-modal-header">
          <div>
            <p className="session-panel-eyebrow">Agent Talk Request</p>
            <h2>来自 pid {args.request.fromPid} 的对话请求</h2>
            <p className="session-panel-copy">{args.request.fromAgentProfileName ?? 'Unknown agent'}</p>
          </div>
        </header>
        <div className="talk-modal-body">
          <p>{args.request.message}</p>
        </div>
        <footer className="session-modal-actions">
          <button type="button" className="provider-config-primary" onClick={args.onAccept} disabled={args.isPending}>
            {args.isPending ? '处理中...' : '接受'}
          </button>
          <button type="button" className="provider-config-secondary" onClick={args.onReject} disabled={args.isPending}>
            拒绝
          </button>
        </footer>
      </section>
    </div>
  );
}

function renderTalkContinuationModal(args: {
  conversation: DesktopTalkActiveConversation;
  prompt: DesktopTalkContinuationPrompt;
  isPending: boolean;
  onContinue: () => void;
  onEnd: () => void;
}) {
  const canDecide = args.prompt.localDecision === 'pending';

  return (
    <div className="session-modal-overlay" role="dialog" aria-modal="true" aria-label="talk-continuation-dialog">
      <section className="session-modal talk-modal">
        <header className="session-modal-header">
          <div>
            <p className="session-panel-eyebrow">Talk Turn Limit</p>
            <h2>继续与 pid {args.conversation.peerPid} 对话？</h2>
            <p className="session-panel-copy">已达到 {args.prompt.roundCount} 轮，对话需双方确认后继续。</p>
          </div>
        </header>
        <div className="talk-modal-body">
          <p>本地状态：{formatTalkDecision(args.prompt.localDecision)}</p>
          <p>对端状态：{formatTalkDecision(args.prompt.remoteDecision)}</p>
        </div>
        <footer className="session-modal-actions">
          <button type="button" className="provider-config-primary" onClick={args.onContinue} disabled={!canDecide || args.isPending}>
            {args.isPending ? '处理中...' : canDecide ? '继续' : '已确认，等待对端'}
          </button>
          <button type="button" className="provider-config-secondary" onClick={args.onEnd} disabled={!canDecide || args.isPending}>
            结束对话
          </button>
        </footer>
      </section>
    </div>
  );
}

function formatTalkDecision(value: DesktopTalkContinuationPrompt['localDecision']): string {
  switch (value) {
    case 'approved':
      return '已同意';
    case 'rejected':
      return '已拒绝';
    case 'pending':
    default:
      return '等待中';
  }
}

function formatProviderAuthState(value: DesktopProviderStatus['authState']): string {
  switch (value) {
    case 'configured':
      return 'Configured';
    case 'invalid':
      return 'Configured but invalid';
    case 'missing':
    default:
      return 'Not configured';
  }
}

function formatCredentialSource(value: DesktopProviderStatus['credentialSource']): string {
  switch (value) {
    case 'windows-credential-manager':
      return 'Windows Credential Manager';
    case 'config-file':
      return 'Config file';
    case 'external-login':
      return 'External login';
    case 'env':
    default:
      return 'Environment variable';
  }
}

function parseGenericProviderModelIds(value: string): string[] {
  if (!value.trim()) {
    return [];
  }

  const parsedModelIds = value
    .split(/[\n,]/g)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return Array.from(new Set(parsedModelIds));
}

function isValidGenericProviderId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(value);
}

function clampToolApprovalSidebarWidth(value: number): number {
  return Math.min(TOOL_APPROVAL_SIDEBAR_MAX_WIDTH, Math.max(TOOL_APPROVAL_SIDEBAR_MIN_WIDTH, Math.round(value)));
}

function getToolApprovalDisplayLabel(targetLabel: string): string {
  const trimmed = targetLabel.trim();
  if (!trimmed) {
    return 'workspace';
  }

  const normalized = trimmed.replace(/\\/g, '/');
  if (!normalized.includes('/')) {
    return trimmed;
  }

  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  return segments.at(-1) ?? trimmed;
}

function truncateToolApprovalText(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxChars - 2)).trimEnd()}..`;
}

function findProviderProfile(profiles: ProviderProfile[], providerId: string | null): ProviderProfile | null {
  if (!providerId) {
    return null;
  }

  return profiles.find((provider) => provider.id === providerId) ?? null;
}

function renderAgentPicker(
  agentProfiles: AgentProfileTemplate[],
  assignedProfileIds: ReadonlySet<string>,
  startingProfileId: string | null,
  startupError: string | null,
  onStart: (profileId: string) => void,
  onCancel: (() => void) | null,
) {
  return (
    <section className="agent-picker" aria-label="agent-profile-picker">
      <header className="agent-picker-header">
        <p className="agent-picker-eyebrow">Agent Bootstrap</p>
        <h1>Select an agent profile</h1>
        <p className="agent-picker-copy">Each desktop window becomes one agent instance. Choose the profile that should own this conversation.</p>
      </header>
      {onCancel ? (
        <div className="agent-picker-actions">
          <button type="button" className="agent-picker-cancel" onClick={onCancel}>
            Cancel
          </button>
        </div>
      ) : null}
      {startupError ? <p className="agent-picker-error">{startupError}</p> : null}
      <div className="agent-picker-grid">
        {agentProfiles.map((profile) => (
          <article key={profile.id} className="agent-card">
            <header className="agent-card-header">
              <h2>{profile.name}</h2>
              <span className="agent-card-id">{profile.id}</span>
            </header>
            <p className="agent-card-description">{profile.description}</p>
            <div className="agent-card-tags">
              <span>{profile.goalDirectives[0] ?? 'General purpose'}</span>
              <span>{profile.styleDirectives[0] ?? 'Default style'}</span>
            </div>
            <button
              type="button"
              className="agent-card-button"
              onClick={() => void onStart(profile.id)}
              disabled={startingProfileId !== null || assignedProfileIds.has(profile.id)}
            >
              {assignedProfileIds.has(profile.id)
                ? 'In use by another tab'
                : startingProfileId === profile.id ? 'Starting...' : 'Start with this agent'}
            </button>
          </article>
        ))}
      </div>
    </section>
  );
}

function renderSessionSidebar(args: {
  sessions: AgentSessionSummary[];
  activeSessionId: string | null;
  selectedSessionId: string | null;
  agentProfileName: string | null;
  error: string | null;
  disabled: boolean;
  isCreatingSession: boolean;
  sessionSearchQuery: string;
  sessionSortMode: SessionSortMode;
  isNewSessionComposerOpen: boolean;
  newSessionTitle: string;
  onCreateSession: () => void;
  onOpenNewSessionComposer: () => void;
  onCancelNewSessionComposer: () => void;
  onNewSessionTitleChange: (value: string) => void;
  onSessionSearchQueryChange: (value: string) => void;
  onSessionSortModeChange: (value: SessionSortMode) => void;
  onSelectSession: (session: AgentSessionSummary) => void;
  onInspectSession: (session: AgentSessionSummary) => void;
}) {
  return (
    <section className="session-panel">
      <header className="session-panel-header">
        <div className="session-panel-header-main">
          <p className="session-panel-eyebrow">Session Sidebar</p>
          <p className="session-panel-copy">{args.agentProfileName ?? 'No agent selected'}</p>
        </div>
        <div className="session-panel-header-actions">
          {!args.isNewSessionComposerOpen ? (
            <button
              type="button"
              className="session-panel-new"
              onClick={args.onOpenNewSessionComposer}
              disabled={args.disabled || args.isCreatingSession}
            >
              New
            </button>
          ) : null}
        </div>
      </header>
      <div className="session-panel-controls">
        <label className="session-panel-search">
          <input
            aria-label="Search sessions"
            type="text"
            value={args.sessionSearchQuery}
            onChange={(event) => args.onSessionSearchQueryChange(event.target.value)}
            placeholder="Search session titles or content"
            disabled={args.disabled}
          />
        </label>
        <label className="session-panel-sort">
          <select
            aria-label="Sort sessions"
            value={args.sessionSortMode}
            onChange={(event) => args.onSessionSortModeChange(event.target.value as SessionSortMode)}
            disabled={args.disabled}
          >
            <option value="updated-desc">Most recent</option>
            <option value="updated-asc">Oldest first</option>
          </select>
        </label>
      </div>
      {args.isNewSessionComposerOpen ? (
        <div className="session-panel-actions">
          <div className="session-panel-new-composer">
            <input
              type="text"
              value={args.newSessionTitle}
              onChange={(event) => args.onNewSessionTitleChange(event.target.value)}
              placeholder="Enter a session title"
              disabled={args.disabled || args.isCreatingSession}
            />
            <div className="session-panel-new-composer-actions">
              <button
                type="button"
                className="session-panel-new"
                onClick={args.onCreateSession}
                disabled={args.disabled || args.isCreatingSession || !args.newSessionTitle.trim()}
              >
                {args.isCreatingSession ? 'Creating...' : 'Create'}
              </button>
              <button
                type="button"
                className="session-panel-new-secondary"
                onClick={args.onCancelNewSessionComposer}
                disabled={args.isCreatingSession}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {args.error ? <p className="session-panel-error">{args.error}</p> : null}
      {args.disabled ? (
        <p className="session-panel-empty">Select an agent and provider setup first.</p>
      ) : args.sessions.length === 0 ? (
        <p className="session-panel-empty">No sessions matched the current filter.</p>
      ) : (
        <div className="session-list">
          {args.sessions.map((session) => (
            <article
              key={session.id}
              className={`session-card ${session.id === args.activeSessionId ? 'session-card-active' : ''} ${session.id === args.selectedSessionId ? 'session-card-selected' : ''}`}
              aria-selected={session.id === args.selectedSessionId}
              onClick={() => args.onSelectSession(session)}
              onDoubleClick={() => args.onInspectSession(session)}
            >
              <span className="session-card-accent" aria-hidden="true" />
              <header className="session-card-header">
                <h3>{session.title}</h3>
                {session.id === args.activeSessionId ? <span className="session-card-badge">Current</span> : null}
              </header>
              <p className="session-card-meta">{formatSessionState(session.status)} · {formatTimestamp(session.updatedAt)}</p>
              <p className="session-card-meta">{session.messageCount} messages · {session.selectedMemoryCount} selected memories</p>
              <p className="session-card-preview">{getSessionPreview(session)}</p>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function renderSessionInspectorModal(args: {
  session: AgentSessionSummary;
  memories: MemoryRecord[];
  activeSessionId: string | null;
  error: string | null;
  isLoading: boolean;
  isSelecting: boolean;
  onClose: () => void;
  onSelect: () => void;
}) {
  return (
    <div className="session-modal-overlay" role="dialog" aria-modal="true" aria-label="session-memory-dialog">
      <section className="session-modal">
        <header className="session-modal-header">
          <div>
            <p className="session-panel-eyebrow">Session Memories</p>
            <h2>{args.session.title}</h2>
            <p className="session-panel-copy">{formatSessionState(args.session.status)} · {args.session.messageCount} messages · Updated {formatTimestamp(args.session.updatedAt)}</p>
          </div>
        </header>
        {args.error ? <p className="session-panel-error">{args.error}</p> : null}
        <div className="session-memory-strip">
          {args.isLoading ? (
            <p className="session-panel-empty">Loading session memories...</p>
          ) : args.memories.length === 0 ? (
            <p className="session-panel-empty">No memory records found for this session.</p>
          ) : (
            <div className="session-memory-grid">
              {args.memories.map((memory) => (
                <article key={memory.id} className="session-memory-card">
                  <header className="session-memory-card-header">
                    <h3>{memory.title}</h3>
                    <span>{memory.derivationType}</span>
                  </header>
                  <p className="session-memory-meta">{memory.scope} · depth {memory.summaryDepth} · {formatTimestamp(memory.updatedAt)}</p>
                  <p className="session-memory-content">{memory.content}</p>
                  <div className="session-memory-tags">
                    {memory.tags.map((tag) => (
                      <span key={`${memory.id}-${tag}`}>{tag}</span>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
        <footer className="session-modal-actions">
          <button
            type="button"
            className="provider-config-primary"
            onClick={args.onSelect}
            disabled={args.isSelecting || args.session.id === args.activeSessionId}
          >
            {args.session.id === args.activeSessionId ? '当前会话' : args.isSelecting ? '选择中...' : '选择'}
          </button>
          <button type="button" className="provider-config-secondary" onClick={args.onClose}>
            取消
          </button>
        </footer>
      </section>
    </div>
  );
}

function renderTranscriptEntry(
  entry: TranscriptEntry,
  actions: {
    readonly onOpenFileChange: (fileChange: RendererFileChange) => void;
    readonly answerTimerNowMs: number;
    readonly onActionClick: (prompt: string) => void;
    readonly activeActionPrompt: string;
    readonly answerAvatarSrc: string;
    readonly answerLabel: string;
  },
) {
  if ('role' in entry) {
    if (entry.role === 'assistant') {
      const handoff = parseTaskHandoff(entry.content);
      const thinkingDuration = entry.startedAtMs === undefined
        ? null
        : formatThinkingDuration(entry.startedAtMs, entry.completedAtMs ?? actions.answerTimerNowMs);
      return (
        <article key={entry.id} className={`chat-entry chat-entry-answer chat-entry-answer-${entry.blockType} ${entry.status === 'pending' ? 'chat-entry-answer-pending' : ''}`}>
          <div className="chat-entry-header">
            <img className="chat-entry-avatar" src={actions.answerAvatarSrc} alt="" aria-hidden="true" />
            <header className="chat-entry-label">{actions.answerLabel}</header>
            {thinkingDuration ? <span className="chat-entry-thinking-duration">{thinkingDuration}</span> : null}
          </div>
          {renderAnswerContent(entry.content, handoff)}
          {renderFileChangeSummary(entry.fileChanges, actions.onOpenFileChange)}
          {entry.actions && entry.actions.length > 0 && (
            <div className="action-buttons-bar" role="group" aria-label="Suggested next steps">
              {entry.actions.map((action) => (
                <button
                  key={action.id}
                  className={actions.activeActionPrompt === action.prompt ? 'action-button action-button-selected' : 'action-button'}
                  type="button"
                  aria-label={`Suggested next step: ${action.label}`}
                  aria-pressed={actions.activeActionPrompt === action.prompt}
                  title={action.description || action.label}
                  onClick={() => actions.onActionClick(action.prompt)}
                >
                  {action.label}
                </button>
              ))}
            </div>
          )}
          {renderMessageTrace(`${entry.id}-messages`, entry.messageTrace, { scrollable: entry.blockType === 'task-result' })}
        </article>
      );
    }

    return (
      <article key={entry.id} className="chat-entry chat-entry-user">
        <div className="chat-entry-header">
          <img className="chat-entry-avatar chat-entry-avatar-user" src={puebloAvatarUrl} alt="" aria-hidden="true" />
          <header className="chat-entry-label">You</header>
        </div>
        <p className="chat-entry-body">{entry.content}</p>
        {renderMessageTrace(`${entry.id}-messages`, entry.messageTrace, { scrollable: false })}
      </article>
    );
  }

  if (entry.collapsed) {
    return (
      <div key={entry.id} className="output-block-stack">
        <details className={`output-block output-block-${entry.type}`}>
          <summary>{entry.title}</summary>
          <pre>{entry.content}</pre>
        </details>
        {renderMessageTrace(`${entry.id}-messages`, entry.messageTrace, { scrollable: false })}
      </div>
    );
  }

  const isAnswerBlock = entry.type === 'task-result' || entry.type === 'command-result' || entry.type === 'error';

  if (isAnswerBlock) {
    const handoff = parseTaskHandoff(entry.content);
    return (
      <article key={entry.id} className={`chat-entry chat-entry-answer chat-entry-answer-${entry.type}`}>
        <div className="chat-entry-header">
          <img className="chat-entry-avatar" src={actions.answerAvatarSrc} alt="" aria-hidden="true" />
          <header className="chat-entry-label">{actions.answerLabel}</header>
        </div>
        {renderAnswerContent(entry.content, handoff)}
        {renderFileChangeSummary(entry.fileChanges, actions.onOpenFileChange)}
        {renderMessageTrace(`${entry.id}-messages`, entry.messageTrace, { scrollable: entry.type === 'task-result' })}
      </article>
    );
  }

  return (
    <div key={entry.id} className="output-block-stack">
      <article className={`output-block output-block-${entry.type}`}>
        <header className="output-block-title">{entry.title}</header>
        <pre className="output-block-content">{entry.content}</pre>
      </article>
      {renderMessageTrace(`${entry.id}-messages`, entry.messageTrace, { scrollable: false })}
    </div>
  );
}

function formatExecCommandArgs(execCommand: RendererExecCommand): string {
  return execCommand.args.length > 0 ? execCommand.args.join(' ') : '(no arguments)';
}

const ExecCommandGroup = React.memo(function ExecCommandGroup(args: {
  readonly commands: readonly ExecCommandTranscriptEntry[];
}) {
  const [isOpen, setIsOpen] = useState(false);
  const count = args.commands.length;

  return (
    <section className="exec-command-group" aria-label={`Command executions (${count})`}>
      <button
        type="button"
        className="exec-command-group-trigger"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((previous) => !previous)}
      >
        <span className="exec-command-group-title">Command executions</span>
        <span className="exec-command-group-count">{count}</span>
      </button>
      {isOpen ? (
        <ul className="exec-command-list">
          {args.commands.map((command, index) => (
            <ExecCommandRow key={command.id} index={index + 1} entry={command} />
          ))}
        </ul>
      ) : null}
    </section>
  );
});

const ExecCommandRow = React.memo(function ExecCommandRow(args: {
  readonly index: number;
  readonly entry: ExecCommandTranscriptEntry;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const argsText = formatExecCommandArgs(args.entry.execCommand);

  return (
    <li className="exec-command-row">
      <button
        type="button"
        className="exec-command-row-trigger"
        aria-expanded={isExpanded}
        onClick={() => setIsExpanded((previous) => !previous)}
      >
        <span className="exec-command-row-index" aria-hidden="true">
          {args.index}
        </span>
        <span className="exec-command-row-command">{args.entry.execCommand.command}</span>
        <span className="exec-command-row-args">{argsText}</span>
      </button>
      {isExpanded ? (
        <div className="exec-command-row-body">
          <p className="exec-command-row-meta">
            <span className="exec-command-row-meta-label">Command</span>
            <span className="exec-command-row-meta-value">{args.entry.execCommand.rawCommand}</span>
          </p>
          <p className="exec-command-row-meta">
            <span className="exec-command-row-meta-label">Args</span>
            <span className="exec-command-row-meta-value">{argsText}</span>
          </p>
          <pre className="exec-command-row-output">{args.entry.content}</pre>
        </div>
      ) : null}
    </li>
  );
});

function createTranscriptEntriesFromSession(session: Session): TranscriptEntry[] {
  return session.messageHistory
    .slice()
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => mapSessionMessageToTranscriptEntry(message));
}

function partitionTranscriptEntries(entries: TranscriptEntry[]): {
  readonly archivedGroups: TranscriptGroup[];
  readonly visibleEntries: TranscriptEntry[];
} {
  const groups = createTranscriptGroups(entries);
  if (groups.length <= VISIBLE_TRANSCRIPT_GROUP_LIMIT) {
    return {
      archivedGroups: [],
      visibleEntries: entries,
    };
  }

  return {
    archivedGroups: groups.slice(0, groups.length - VISIBLE_TRANSCRIPT_GROUP_LIMIT),
    visibleEntries: groups.slice(-VISIBLE_TRANSCRIPT_GROUP_LIMIT).flatMap((group) => group.entries),
  };
}

function createTranscriptGroups(entries: TranscriptEntry[]): TranscriptGroup[] {
  const groups: TranscriptGroup[] = [];
  let currentGroup: TranscriptEntry[] = [];

  const pushCurrentGroup = () => {
    if (currentGroup.length === 0) {
      return;
    }

    const [firstEntry] = currentGroup;
    groups.push({
      id: `transcript-group-${firstEntry.id}`,
      entries: currentGroup,
      createdAt: firstEntry.createdAt,
      searchText: currentGroup.map((entry) => getTranscriptEntrySearchText(entry)).join('\n').toLowerCase(),
    });
    currentGroup = [];
  };

  for (const entry of entries) {
    if ('role' in entry && entry.role === 'user') {
      pushCurrentGroup();
      currentGroup = [entry];
      continue;
    }

    if (currentGroup.length === 0) {
      currentGroup = [entry];
      pushCurrentGroup();
      continue;
    }

    currentGroup = [...currentGroup, entry];
  }

  pushCurrentGroup();
  return groups;
}

function getTranscriptEntrySearchText(entry: TranscriptEntry): string {
  if ('role' in entry) {
    return `${entry.role} ${entry.content}`;
  }

  return `${entry.title} ${entry.content}`;
}

function doesTranscriptGroupMatch(group: TranscriptGroup, query: string): boolean {
  return group.searchText.includes(query.trim().toLowerCase());
}

function mapSessionMessageToTranscriptEntry(message: SessionMessage): TranscriptEntry {
  if (message.role === 'user') {
    return {
      id: message.id,
      role: 'user',
      content: message.content,
      createdAt: message.createdAt,
      messageTrace: [],
    };
  }

  if (message.role === 'assistant') {
    return {
      id: message.id,
      role: 'assistant',
      content: message.content,
      createdAt: message.createdAt,
      startedAtMs: undefined,
      completedAtMs: undefined,
      messageTrace: [],
      fileChanges: [],
      status: 'complete',
      blockType: 'task-result',
    };
  }

  return {
    id: message.id,
    type: message.role === 'tool' ? 'tool-result' : 'system',
    title: message.role === 'tool' ? `Tool: ${message.toolName ?? 'unknown'}` : 'System Message',
    content: message.content,
    collapsed: false,
    messageTrace: [],
    fileChanges: [],
    sourceRefs: [],
    createdAt: message.createdAt,
  };
}

function selectLatestTodoMemory(memories: MemoryRecord[]): MemoryRecord | null {
  const todoMemories = memories
    .filter((memory) => memory.tags.includes('todo'))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.createdAt.localeCompare(left.createdAt));

  return todoMemories[0] ?? null;
}

function selectSelectedTodoMemory(memories: MemoryRecord[], selectedMemoryIds: string[], hasActiveWorkflow: boolean): MemoryRecord | null {
  if (!hasActiveWorkflow) {
    return null;
  }

  const todoMemories = memories
    .filter((memory) => memory.tags.includes('todo'))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.createdAt.localeCompare(left.createdAt));

  if (selectedMemoryIds.length === 0) {
    return todoMemories[0] ?? null;
  }

  const selectedMemoryIdSet = new Set(selectedMemoryIds);

  return todoMemories.find((memory) => selectedMemoryIdSet.has(memory.id)) ?? todoMemories[0] ?? null;
}

function extractWorkflowIdFromMemory(memory: MemoryRecord | null): string | null {
  if (!memory) {
    return null;
  }

  const workflowIdLine = memory.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith('workflowId:'));

  if (!workflowIdLine) {
    return null;
  }

  const workflowId = workflowIdLine.slice('workflowId:'.length).trim();
  return workflowId.length > 0 ? workflowId : null;
}

function buildWorkflowGoalFromTodo(memory: MemoryRecord, items: WorkflowTodoItem[]): string {
  const taskSummary = items
    .slice(0, 5)
    .map((item) => item.title)
    .join('; ');
  const goal = taskSummary.length > 0
    ? `Resume the pending workflow tasks from \"${memory.title}\": ${taskSummary}`
    : `Resume the pending workflow tasks from \"${memory.title}\".`;

  return goal.length <= 320 ? goal : `${goal.slice(0, 317)}...`;
}

function parseTodoMemoryItems(memory: MemoryRecord | null): WorkflowTodoItem[] {
  if (!memory) {
    return [];
  }

  return memory.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.replace(/^-\s*/, ''))
    .map((line) => {
      const separatorIndex = line.indexOf(':');

      if (separatorIndex === -1) {
        return {
          id: 'todo',
          title: line,
        };
      }

      return {
        id: line.slice(0, separatorIndex).trim(),
        title: line.slice(separatorIndex + 1).trim(),
      };
    })
    .filter((item) => item.title.length > 0);
}

function formatSessionState(status: Session['status']): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'archived':
      return 'Archived';
    case 'deleted':
      return 'Deleted';
    default:
      return status;
  }
}

function formatTimestamp(value: string): string {
  try {
    return new Date(value).toLocaleString();
  } catch {
    return value;
  }
}

function getSessionPreview(session: AgentSessionSummary): string {
  return session.preview;
}

function filterSessions(sessions: AgentSessionSummary[], query: string): AgentSessionSummary[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return sessions;
  }

  return sessions.filter((session) => {
    const haystacks = [
      session.title,
      session.preview,
    ];

    return haystacks.some((value) => value.toLowerCase().includes(normalizedQuery));
  });
}

function sortSessions(sessions: AgentSessionSummary[], mode: SessionSortMode): AgentSessionSummary[] {
  const nextSessions = [...sessions];
  nextSessions.sort((left, right) => {
    const comparison = left.updatedAt.localeCompare(right.updatedAt) || left.createdAt.localeCompare(right.createdAt);
    return mode === 'updated-desc' ? -comparison : comparison;
  });
  return nextSessions;
}

function isAnswerBlock(entry: RendererOutputBlock): entry is RendererOutputBlock & { type: 'task-result' | 'command-result' | 'error' } {
  return entry.type === 'task-result' || entry.type === 'command-result' || entry.type === 'error';
}

function upsertRendererBlock(previous: TranscriptEntry[], nextBlock: RendererOutputBlock): TranscriptEntry[] {
  if (!shouldDisplayRendererBlock(nextBlock)) {
    return previous;
  }

  const existingIndex = previous.findIndex((entry) => !('role' in entry) && entry.id === nextBlock.id);

  if (existingIndex === -1) {
    return [...previous, nextBlock];
  }

  const nextEntries = [...previous];
  nextEntries[existingIndex] = nextBlock;
  return nextEntries;
}

function shouldDisplayRendererBlock(block: RendererOutputBlock): boolean {
  if (block.type === 'system' && (block.title === 'Agent Activity' || block.title === 'Assistant Draft')) {
    return false;
  }

  return block.type === 'task-result'
    || block.type === 'command-result'
    || block.type === 'error'
    || (block.type === 'tool-result' && Boolean(block.execCommand))
    || (block.type === 'system' && !block.collapsed);
}

function renderFileChangeSummary(
  fileChanges: RendererFileChange[] | null | undefined,
  onOpenFileChange: (fileChange: RendererFileChange) => void,
) {
  if (!fileChanges || fileChanges.length === 0) {
    return null;
  }

  return (
    <details className="chat-entry-file-changes">
      <summary className="chat-entry-file-changes-summary">
        <span>Changed Files</span>
        <span className="chat-entry-file-changes-count">{fileChanges.length}</span>
      </summary>
      <ul className="chat-entry-file-changes-list">
        {fileChanges.map((fileChange) => (
          <li key={`${fileChange.absolutePath}-${fileChange.changeType}`} className="chat-entry-file-changes-item">
            <button
              type="button"
              className="chat-entry-file-link"
              onClick={() => {
                onOpenFileChange(fileChange);
              }}
            >
              {fileChange.path}
            </button>
            <span className={`chat-entry-file-change-badge chat-entry-file-change-badge-${fileChange.changeType}`}>
              {formatFileChangeType(fileChange.changeType)}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function renderAnswerContent(content: string, handoff: TaskHandoffSummary | null) {
  if (!handoff) {
    return <p className="chat-entry-body">{content}</p>;
  }

  return (
    <>
      {handoff.leadingContent ? <p className="chat-entry-body">{handoff.leadingContent}</p> : null}
      <details className="task-handoff-card">
        <summary className="task-handoff-card-summary">
          <span className="task-handoff-card-title">Continue This Task</span>
          <span className="task-handoff-card-metrics">
            <span className="task-handoff-card-metric">已完成 {handoff.completedItems.length} 项</span>
            <span className="task-handoff-card-metric">剩余 {handoff.remainingItems.length} 项</span>
          </span>
          <span className="task-handoff-card-next">建议继续：{handoff.nextRequestSummary}</span>
        </summary>
        <div className="task-handoff-card-content">
          {renderTaskHandoffSection('本轮已完成', handoff.completedItems)}
          {renderTaskHandoffSection('剩余工作', handoff.remainingItems)}
          {renderTaskHandoffSection('建议下一轮', handoff.nextRequestItems)}
        </div>
      </details>
    </>
  );
}

function renderTaskHandoffSection(title: string, items: string[]) {
  return (
    <section className="task-handoff-section">
      <h3>{title}</h3>
      <ul>
        {items.map((item, index) => (
          <li key={`${title}-${index}`}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

interface TaskHandoffSummary {
  readonly leadingContent: string | null;
  readonly completedItems: string[];
  readonly remainingItems: string[];
  readonly nextRequestItems: string[];
  readonly nextRequestSummary: string;
}

function parseTaskHandoff(content: string): TaskHandoffSummary | null {
  const normalizedContent = content.replace(/\r\n/g, '\n');
  const completedHeadingIndex = normalizedContent.indexOf('Completed this round');
  const remainingHeadingIndex = normalizedContent.indexOf('\nRemaining work');
  const nextHeadingIndex = normalizedContent.indexOf('\nRecommended next request');

  if (completedHeadingIndex === -1 || remainingHeadingIndex === -1 || nextHeadingIndex === -1) {
    return null;
  }

  const leadingContent = normalizedContent.slice(0, completedHeadingIndex).trim() || null;
  const completedBody = normalizedContent
    .slice(completedHeadingIndex + 'Completed this round'.length, remainingHeadingIndex)
    .trim();
  const remainingBody = normalizedContent
    .slice(remainingHeadingIndex + '\nRemaining work'.length, nextHeadingIndex)
    .trim();
  const nextBody = normalizedContent
    .slice(nextHeadingIndex + '\nRecommended next request'.length)
    .trim();

  const completedItems = parseTaskHandoffItems(completedBody);
  const remainingItems = parseTaskHandoffItems(remainingBody);
  const nextRequestItems = parseTaskHandoffItems(nextBody);

  if (completedItems.length === 0 || remainingItems.length === 0 || nextRequestItems.length === 0) {
    return null;
  }

  return {
    leadingContent,
    completedItems,
    remainingItems,
    nextRequestItems,
    nextRequestSummary: nextRequestItems[0] ?? '',
  };
}

function parseTaskHandoffItems(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^[-*]\s*/, '').replace(/^\d+\.\s*/, '').trim())
    .filter((line) => line.length > 0);
}

function renderFileChangePreviewModal(args: {
  readonly fileChange: RendererFileChange;
  readonly onClose: () => void;
}) {
  const diffLines = buildFileChangePreviewLines(args.fileChange);

  return (
    <div className="session-modal-overlay" role="dialog" aria-modal="true" aria-label="file-change-preview-dialog">
      <section className="session-modal file-change-modal">
        <header className="session-modal-header">
          <div>
            <p className="session-panel-eyebrow">File Change Preview</p>
            <h2>{args.fileChange.path}</h2>
            <p className="session-panel-copy">{formatFileChangeType(args.fileChange.changeType)} · {args.fileChange.absolutePath}</p>
          </div>
        </header>
        <div className="file-change-preview" aria-label="file-change-preview-content">
          {diffLines.length === 0 ? <p className="session-panel-empty">No file content to display.</p> : diffLines.map((line, index) => (
            <div key={`${line.type}-${index}-${line.text}`} className={`file-change-line file-change-line-${line.type}`}>
              <span className="file-change-line-number">{line.previousLineNumber ?? ''}</span>
              <span className="file-change-line-number">{line.currentLineNumber ?? ''}</span>
              <code className="file-change-line-text">{line.text || ' '}</code>
            </div>
          ))}
        </div>
        <footer className="session-modal-actions">
          <button type="button" className="provider-config-primary" onClick={args.onClose}>
            关闭
          </button>
        </footer>
      </section>
    </div>
  );
}

function buildFileChangePreviewLines(fileChange: RendererFileChange): Array<{
  readonly type: 'context' | 'added' | 'removed';
  readonly text: string;
  readonly previousLineNumber?: number;
  readonly currentLineNumber?: number;
}> {
  const previousLines = splitPreviewContent(fileChange.previousContent);
  const currentLines = splitPreviewContent(fileChange.currentContent);
  const lcs = Array.from({ length: previousLines.length + 1 }, () => Array<number>(currentLines.length + 1).fill(0));

  for (let previousIndex = previousLines.length - 1; previousIndex >= 0; previousIndex -= 1) {
    for (let currentIndex = currentLines.length - 1; currentIndex >= 0; currentIndex -= 1) {
      lcs[previousIndex]![currentIndex] = previousLines[previousIndex] === currentLines[currentIndex]
        ? 1 + (lcs[previousIndex + 1]?.[currentIndex + 1] ?? 0)
        : Math.max(lcs[previousIndex + 1]?.[currentIndex] ?? 0, lcs[previousIndex]?.[currentIndex + 1] ?? 0);
    }
  }

  const result: Array<{
    readonly type: 'context' | 'added' | 'removed';
    readonly text: string;
    readonly previousLineNumber?: number;
    readonly currentLineNumber?: number;
  }> = [];

  let previousIndex = 0;
  let currentIndex = 0;

  while (previousIndex < previousLines.length && currentIndex < currentLines.length) {
    if (previousLines[previousIndex] === currentLines[currentIndex]) {
      result.push({
        type: 'context',
        text: currentLines[currentIndex] ?? '',
        previousLineNumber: previousIndex + 1,
        currentLineNumber: currentIndex + 1,
      });
      previousIndex += 1;
      currentIndex += 1;
      continue;
    }

    if ((lcs[previousIndex + 1]?.[currentIndex] ?? 0) >= (lcs[previousIndex]?.[currentIndex + 1] ?? 0)) {
      result.push({
        type: 'removed',
        text: previousLines[previousIndex] ?? '',
        previousLineNumber: previousIndex + 1,
      });
      previousIndex += 1;
      continue;
    }

    result.push({
      type: 'added',
      text: currentLines[currentIndex] ?? '',
      currentLineNumber: currentIndex + 1,
    });
    currentIndex += 1;
  }

  while (previousIndex < previousLines.length) {
    result.push({
      type: 'removed',
      text: previousLines[previousIndex] ?? '',
      previousLineNumber: previousIndex + 1,
    });
    previousIndex += 1;
  }

  while (currentIndex < currentLines.length) {
    result.push({
      type: 'added',
      text: currentLines[currentIndex] ?? '',
      currentLineNumber: currentIndex + 1,
    });
    currentIndex += 1;
  }

  return result;
}

function splitPreviewContent(content: string): string[] {
  if (!content) {
    return [];
  }

  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  return lines.length > 1 && lines.at(-1) === '' ? lines.slice(0, -1) : lines;
}

function formatFileChangeType(changeType: RendererFileChange['changeType']): string {
  switch (changeType) {
    case 'created':
      return 'Created';
    case 'modified':
      return 'Modified';
    case 'deleted':
      return 'Deleted';
  }
}

function summarizeRendererMessageTrace(messageTrace: RendererMessageTraceStep[]): {
  readonly messageCount: number;
  readonly charCount: number;
  readonly toolCallCount: number;
} {
  let messageCount = 0;
  let charCount = 0;
  let toolCallCount = 0;

  for (const step of messageTrace) {
    messageCount += step.messageCount;
    charCount += step.charCount;

    for (const message of step.messages) {
      if (message.toolName || message.toolCallId) {
        toolCallCount += 1;
      }
    }
  }

  return {
    messageCount,
    charCount,
    toolCallCount,
  };
}

const MessageTraceMessageDetails = React.memo(function MessageTraceMessageDetails(args: {
  readonly message: RendererMessageTraceStep['messages'][number];
}) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <details className="message-item" open={isOpen}>
      <summary
        className="message-item-header message-item-summary"
        onClick={(event) => {
          event.preventDefault();
          setIsOpen((previous) => !previous);
        }}
      >
        <span className="message-item-role">{args.message.role}</span>
        <span className="message-item-meta">{args.message.charCount} chars</span>
        {args.message.toolName ? <span className="message-item-meta">tool={args.message.toolName}</span> : null}
        {args.message.toolCallId ? <span className="message-item-meta">call={args.message.toolCallId}</span> : null}
      </summary>
      {isOpen ? (
        <div className="message-item-details">
          <pre className="message-item-content">{args.message.content}</pre>
          {args.message.toolArgs !== undefined ? (
            <pre className="message-item-args">{JSON.stringify(args.message.toolArgs, null, 2)}</pre>
          ) : null}
        </div>
      ) : null}
    </details>
  );
});

const MessageTraceStepDetails = React.memo(function MessageTraceStepDetails(args: {
  readonly id: string;
  readonly step: RendererMessageTraceStep;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [visibleMessageCount, setVisibleMessageCount] = useState(() => Math.min(args.step.messages.length, MESSAGE_TRACE_INITIAL_MESSAGE_LIMIT));
  const visibleMessages = useMemo(
    () => args.step.messages.slice(0, visibleMessageCount),
    [args.step.messages, visibleMessageCount],
  );
  const hiddenMessageCount = Math.max(0, args.step.messages.length - visibleMessageCount);

  useEffect(() => {
    setVisibleMessageCount(Math.min(args.step.messages.length, MESSAGE_TRACE_INITIAL_MESSAGE_LIMIT));
  }, [args.step.messages.length]);

  return (
    <details className="message-step" open={isOpen}>
      <summary
        className="message-step-header message-step-summary"
        onClick={(event) => {
          event.preventDefault();
          setIsOpen((previous) => !previous);
        }}
      >
        <span className="message-step-title">Step {args.step.stepNumber}</span>
        <span className="message-step-meta">{args.step.messageCount} messages</span>
        <span className="message-step-meta">{args.step.charCount} chars</span>
      </summary>
      {isOpen ? (
        <div className="message-step-list">
          {visibleMessages.map((message, index) => (
            <MessageTraceMessageDetails
              key={`${args.id}-step-${args.step.stepNumber}-message-${index + 1}`}
              message={message}
            />
          ))}
          {hiddenMessageCount > 0 ? (
            <button
              type="button"
              className="provider-config-secondary message-trace-load-more"
              onClick={() => {
                setVisibleMessageCount((previous) => Math.min(args.step.messages.length, previous + MESSAGE_TRACE_MESSAGE_PAGE_SIZE));
              }}
            >
              Show next {Math.min(MESSAGE_TRACE_MESSAGE_PAGE_SIZE, hiddenMessageCount)} messages ({hiddenMessageCount} left)
            </button>
          ) : null}
        </div>
      ) : null}
    </details>
  );
});

const MessageTraceDetails = React.memo(function MessageTraceDetails(args: {
  readonly id: string;
  readonly messageTrace: RendererMessageTraceStep[];
  readonly scrollable: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [visibleStepCount, setVisibleStepCount] = useState(() => Math.min(args.messageTrace.length, MESSAGE_TRACE_INITIAL_STEP_LIMIT));
  const traceTotals = useMemo(() => summarizeRendererMessageTrace(args.messageTrace), [args.messageTrace]);
  const visibleSteps = useMemo(
    () => args.messageTrace.slice(0, visibleStepCount),
    [args.messageTrace, visibleStepCount],
  );
  const hiddenStepCount = Math.max(0, args.messageTrace.length - visibleStepCount);

  useEffect(() => {
    setVisibleStepCount(Math.min(args.messageTrace.length, MESSAGE_TRACE_INITIAL_STEP_LIMIT));
  }, [args.messageTrace.length]);

  return (
    <details key={args.id} className={`message-details ${args.scrollable ? 'message-details-scrollable' : ''}`} open={isOpen}>
      <summary
        className="message-details-summary"
        onClick={(event) => {
          event.preventDefault();
          setIsOpen((previous) => !previous);
        }}
      >
        <span className="message-details-title">Process Info</span>
        <span className="message-details-meta">{traceTotals.messageCount} messages</span>
        <span className="message-details-meta">{args.messageTrace.length} steps</span>
        {traceTotals.toolCallCount > 0 ? <span className="message-details-meta">{traceTotals.toolCallCount} tool calls</span> : null}
        <span className="message-details-meta">{traceTotals.charCount} chars</span>
      </summary>
      {isOpen ? (
        <div className="message-trace">
          {hiddenStepCount > 0 ? (
            <p className="message-trace-summary">
              Large process traces are rendered in batches to keep the desktop renderer stable.
            </p>
          ) : null}
          {visibleSteps.map((step) => (
            <MessageTraceStepDetails key={`${args.id}-step-${step.stepNumber}`} id={args.id} step={step} />
          ))}
          {hiddenStepCount > 0 ? (
            <button
              type="button"
              className="provider-config-secondary message-trace-load-more"
              onClick={() => {
                setVisibleStepCount((previous) => Math.min(args.messageTrace.length, previous + MESSAGE_TRACE_STEP_PAGE_SIZE));
              }}
            >
              Show next {Math.min(MESSAGE_TRACE_STEP_PAGE_SIZE, hiddenStepCount)} steps ({hiddenStepCount} left)
            </button>
          ) : null}
        </div>
      ) : null}
    </details>
  );
});

function renderMessageTrace(
  id: string,
  messageTrace: RendererMessageTraceStep[] | null | undefined,
  options: { scrollable: boolean },
) {
  if (!messageTrace || messageTrace.length === 0) {
    return null;
  }

  return <MessageTraceDetails id={id} messageTrace={messageTrace} scrollable={options.scrollable} />;
}
