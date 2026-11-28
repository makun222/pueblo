import { z } from 'zod';

export interface DeepSeekSearchRequest {
  readonly query: string;
  readonly count?: number;
  /** 触发搜索的用户原始问题，帮助模型理解搜索意图。 */
  readonly ori_question?: string;
  /** 用于本地化搜索结果排序的 IP 地址（可选项）。 */
  readonly localization?: string;
  /** 是否在结果中返回网页正文，默认 false。 */
  readonly need_content?: boolean;
}

export interface DeepSeekSearchResult {
  readonly rerankScore?: number;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary: string;
  readonly content: string;
  readonly siteName?: string;
  readonly siteIcon?: string;
  readonly date?: string;
  readonly author?: string;
  /** 网页权威性，-1 表示未知，0～4 有效。 */
  readonly authority?: number;
}

export interface DeepSeekFetchResult {
  readonly title: string;
  readonly content: string;
}

type FetchImpl = typeof fetch;

export interface DeepSeekToolsClientOptions {
  /** 每次请求时解析，便于配置热更新。 */
  readonly getApiKey: () => string | null | undefined;
  /** 每次请求时解析，便于配置热更新。 */
  readonly getBaseUrl: () => string;
  readonly fetchImpl?: FetchImpl;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The live API serializes missing fields as `null` rather than omitting them,
 * so optional fields must accept `null` and normalize it to `undefined`.
 * Required-ish text fields fall back to an empty string.
 */
const nullishText = z.string().nullish().transform((value) => value ?? '');
const optionalText = z.string().nullish().transform((value) => value ?? undefined);
const optionalNumber = z.number().nullish().transform((value) => value ?? undefined);

const searchResultSchema = z.object({
  rerank_score: optionalNumber,
  title: nullishText,
  url: nullishText,
  snippet: nullishText,
  summary: nullishText,
  content: nullishText,
  site_name: optionalText,
  site_icon: optionalText,
  date: optionalText,
  author: optionalText,
  authority: optionalNumber,
});

const searchResponseSchema = z.object({
  results: z.array(searchResultSchema).default([]),
});

const fetchResponseSchema = z.object({
  title: nullishText,
  content: nullishText,
});

const apiErrorSchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      type: z.string().optional(),
      code: z.union([z.string(), z.number()]).optional(),
    })
    .optional(),
  message: z.string().optional(),
});

export class DeepSeekToolsApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'DeepSeekToolsApiError';
  }
}

export class DeepSeekToolsClient {
  private readonly fetchImpl: FetchImpl;
  private readonly timeoutMs: number;

  constructor(private readonly options: DeepSeekToolsClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  isConfigured(): boolean {
    return Boolean(this.options.getApiKey()?.trim());
  }

  async search(
    request: DeepSeekSearchRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly results: DeepSeekSearchResult[] }> {
    const payload = {
      query: request.query,
      ...(request.count === undefined ? {} : { count: request.count }),
      ...(request.ori_question === undefined ? {} : { ori_question: request.ori_question }),
      ...(request.localization === undefined ? {} : { localization: request.localization }),
      ...(request.need_content === undefined ? {} : { need_content: request.need_content }),
    };
    const data = await this.post('search', payload, signal);
    const parsed = searchResponseSchema.parse(data);
    return {
      results: parsed.results.map((result) => ({
        rerankScore: result.rerank_score,
        title: result.title,
        url: result.url,
        snippet: result.snippet,
        summary: result.summary,
        content: result.content,
        siteName: result.site_name,
        siteIcon: result.site_icon,
        date: result.date,
        author: result.author,
        authority: result.authority,
      })),
    };
  }

  async fetch(url: string, signal?: AbortSignal): Promise<DeepSeekFetchResult> {
    const data = await this.post('fetch', { url }, signal);
    return fetchResponseSchema.parse(data);
  }

  private endpoint(operation: 'search' | 'fetch'): string {
    const baseUrl = this.options.getBaseUrl().trim().replace(/\/+$/, '') || 'https://api.deepseek.com';
    const root = baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`;
    return `${root}/tools/${operation}`;
  }

  private async post(
    operation: 'search' | 'fetch',
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const apiKey = this.options.getApiKey()?.trim();
    if (!apiKey) {
      throw new DeepSeekToolsApiError(
        'DeepSeek API key is not configured. Run `deepseek auth` / configure a DeepSeek API key to use search and fetch.',
      );
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint(operation), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: requestSignal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new DeepSeekToolsApiError(
          `DeepSeek ${operation} request timed out after ${this.timeoutMs}ms.`,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new DeepSeekToolsApiError(`DeepSeek ${operation} request failed: ${message}`);
    }

    const rawBody = await response.text();
    let body: unknown = undefined;
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = undefined;
      }
    }

    if (!response.ok) {
      const parsedError = apiErrorSchema.safeParse(body);
      const apiMessage = parsedError.success
        ? parsedError.data.error?.message ?? parsedError.data.message
        : undefined;
      throw new DeepSeekToolsApiError(
        apiMessage ?? `DeepSeek ${operation} request failed with HTTP ${response.status}.`,
        response.status,
      );
    }

    if (body === undefined) {
      throw new DeepSeekToolsApiError(`DeepSeek ${operation} returned a non-JSON response.`);
    }

    return body;
  }
}
