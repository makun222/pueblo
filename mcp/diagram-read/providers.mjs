// ---------------------------------------------------------------------------
// Vision providers — OpenAI-compatible chat completions (Zhipu / DeepSeek)
// ---------------------------------------------------------------------------
// One request = one image. Never batches images. thinking is disabled by
// default; enabling it forces a large max_tokens so the visible answer is not
// swallowed by reasoning_content.

import { promises as fs } from 'fs';
import { extname } from 'path';
import { DiagramReadError } from './ir.mjs';
import { mimeForPath } from './imaging.mjs';

export const PROVIDER_CONFIG = {
  zhipu: {
    label: '智谱 GLM',
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    model: 'glm-4.6v',
    keyEnv: 'ZHIPU_API_KEY',
  },
  deepseek: {
    label: 'DeepSeek',
    url: 'https://api.deepseek.com/v1/chat/completions',
    model: 'deepseek-flash',
    keyEnv: 'DEEPSEEK_API_KEY',
  },
};

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_TOKENS_WITH_THINKING = 16_384;

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && part.type === 'text' && typeof part.text === 'string')
          return part.text;
        return '';
      })
      .join('\n')
      .trim();
  }
  return '';
}

function resolveConfig(provider, env) {
  const cfg = PROVIDER_CONFIG[provider];
  if (!cfg)
    throw new DiagramReadError('BAD_PROVIDER', `unknown provider: ${provider}`);
  const url =
    provider === 'zhipu'
      ? env.ZHIPU_VISION_BASE_URL || cfg.url
      : env.DEEPSEEK_VISION_BASE_URL || cfg.url;
  const model =
    provider === 'zhipu'
      ? env.ZHIPU_VISION_MODEL || cfg.model
      : env.DEEPSEEK_VISION_MODEL || cfg.model;
  return {
    url,
    model,
    key: env[cfg.keyEnv] ?? null,
    keyEnv: cfg.keyEnv,
    label: cfg.label,
  };
}

/** Pick the default provider from the configured keys. */
export function resolveProvider(requested, env = process.env) {
  if (requested === 'zhipu' || requested === 'deepseek') {
    const cfg = resolveConfig(requested, env);
    if (!cfg.key) {
      throw new DiagramReadError(
        'NO_API_KEY',
        `provider ${requested} requires ${cfg.keyEnv}; set it or choose another provider`,
      );
    }
    return requested;
  }
  if (env.ZHIPU_API_KEY) return 'zhipu';
  if (env.DEEPSEEK_API_KEY) return 'deepseek';
  throw new DiagramReadError(
    'NO_API_KEY',
    'no vision provider configured: set ZHIPU_API_KEY or DEEPSEEK_API_KEY',
  );
}

/**
 * @param {object} [options]
 * @param {Function} [options.fetchImpl]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.timeoutMs]
 */
export function createVisionClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function call({
    imagePath,
    prompt,
    provider = 'auto',
    maxTokens = DEFAULT_MAX_TOKENS,
    thinking = false,
  }) {
    const selected = resolveProvider(provider, env);
    const cfg = resolveConfig(selected, env);
    let dataUrl = null;
    if (imagePath) {
      const mime = mimeForPath(imagePath);
      if (!mime) {
        throw new DiagramReadError(
          'BAD_IMAGE_TYPE',
          `unsupported image extension for VLM: ${extname(imagePath) || '(none)'}`,
        );
      }
      let bytes;
      try {
        bytes = await fs.readFile(imagePath);
      } catch (err) {
        throw new DiagramReadError(
          'READ_FAILED',
          `cannot read image: ${errText(err)}`,
        );
      }
      dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    }
    const effectiveMaxTokens = thinking
      ? Math.max(maxTokens, MAX_TOKENS_WITH_THINKING)
      : maxTokens;

    const body = {
      model: cfg.model,
      temperature: 0.1,
      max_tokens: effectiveMaxTokens,
      thinking: { type: thinking ? 'enabled' : 'disabled' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...(dataUrl
              ? [{ type: 'image_url', image_url: { url: dataUrl } }]
              : []),
          ],
        },
      ],
    };
    if (thinking) body.reasoning_effort = 'high';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(cfg.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.key}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      throw new DiagramReadError(
        controller.signal.aborted ? 'VLM_TIMEOUT' : 'VLM_NETWORK',
        `vision request failed (${cfg.label}): ${errText(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const raw = await resp.text();
    if (!resp.ok) {
      throw new DiagramReadError(
        'VLM_HTTP',
        `vision HTTP ${resp.status} (${cfg.label}): ${raw.slice(0, 800)}`,
      );
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new DiagramReadError(
        'VLM_BAD_JSON',
        `vision response is not JSON: ${raw.slice(0, 400)}`,
      );
    }

    const choice = payload?.choices?.[0];
    const text = extractText(choice?.message?.content);
    const finishReason = choice?.finish_reason ?? 'unknown';
    const reasoning = choice?.message?.reasoning_content;

    if (text === '') {
      const details = [
        `finish_reason=${finishReason}`,
        `usage=${JSON.stringify(payload?.usage ?? {})}`,
      ];
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        details.push(`reasoning_content.length=${reasoning.length}`);
      }
      throw new DiagramReadError(
        finishReason === 'length' ? 'VLM_TRUNCATED' : 'VLM_EMPTY',
        `vision returned no visible text (${details.join(', ')})`,
      );
    }

    return {
      text,
      provider: selected,
      model: cfg.model,
      finishReason,
      usage: payload?.usage ?? null,
    };
  }

  return { call };
}
