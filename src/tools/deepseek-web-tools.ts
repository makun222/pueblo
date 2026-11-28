import type { ProviderSearchToolArgs, ProviderFetchToolArgs } from '../providers/provider-adapter';
import type { DeepSeekToolsClient } from '../providers/deepseek-tools-client';

const MAX_SEARCH_OUTPUT_CHARS = 60_000;
const MAX_FETCH_OUTPUT_CHARS = 60_000;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n\n[... output truncated: ${text.length - maxChars} more characters ...]`;
}

export interface DeepSeekWebToolResult {
  readonly status: 'succeeded' | 'failed';
  readonly output: string[];
  readonly summary: string;
}

export async function runDeepSeekSearch(
  client: DeepSeekToolsClient,
  args: ProviderSearchToolArgs,
  signal?: AbortSignal,
): Promise<DeepSeekWebToolResult> {
  const { results } = await client.search(
    {
      query: args.query,
      count: args.count,
      ori_question: args.ori_question,
      localization: args.localization,
      need_content: args.need_content,
    },
    signal,
  );

  if (results.length === 0) {
    return {
      status: 'succeeded',
      output: [`No web results found for: ${args.query}`],
      summary: `Web search returned no results: ${args.query}`,
    };
  }

  const blocks = results.map((result, index) => {
    const metadata = [
      result.siteName ? `Site: ${result.siteName}` : undefined,
      result.date ? `Date: ${result.date}` : undefined,
      result.author ? `Author: ${result.author}` : undefined,
      result.authority !== undefined ? `Authority: ${result.authority}` : undefined,
    ].filter((value): value is string => Boolean(value));

    const lines = [
      `[${index + 1}] ${result.title || '(untitled)'}`,
      `URL: ${result.url}`,
      ...(metadata.length > 0 ? [metadata.join(' | ')] : []),
      result.summary ? `Summary: ${result.summary}` : result.snippet ? `Snippet: ${result.snippet}` : undefined,
      result.content ? `Content:\n${result.content}` : undefined,
    ].filter((value): value is string => Boolean(value));

    return lines.join('\n');
  });

  return {
    status: 'succeeded',
    output: [truncate(blocks.join('\n\n---\n\n'), MAX_SEARCH_OUTPUT_CHARS)],
    summary: `Web search completed: ${results.length} result(s) for "${args.query}"`,
  };
}

export async function runDeepSeekFetch(
  client: DeepSeekToolsClient,
  args: ProviderFetchToolArgs,
  signal?: AbortSignal,
): Promise<DeepSeekWebToolResult> {
  const result = await client.fetch(args.url, signal);
  const title = result.title || args.url;
  const content = result.content || '(empty page content)';

  return {
    status: 'succeeded',
    output: [truncate(`Title: ${title}\nURL: ${args.url}\n\n${content}`, MAX_FETCH_OUTPUT_CHARS)],
    summary: `Fetched web page: ${title}`,
  };
}
