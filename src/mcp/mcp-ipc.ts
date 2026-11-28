import { ipcMain, type BrowserWindow } from 'electron';
import type { McpClientManager } from './mcp-client';
import type { McpCredentialSaveResult, McpServerConfig } from './mcp-types';
import { listApiKeyServers, setApiKey, deleteApiKey } from './mcp-credentials';

/**
 * Registers all MCP-related IPC handlers on the main process.
 *
 * ## Interface contract with `setServers`
 *
 * `setServers` is the **single owner of config reconciliation**: it persists the
 * server list and brings runtime connections in line with it. Handlers must
 * therefore never *also* call `client.addServer` / `client.removeServer` after
 * `setServers` — doing so spawned a second process for the same server.
 *
 * ## Identity
 *
 * Servers are identified by `McpServerConfig.id` everywhere (connection table,
 * credential store, UI rows). Display `name` is mutable and MUST NOT be used for
 * lookup; otherwise renaming a server orphans both its connection and its
 * credential.
 *
 * Broadcasts `mcp:server-list-changed` to all known windows after any
 * server state mutation so renderer UIs stay in sync.
 */

/**
 * Where to find the MCP Manager window when broadcasting.
 *
 * Accepts a resolver because of a lifetime mismatch: handlers are registered
 * during startup, while the manager window is created on user demand. A value
 * captured at registration time is therefore always `null` — callers that
 * cannot guarantee ordering MUST pass `() => mcpManagerWindow`.
 */
export type McpManagerWindowSource = BrowserWindow | null | (() => BrowserWindow | null);

export function registerMcpIpcHandlers(
  win: BrowserWindow,
  client: McpClientManager,
  getServers: () => McpServerConfig[],
  setServers: (servers: McpServerConfig[]) => Promise<void> | void,
  mcpManagerWindowSource: McpManagerWindowSource = null,
): void {
  /**
   * Resolves the manager window on demand and drops it once it is destroyed.
   * Kept separate so the "which windows exist" question has exactly one owner.
   */
  function resolveManagerWindow(): BrowserWindow | null {
    const source = mcpManagerWindowSource;
    const managerWindow = typeof source === 'function' ? source() : source;
    return managerWindow && !managerWindow.isDestroyed() ? managerWindow : null;
  }

  /**
   * Sends the current server list to every window that renders MCP state.
   *
   * Targets are resolved *at send time* (never captured at registration time):
   * the MCP Manager window is created on user demand, long after handlers are
   * registered, so a captured value would always be `null`. Destroyed windows
   * are skipped and de-duplicated, so the main window never receives the same
   * event twice when it happens to be the manager window too (as in tests).
   */
  function broadcastServers(): void {
    const list = getServers();
    const targets = new Set<BrowserWindow>();
    if (!win.isDestroyed()) targets.add(win);
    const managerWindow = resolveManagerWindow();
    if (managerWindow) targets.add(managerWindow);
    for (const target of targets) {
      if (!target.isDestroyed()) target.webContents.send('mcp:server-list-changed', list);
    }
  }

  ipcMain.handle('mcp:list-servers', async () => {
    return getServers();
  });

  ipcMain.handle('mcp:add-server', async (_event: any, server: McpServerConfig) => {
    const servers = [...getServers(), server];
    // `setServers` is the single owner of config reconciliation: it persists
    // the list AND spawns/tears down connections. Calling client.addServer
    // here as well would spawn a duplicate child process.
    await setServers(servers);
    broadcastServers();
    return server;
  });

  ipcMain.handle('mcp:remove-server', async (_event: any, serverId: string) => {
    const servers = getServers().filter((s) => s.id !== serverId);
    await setServers(servers);
    // Credentials are keyed by server id; purge them with the server so the
    // encrypted store cannot accumulate orphans for servers that no longer exist.
    await deleteApiKey(serverId);
    broadcastServers();
  });

  ipcMain.handle('mcp:update-server', async (_event: any, server: McpServerConfig) => {
    // Match by id, never by display name: name is mutable, and connections and
    // credentials are both keyed by id.
    const servers = getServers().map((s) => (s.id === server.id ? server : s));
    await setServers(servers);
    broadcastServers();
    return server;
  });

  ipcMain.handle('mcp:restart-server', async (_event: any, serverId: string) => {
    const server = getServers().find((s) => s.id === serverId);
    if (!server) throw new Error(`Server "${serverId}" not found`);
    // Reconnect from the persisted config: one owner for the
    // "credential -> env -> process" cycle (see mcp-client.reconnectServer).
    await client.reconnectServer(serverId);
    broadcastServers();
  });

  ipcMain.handle('mcp:test-connection', async (_event: any, server: McpServerConfig) => {
    try {
      const result = await client.testConnection(server);
      return { success: result.connected, toolCount: result.toolsFound ?? 0 };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  });

  /**
   * IPC-safe snapshot of live connections. Lets the renderer read status with
   * one cheap call instead of probing every server (each probe spawns a child
   * process and retries up to 3 times).
   */
  ipcMain.handle('mcp:get-connection-states', async () => {
    return client.getConnectionSummaries();
  });

  ipcMain.handle('mcp:list-credentials', async () => {
    return listApiKeyServers();
  });

  /**
   * Store a credential and make it take effect.
   *
   * `apiKeyName` is only read from the encrypted store while a child process is
   * being spawned, so writing the store alone would leave an already-running
   * process without the key. Reconnecting here is what turns "saved" into
   * "injected"; the result reports that effect and never the secret itself.
   */
  ipcMain.handle(
    'mcp:save-credential',
    async (_event: any, serverId: string, value: string): Promise<McpCredentialSaveResult> => {
      await setApiKey(serverId, value);
      const result = await client.reconnectServer(serverId);
      broadcastServers();
      return result;
    },
  );

  ipcMain.handle(
    'mcp:delete-credential',
    async (_event: any, serverId: string): Promise<McpCredentialSaveResult> => {
      await deleteApiKey(serverId);
      // Reconnect so the process respawns without the now-removed key.
      const result = await client.reconnectServer(serverId);
      broadcastServers();
      return result;
    },
  );
}
