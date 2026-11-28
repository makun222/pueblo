// ---------------------------------------------------------------------------
// MCP Types — Type definitions for Model Context Protocol integration
// ---------------------------------------------------------------------------

// ─── MCP Server Configuration ────────────────────────────────────────────

/** Describes a single MCP server entry (stored in mcp-servers.json) */
export interface McpServerConfig {
  /** Unique identifier for this server (e.g. "filesystem", "github") */
  id: string;
  /** Human-readable label shown in UI */
  name: string;
  /** Command to launch the server process (e.g. "npx", "node", "uvx") */
  command: string;
  /** Arguments passed to the command */
  args: string[];
  /** Environment variables injected into the child process */
  env?: Record<string, string>;
  /** Whether this server is enabled */
  enabled: boolean;
  /** Optional API key name used for credential lookup */
  apiKeyName?: string;
  /** Optional discovery source tag for UI grouping */
  source?: 'manual' | 'builtin' | 'local-scan';
  /**
   * Per-server `tools/call` timeout in ms (default 30000).
   *
   * Some tools legitimately take tens of seconds (e.g. a vision model reading a
   * 3 MP photo ~= 53 s on diagram-read). Keeping the timeout on the server entry
   * means the wall lives next to the tool that needs it, instead of every slow
   * call having to become an async job.
   */
  requestTimeoutMs?: number;
}

/** Full persisted configuration shape */
export interface McpServersConfig {
  servers: McpServerConfig[];
}

// ─── Connection & Protocol Types ─────────────────────────────────────────

/** Runtime state of a single MCP server connection */
export interface McpConnectionState {
  serverId: string;
  config: McpServerConfig;
  /** Child process handle */
  process: import('child_process').ChildProcess | null;
  /** JSON-RPC transport session reference */
  session: unknown | null;
  /** Cached tool definitions discovered from this server */
  tools: McpToolDefinition[];
  /** Connection status */
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  /** Last error message */
  lastError: string | null;
  /** Timestamp of last successful tool discovery */
  lastDiscoveredAt: number | null;
}

/**
 * IPC-safe projection of a connection. `McpConnectionState` holds a
 * ChildProcess handle and cannot cross the IPC boundary, so the renderer
 * only ever receives this summary.
 */
export interface McpConnectionSummary {
  serverId: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  toolCount: number;
  lastError: string | null;
}

/**
 * Outcome of writing/deleting an MCP credential.
 *
 * The credential store is write-only from the renderer's point of view: this
 * result reports *effects* (did the process pick the key up?) and never the
 * secret itself.
 */
export interface McpCredentialSaveResult {
  /** Server id the credential was stored under (== McpServerConfig.id). */
  serverId: string;
  /** True when an existing connection was torn down and re-established. */
  reconnected: boolean;
  /** True when the freshly spawned child process received the key in its env. */
  apiKeyInjected: boolean;
  /** Env var name declared by the server config, if any. */
  apiKeyName: string | null;
  /**
   * Effect on the server:
   * - `connected`       — reconnected and tools discovered
   * - `error`           — reconnected but the handshake failed
   * - `disabled`        — config has enabled:false, nothing was spawned
   * - `no-api-key-name` — server declares no apiKeyName, so a key cannot be injected
   * - `not-found`       — no server config with this id
   */
  status: 'connected' | 'error' | 'disabled' | 'no-api-key-name' | 'not-found';
  toolCount: number;
  error?: string;
}

/** Tool definition as returned by a MCP server's listTools */
export interface McpToolDefinition {
  /** Tool name as reported by the server */
  name: string;
  /** Human-readable description */
  description: string;
  /** JSON Schema for tool arguments */
  inputSchema: Record<string, unknown>;
}

/** Arguments passed to a MCP tool call */
export interface McpToolArgs {
  /** Tool name (within the server namespace) */
  toolName: string;
  /** Server identifier */
  serverId: string;
  /** Arguments for the tool */
  arguments: Record<string, unknown>;
}

/** Result from a tool execution */
export interface McpToolResult {
  content: McpToolContent[];
  isError?: boolean;
}

/** Content item within a tool result */
export interface McpToolContent {
  type: 'text' | 'image' | 'resource';
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  resource?: unknown;
}

// ─── IPC Types ───────────────────────────────────────────────────────────

/** IPC: List server configurations */
export interface McpIpcListServersRequest {
  type: 'list-servers';
}
export interface McpIpcListServersResponse {
  servers: McpConnectionState[];
}

/** IPC: Add or update a server configuration */
export interface McpIpcSaveServerRequest {
  type: 'save-server';
  config: McpServerConfig;
}
export interface McpIpcSaveServerResponse {
  success: boolean;
  error?: string;
}

/** IPC: Delete a server configuration */
export interface McpIpcDeleteServerRequest {
  type: 'delete-server';
  serverId: string;
}
export interface McpIpcDeleteServerResponse {
  success: boolean;
  error?: string;
}

/** IPC: Test a server connection */
export interface McpIpcTestConnectionRequest {
  type: 'test-connection';
  config: McpServerConfig;
}
export interface McpIpcTestConnectionResponse {
  connected: boolean;
  toolsFound: number;
  error?: string;
}

/** IPC: Set API key for a server */
export interface McpIpcSetApiKeyRequest {
  type: 'set-api-key';
  serverId: string;
  apiKey: string;
}
export interface McpIpcSetApiKeyResponse {
  success: boolean;
  error?: string;
}

/** IPC: Discover available servers */
export interface McpIpcDiscoverServersRequest {
  type: 'discover-servers';
}
export interface McpIpcDiscoverServersResponse {
  discovered: McpServerConfig[];
}

/** Union of all MCP IPC requests */
export type McpIpcRequest =
  | McpIpcListServersRequest
  | McpIpcSaveServerRequest
  | McpIpcDeleteServerRequest
  | McpIpcTestConnectionRequest
  | McpIpcSetApiKeyRequest
  | McpIpcDiscoverServersRequest;

/** Union of all MCP IPC responses */
export type McpIpcResponse =
  | McpIpcListServersResponse
  | McpIpcSaveServerResponse
  | McpIpcDeleteServerResponse
  | McpIpcTestConnectionResponse
  | McpIpcSetApiKeyResponse
  | McpIpcDiscoverServersResponse;

// ─── Provider Adapter Integration Types ──────────────────────────────────

/** A Pueblo-internal tool definition wrapping a MCP tool */
export interface McpProviderToolMeta {
  /** Server that owns this tool */
  serverId: string;
  /** Original tool name within MCP namespace */
  mcpToolName: string;
}

/** Mapping from qualified tool name → server tool metadata */
export interface McpToolRegistry {
  /** qualified name → server tool */
  [qualifiedName: string]: {
    serverId: string;
    definition: McpToolDefinition;
  };
}
