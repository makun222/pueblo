import { describe, expect, it } from 'vitest';
import { parseProviderToolArgs } from '../../src/providers/provider-adapter';
import { DeepSeekToolsClient } from '../../src/providers/deepseek-tools-client';
import { runDeepSeekFetch, runDeepSeekSearch } from '../../src/tools/deepseek-web-tools';
import { ToolService } from '../../src/tools/tool-service';
import type { ToolInvocationRepository } from '../../src/tools/tool-invocation-repository';

function createClient(fetchImpl: typeof fetch): DeepSeekToolsClient {
  return new DeepSeekToolsClient({
    getApiKey: () => 'test-key',
    getBaseUrl: () => 'https://api.deepseek.com',
    fetchImpl,
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createToolService(deepSeekToolsClient?: DeepSeekToolsClient): ToolService {
  const repository = {
    create: () => ({ id: 'invocation-1' }),
    listByTask: () => [],
  } as unknown as ToolInvocationRepository;

  return new ToolService({
    repository,
    cwd: () => process.cwd(),
    deepSeekToolsClient,
  });
}

describe('deepseek web tools', () => {
  it('formats search results into a numbered, url-bearing block', async () => {
    const client = createClient(
      (async () =>
        jsonResponse({
          results: [
            { title: 'First', url: 'https://a.example', summary: 'S1', site_name: 'A' },
            { title: 'Second', url: 'https://b.example', snippet: 'S2', content: 'BODY' },
          ],
        })) as unknown as typeof fetch,
    );

    const result = await runDeepSeekSearch(client, { query: 'pueblo' });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('2 result(s)');
    expect(result.output[0]).toContain('[1] First');
    expect(result.output[0]).toContain('URL: https://a.example');
    expect(result.output[0]).toContain('Site: A');
    expect(result.output[0]).toContain('Content:\nBODY');
  });

  it('reports empty search results without failing', async () => {
    const client = createClient((async () => jsonResponse({ results: [] })) as unknown as typeof fetch);

    const result = await runDeepSeekSearch(client, { query: 'nothing' });

    expect(result.status).toBe('succeeded');
    expect(result.output[0]).toContain('No web results found for: nothing');
  });

  it('formats fetched page content with title and url', async () => {
    const client = createClient(
      (async () => jsonResponse({ title: 'Page', content: 'Hello' })) as unknown as typeof fetch,
    );

    const result = await runDeepSeekFetch(client, { url: 'https://example.com' });

    expect(result.status).toBe('succeeded');
    expect(result.output[0]).toContain('Title: Page');
    expect(result.output[0]).toContain('URL: https://example.com');
    expect(result.output[0]).toContain('Hello');
  });

  it('advertises search/fetch only when a configured client is injected', () => {
    const withoutClient = createToolService().describeTools().map((tool) => tool.name);
    expect(withoutClient).not.toContain('search');
    expect(withoutClient).not.toContain('fetch');

    const client = createClient((async () => jsonResponse({ results: [] })) as unknown as typeof fetch);
    const tools = createToolService(client).describeTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('search');
    expect(names).toContain('fetch');
    expect(tools.find((tool) => tool.name === 'search')?.executionPolicy).toBe('free');
    expect(tools.find((tool) => tool.name === 'fetch')?.executionPolicy).toBe('free');
  });

  it('parses search/fetch args through the provider adapter schemas', () => {
    expect(parseProviderToolArgs('search', { query: 'q', count: 2 })).toMatchObject({ query: 'q', count: 2 });
    expect(parseProviderToolArgs('fetch', { url: 'https://example.com' })).toEqual({ url: 'https://example.com' });
    expect(() => parseProviderToolArgs('fetch', { url: '' })).toThrow();
  });
});
