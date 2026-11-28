import { describe, expect, it, vi } from 'vitest';
import { DeepSeekToolsApiError, DeepSeekToolsClient } from '../../src/providers/deepseek-tools-client';

function createClient(
  fetchImpl: typeof fetch,
  overrides: { apiKey?: string | null; baseUrl?: string } = {},
): DeepSeekToolsClient {
  return new DeepSeekToolsClient({
    getApiKey: () => (overrides.apiKey === undefined ? 'test-key' : overrides.apiKey),
    getBaseUrl: () => overrides.baseUrl ?? 'https://api.deepseek.com',
    fetchImpl,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('DeepSeekToolsClient', () => {
  it('posts search requests to /v1/tools/search with bearer auth and only provided fields', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [{ title: 'T', url: 'https://example.com' }] }));
    const client = createClient(fetchImpl as unknown as typeof fetch);

    const result = await client.search({ query: 'pueblo agent', count: 3, need_content: true });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl.mock.calls[0] ?? []) as unknown as [string, RequestInit];
    expect(url).toBe('https://api.deepseek.com/v1/tools/search');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer test-key');
    expect(JSON.parse(String(init.body))).toEqual({
      query: 'pueblo agent',
      count: 3,
      need_content: true,
    });
    expect(result.results[0]?.url).toBe('https://example.com');
  });

  // Regression: the live API serializes missing fields as null (observed on `date`),
  // which previously failed the whole response parse.
  it('normalizes null fields returned by the live search/fetch APIs', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/tools/fetch')) {
        return jsonResponse({ title: null, content: 'body' });
      }
      return jsonResponse({
        results: [
          {
            title: null,
            url: 'https://example.com/a',
            snippet: null,
            summary: null,
            content: null,
            site_name: null,
            site_icon: null,
            date: null,
            author: null,
            authority: null,
            rerank_score: null,
          },
        ],
      });
    });
    const client = createClient(fetchImpl as unknown as typeof fetch);

    const search = await client.search({ query: 'q' });
    expect(search.results[0]).toMatchObject({
      title: '',
      url: 'https://example.com/a',
      snippet: '',
      summary: '',
      content: '',
    });
    expect(search.results[0]?.date).toBeUndefined();
    expect(search.results[0]?.author).toBeUndefined();
    expect(search.results[0]?.authority).toBeUndefined();
    expect(search.results[0]?.rerank_score).toBeUndefined();

    const fetched = await client.fetch('https://example.com/a');
    expect(fetched).toEqual({ title: '', content: 'body' });
  });

  it('does not double the /v1 segment when the configured base url already ends with it', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ title: 'T', content: 'C' }));
    const client = createClient(fetchImpl as unknown as typeof fetch, { baseUrl: 'https://api.deepseek.com/v1/' });

    await client.fetch('https://example.com/page');

    const [url, init] = (fetchImpl.mock.calls[0] ?? []) as unknown as [string, RequestInit];
    expect(url).toBe('https://api.deepseek.com/v1/tools/fetch');
    expect(JSON.parse(String(init.body))).toEqual({ url: 'https://example.com/page' });
  });

  it('surfaces the API error message and status', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: 'invalid api key' } }, 401),
    );
    const client = createClient(fetchImpl as unknown as typeof fetch);

    await expect(client.search({ query: 'x' })).rejects.toMatchObject({
      name: 'DeepSeekToolsApiError',
      message: 'invalid api key',
      status: 401,
    });
    await expect(client.search({ query: 'x' })).rejects.toBeInstanceOf(DeepSeekToolsApiError);
  });

  it('rejects when no api key is configured', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ results: [] }));
    const client = createClient(fetchImpl as unknown as typeof fetch, { apiKey: null });

    expect(client.isConfigured()).toBe(false);
    await expect(client.search({ query: 'x' })).rejects.toBeInstanceOf(DeepSeekToolsApiError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects non-JSON success responses', async () => {
    const fetchImpl = vi.fn(async () => new Response('not json', { status: 200 }));
    const client = createClient(fetchImpl as unknown as typeof fetch);

    await expect(client.fetch('https://example.com')).rejects.toBeInstanceOf(DeepSeekToolsApiError);
  });
});
