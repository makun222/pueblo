import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: any[]) => any>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  },
}));

vi.mock('../../src/mcp/mcp-credentials', () => ({
  listApiKeyServers: vi.fn(async () => []),
  setApiKey: vi.fn(async () => undefined),
  deleteApiKey: vi.fn(async () => undefined),
}));

const { registerMcpIpcHandlers } = await import('../../src/mcp/mcp-ipc');
const credentials = await import('../../src/mcp/mcp-credentials');

interface FakeWindow {
  isDestroyed: () => boolean;
  webContents: { send: ReturnType<typeof vi.fn> };
}

function createFakeWindow(destroyed = false): FakeWindow {
  return {
    isDestroyed: () => destroyed,
    webContents: { send: vi.fn() },
  };
}

function makeServer(id: string, overrides: Record<string, unknown> = {}) {
  return { id, name: id, command: 'node', args: [], enabled: true, ...overrides } as any;
}

describe('registerMcpIpcHandlers', () => {
  let mainWindow: FakeWindow;
  let servers: any[];
  let setServers: ReturnType<typeof vi.fn>;
  let client: { reconnectServer: ReturnType<typeof vi.fn>; testConnection: ReturnType<typeof vi.fn>; getConnectionSummaries: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    handlers.clear();
    vi.mocked(credentials.deleteApiKey).mockClear();
    vi.mocked(credentials.setApiKey).mockClear();
    mainWindow = createFakeWindow();
    servers = [makeServer('alpha')];
    setServers = vi.fn(async (next: any[]) => {
      servers = next;
    });
    client = {
      reconnectServer: vi.fn(async () => ({ status: 'connected', connected: true, toolCount: 1 })),
      testConnection: vi.fn(),
      getConnectionSummaries: vi.fn(() => []),
    };
  });

  function register(managerSource: any) {
    registerMcpIpcHandlers(
      mainWindow as never,
      client as never,
      () => servers,
      setServers as never,
      managerSource,
    );
  }

  it('broadcasts the persisted list to the main window after a mutation', async () => {
    register(null);

    await handlers.get('mcp:add-server')!({}, makeServer('beta'));

    expect(mainWindow.webContents.send).toHaveBeenCalledWith(
      'mcp:server-list-changed',
      expect.arrayContaining([expect.objectContaining({ id: 'alpha' }), expect.objectContaining({ id: 'beta' })]),
    );
  });

  it('resolves the manager window lazily so a window created after registration is notified', async () => {
    // Mirrors the real ordering: handlers are registered at startup while the
    // MCP Manager window only exists after the user opens it.
    let managerWindow: FakeWindow | null = null;
    register(() => managerWindow as never);

    managerWindow = createFakeWindow();
    await handlers.get('mcp:add-server')!({}, makeServer('beta'));

    expect(managerWindow.webContents.send).toHaveBeenCalledWith(
      'mcp:server-list-changed',
      expect.any(Array),
    );
  });

  it('skips a destroyed manager window instead of throwing', async () => {
    const destroyed = createFakeWindow(true);
    register(() => destroyed as never);

    await expect(handlers.get('mcp:add-server')!({}, makeServer('beta'))).resolves.toBeDefined();
    expect(destroyed.webContents.send).not.toHaveBeenCalled();
  });

  it('matches update/remove by id, not by mutable display name', async () => {
    register(null);

    await handlers.get('mcp:update-server')!({}, makeServer('alpha', { name: 'renamed' }));
    expect(setServers).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'alpha', name: 'renamed' })]);

    await handlers.get('mcp:remove-server')!({}, 'alpha');
    expect(setServers).toHaveBeenLastCalledWith([]);
    expect(credentials.deleteApiKey).toHaveBeenCalledWith('alpha');
  });

  it('reconnects and broadcasts after a credential is saved', async () => {
    register(null);

    const result = await handlers.get('mcp:save-credential')!({}, 'alpha', 'secret-value');

    expect(credentials.setApiKey).toHaveBeenCalledWith('alpha', 'secret-value');
    expect(client.reconnectServer).toHaveBeenCalledWith('alpha');
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('mcp:server-list-changed', expect.any(Array));
    // The secret must never travel back to the renderer.
    expect(JSON.stringify(result)).not.toContain('secret-value');
  });
});
