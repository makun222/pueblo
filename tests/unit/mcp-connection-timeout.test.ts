// ---------------------------------------------------------------------------
// MCP connection — per-server request timeout resolution & tool-call wiring
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import {
  McpConnection,
  resolveRequestTimeoutMs,
  MAX_REQUEST_TIMEOUT_MS,
} from '../../src/mcp/mcp-connection';

describe('resolveRequestTimeoutMs', () => {
  it('keeps a valid configured timeout', () => {
    expect(resolveRequestTimeoutMs(120_000)).toBe(120_000);
  });

  it('clamps oversized values to MAX_REQUEST_TIMEOUT_MS', () => {
    expect(resolveRequestTimeoutMs(MAX_REQUEST_TIMEOUT_MS + 1)).toBe(
      MAX_REQUEST_TIMEOUT_MS,
    );
    expect(resolveRequestTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(
      MAX_REQUEST_TIMEOUT_MS,
    );
  });

  it('falls back to the 30s default for missing or invalid values', () => {
    for (const bad of [
      undefined,
      null,
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '5000',
    ]) {
      expect(resolveRequestTimeoutMs(bad)).toBe(30_000);
    }
  });
});

describe('McpConnection.callTool timeout wiring', () => {
  it('forwards the configured request timeout to sendRequest', async () => {
    const connection = new McpConnection();
    const internals = connection as unknown as {
      serverId: string;
      processExited: boolean;
      requestTimeoutMs: number;
      sendRequest: (
        method: string,
        params: unknown,
        timeout?: number,
      ) => Promise<unknown>;
    };
    internals.serverId = 'test-server';
    internals.processExited = false;
    internals.requestTimeoutMs = resolveRequestTimeoutMs(120_000);
    internals.sendRequest = vi.fn().mockResolvedValue({ result: { ok: true } });

    const result = await connection.callTool('read_diagram', {
      filePath: 'x.png',
      kind: 'circuit',
    });

    expect(result).toEqual({ ok: true });
    expect(internals.sendRequest).toHaveBeenCalledWith(
      'tools/call',
      {
        name: 'read_diagram',
        arguments: { filePath: 'x.png', kind: 'circuit' },
      },
      120_000,
    );
  });
});
