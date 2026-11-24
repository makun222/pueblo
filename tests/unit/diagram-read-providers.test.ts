// ---------------------------------------------------------------------------
// Vision providers — request contract and failure diagnostics (mock fetch)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// @ts-expect-error — standalone .mjs module has no declaration file
import {
  createVisionClient,
  resolveProvider,
} from '../../mcp/diagram-read/providers.mjs';

let dir: string;
let imagePath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'diagram-vlm-'));
  imagePath = join(dir, 'crop.png');
  writeFileSync(imagePath, Buffer.from('fake-png-bytes'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function okResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(body),
  };
}

function errorResponse(status: number, text: string) {
  return { ok: false, status, statusText: 'Error', text: async () => text };
}

function bodyOf(fetchMock: any) {
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

describe('resolveProvider', () => {
  it('prefers zhipu when both keys exist', () => {
    expect(
      resolveProvider('auto', { ZHIPU_API_KEY: 'z', DEEPSEEK_API_KEY: 'd' }),
    ).toBe('zhipu');
  });

  it('falls back to deepseek when only that key exists', () => {
    expect(resolveProvider('auto', { DEEPSEEK_API_KEY: 'd' })).toBe('deepseek');
  });

  it('throws when no key exists', () => {
    expect(() => resolveProvider('auto', {})).toThrowError(/ZHIPU_API_KEY/);
  });

  it('throws when an explicitly requested provider has no key', () => {
    expect(() =>
      resolveProvider('deepseek', { ZHIPU_API_KEY: 'z' }),
    ).toThrowError(/DEEPSEEK_API_KEY/);
  });
});

describe('createVisionClient', () => {
  it('sends one image, disables thinking by default, and returns the text', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [
          { message: { content: '{"ok":true}' }, finish_reason: 'stop' },
        ],
      }),
    );
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { ZHIPU_API_KEY: 'z-key' },
    });

    const answer = await client.call({ imagePath, prompt: 'read this' });
    expect(answer).toMatchObject({
      text: '{"ok":true}',
      provider: 'zhipu',
      model: 'glm-4.6v',
    });

    const url = fetchMock.mock.calls[0][0];
    const init = fetchMock.mock.calls[0][1];
    expect(url).toContain('bigmodel.cn');
    expect(init.headers.authorization).toBe('Bearer z-key');
    const body = bodyOf(fetchMock);
    expect(body.model).toBe('glm-4.6v');
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.max_tokens).toBe(4096);
    expect(body.messages[0].content).toHaveLength(2);
    expect(body.messages[0].content[1].image_url.url).toMatch(
      /^data:image\/png;base64,/,
    );
  });

  it('supports a text-only repair request without an image', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: '{"fixed":true}' } }] }),
      );
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { ZHIPU_API_KEY: 'z' },
    });
    await client.call({ prompt: 'fix JSON', provider: 'zhipu' });
    expect(bodyOf(fetchMock).messages[0].content).toHaveLength(1);
  });

  it('enables thinking with a large max_tokens budget', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'ok' } }] }),
      );
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { ZHIPU_API_KEY: 'z' },
    });
    await client.call({
      imagePath,
      prompt: 'think',
      maxTokens: 1000,
      thinking: true,
    });
    const body = bodyOf(fetchMock);
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe('high');
    expect(body.max_tokens).toBeGreaterThanOrEqual(16384);
  });

  it('joins array-shaped content parts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: 'part A' },
                { type: 'text', text: 'part B' },
              ],
            },
          },
        ],
      }),
    );
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { ZHIPU_API_KEY: 'z' },
    });
    const answer = await client.call({ imagePath, prompt: 'x' });
    expect(answer.text).toBe('part A\npart B');
  });

  it('surfaces HTTP errors with status and a bounded body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(errorResponse(429, 'rate limited'));
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { ZHIPU_API_KEY: 'z' },
    });
    await expect(client.call({ imagePath, prompt: 'x' })).rejects.toThrowError(
      /HTTP 429.*rate limited/,
    );
  });

  it('diagnoses an empty visible answer instead of returning reasoning', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [
          {
            message: {
              content: '',
              reasoning_content: 'long chain of thought',
            },
            finish_reason: 'length',
          },
        ],
        usage: { completion_tokens: 100 },
      }),
    );
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { ZHIPU_API_KEY: 'z' },
    });
    await expect(client.call({ imagePath, prompt: 'x' })).rejects.toThrowError(
      /no visible text.*finish_reason=length/,
    );
  });

  it('uses the DeepSeek endpoint when explicitly selected', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'ok' } }] }),
      );
    const client = createVisionClient({
      fetchImpl: fetchMock,
      env: { DEEPSEEK_API_KEY: 'd' },
    });
    await client.call({ imagePath, prompt: 'x', provider: 'deepseek' });
    expect(fetchMock.mock.calls[0][0]).toContain('api.deepseek.com');
    expect(bodyOf(fetchMock).model).toBe('deepseek-flash');
  });
});
