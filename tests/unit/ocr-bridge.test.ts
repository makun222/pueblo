// ---------------------------------------------------------------------------
// Contract tests: DeepSeek OCR MCP Bridge (design docs/designs/deepseek-ocr-mcp-design.md)
// ---------------------------------------------------------------------------
// Exercises the bridge through line-based JSON-RPC messages and asserts every
// answer round-trips through the real client parsers in src/mcp/mcp-protocol.ts
// (parseResponse / parseListToolsResult / parseCallToolResult).
//
// No network: fetchImpl is injected. Filesystem is real (tmpdir) so the
// document.md / pages.json / meta.json spill is actually verified.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'fs/promises';

// @ts-expect-error — no declaration file for the standalone .mjs bridge module
import {
  createOcrBridgeServer,
  resolveAllowedRootsFromEnv,
  stripOcrMarkers,
  MAX_FILE_BYTES,
  MAX_WAIT_MS,
  DEFAULT_WAIT_MS,
} from '../../mcp/deepseek-ocr-bridge.mjs';

import {
  parseResponse,
  parseListToolsResult,
  parseCallToolResult,
} from '../../src/mcp/mcp-protocol';

// ─── Local type mirror of the bridge exports (.mjs has no declarations) ────

interface OcrHttpResponse {
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<OcrHttpResponse>;

interface BridgeServer {
  handleMessage(line: string): Promise<string | null>;
  listJobs(): Array<{ jobId: string; state: string }>;
  settleAll(): Promise<void>;
}

interface CreateOptions {
  fetchImpl?: FetchFn;
  apiKeyProvider?: () => string | null;
  allowedRoots?: string[];
  defaultOutputDir?: string | null;
  apiBaseUrl?: string;
  logger?: (message: string) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

let workDir: string;

function jsonRpc(id: number, method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
}

function textOf(line: string | null): string {
  const parsed = parseResponse(line as string);
  expect(parsed?.result).toBeTruthy();
  const result = parseCallToolResult(parsed!.result);
  return result.content.map((c) => c.text).join('\n');
}

function isErrorOf(line: string | null): boolean {
  const parsed = parseResponse(line as string);
  return parseCallToolResult(parsed!.result).isError;
}

function okFetch(body: unknown): FetchFn {
  return async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
}

function statusFetch(status: number, body: string): FetchFn {
  return async () => ({ ok: false, status, text: async () => body });
}

function ocrPayload(pageTexts: string[], finishReasons?: string[]) {
  return {
    id: 'ocr-test-1',
    object: 'ocr.result',
    created: 1762790000,
    purpose: 'rich_layout_recognition',
    page_count: pageTexts.length,
    pages: pageTexts.map((text, index) => ({
      index,
      text,
      finish_reason: finishReasons?.[index] ?? 'stop',
    })),
    usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
  };
}

async function makeServer(options: CreateOptions = {}): Promise<BridgeServer> {
  return createOcrBridgeServer({
    apiKeyProvider: () => 'test-key',
    allowedRoots: [workDir],
    defaultOutputDir: join(workDir, 'ocr-out'),
    logger: () => {},
    ...options,
  }) as BridgeServer;
}

async function seedDoc(name = 'paper.pdf'): Promise<string> {
  const p = join(workDir, name);
  await writeFile(p, '%PDF-1.4 fake', 'utf-8');
  return p;
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'pueblo-ocr-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

// ─── Tests ────────────────────────────────────────────────────────────────

describe('deepseek-ocr bridge — protocol surface', () => {
  it('exposes ocr_recognize and ocr_status through tools/list', async () => {
    const server = await makeServer();
    const line = await server.handleMessage(jsonRpc(1, 'tools/list'));
    const parsed = parseResponse(line as string);
    const tools = parseListToolsResult(parsed!.result);
    expect(tools.map((t) => t.name).sort()).toEqual(['ocr_get_text', 'ocr_recognize', 'ocr_status']);
  });

  it('answers initialize and ping', async () => {
    const server = await makeServer();
    const init = parseResponse((await server.handleMessage(jsonRpc(1, 'initialize')))!);
    expect((init!.result as { serverInfo: { name: string } }).serverInfo.name).toBe('deepseek-ocr');
    expect(parseResponse((await server.handleMessage(jsonRpc(2, 'ping')))!)!.result).toEqual({});
  });

  it('ignores notifications and non-JSON lines', async () => {
    const server = await makeServer();
    // A true notification carries no id — it must never be answered.
    const notification = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(await server.handleMessage(notification)).toBeNull();
    expect(await server.handleMessage('not json')).toBeNull();
  });
});

describe('deepseek-ocr bridge — argument validation (fails fast, no upload)', () => {
  it('rejects a missing / empty filePath', async () => {
    const server = await makeServer();
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: {} }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('filePath');
  });

  it('rejects an unsupported extension', async () => {
    const bad = join(workDir, 'notes.txt');
    await writeFile(bad, 'x', 'utf-8');
    const server = await makeServer();
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: bad } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('不支持的扩展名');
  });

  it('rejects a path outside the allowed roots', async () => {
    const outside = resolve(workDir, '..', 'escape.pdf');
    const server = await makeServer();
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: outside } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('允许的根目录');
  });

  it('rejects a missing file', async () => {
    const server = await makeServer();
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: join(workDir, 'nope.pdf') },
      }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('文件不存在');
  });

  it('rejects an invalid purpose and an out-of-range maxWaitMs', async () => {
    const doc = await seedDoc();
    const server = await makeServer({ fetchImpl: okFetch(ocrPayload(['x'])) });
    const badPurpose = await server.handleMessage(
      jsonRpc(1, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: doc, purpose: 'magic' },
      }),
    );
    expect(isErrorOf(badPurpose)).toBe(true);
    expect(textOf(badPurpose)).toContain('purpose');

    const badWait = await server.handleMessage(
      jsonRpc(2, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: doc, maxWaitMs: MAX_WAIT_MS + 1 },
      }),
    );
    expect(isErrorOf(badWait)).toBe(true);
    expect(textOf(badWait)).toContain('maxWaitMs');
  });

  it('rejects an oversized file before uploading', async () => {
    const doc = await seedDoc();
    // Real file is tiny; simulate the >100MiB stat without allocating 100MiB.
    const server = createOcrBridgeServer({
      apiKeyProvider: () => 'test-key',
      allowedRoots: [workDir],
      defaultOutputDir: join(workDir, 'ocr-out'),
      logger: () => {},
      statImpl: async () => ({ size: MAX_FILE_BYTES + 1 }),
      fetchImpl: okFetch(ocrPayload(['x'])),
    }) as BridgeServer;
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('100 MiB');
  });

  it('reports a missing DEEPSEEK_API_KEY as a tool failure', async () => {
    const doc = await seedDoc();
    const server = await makeServer({ apiKeyProvider: () => null });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('DEEPSEEK_API_KEY');
  });
});

describe('deepseek-ocr bridge — successful recognition spills to disk', () => {
  it('returns a summary (not full text) and writes document/pages/meta', async () => {
    const doc = await seedDoc();
    const page1 = '<｜ref｜>第1题 求 f(x)=x²+1 的最小值<｜/ref｜><｜box｜>[[52, 40, 948, 96]]<｜/box｜>';
    const page2 = '第2题 解方程 2x+3=7';
    let sentBody: unknown = null;
    const fetchImpl: FetchFn = async (_url, init) => {
      sentBody = init.body;
      return { ok: true, status: 200, text: async () => `\n\n${JSON.stringify(ocrPayload([page1, page2]))}` };
    };
    const server = await makeServer({ fetchImpl });

    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: doc, maxWaitMs: 5000 },
      }),
    );

    expect(isErrorOf(out)).toBe(false);
    const text = textOf(out);
    expect(text).toContain('status: done');
    expect(text).toContain('pages: 2');
    expect(text).toContain('document.md');
    expect(text).toContain('preview (Page 1):');

    // multipart contract: only `purpose` and `file` (extra fields -> HTTP 400).
    expect(sentBody).toBeInstanceOf(FormData);
    const form = sentBody as FormData;
    expect(form.get('purpose')).toBe('rich_layout_recognition');
    expect(form.get('file')).toBeTruthy();

    const jobId = /^job: (.+)$/m.exec(text)![1].trim();
    const dir = join(workDir, 'ocr-out', jobId);
    const document = await readFile(join(dir, 'document.md'), 'utf-8');
    const pages = JSON.parse(await readFile(join(dir, 'pages.json'), 'utf-8'));
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf-8'));

    // document.md is the cleaned projection...
    expect(document).not.toContain('<｜ref｜>');
    expect(document).not.toContain('<｜box｜>');
    expect(document).toContain('求 f(x)=x²+1 的最小值');
    expect(document).toContain('## Page 2');
    // ...pages.json keeps the coordinates for later crop -> describe_image.
    expect(pages.pages[0].text).toContain('<｜box｜>');
    expect(meta.pageCount).toBe(2);
    expect(meta.purpose).toBe('rich_layout_recognition');
    expect(meta.files.document).toContain('document.md');
  });

  it('honours purpose=text_recognition', async () => {
    const doc = await seedDoc('slide.docx');
    let sentPurpose: unknown = null;
    const fetchImpl: FetchFn = async (_url, init) => {
      sentPurpose = (init.body as FormData).get('purpose');
      return { ok: true, status: 200, text: async () => JSON.stringify(ocrPayload(['a'])) };
    };
    const server = await makeServer({ fetchImpl });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: doc, purpose: 'text_recognition' },
      }),
    );
    expect(isErrorOf(out)).toBe(false);
    expect(sentPurpose).toBe('text_recognition');
    expect(textOf(out)).toContain('purpose: text_recognition');
  });

  it('warns when a page hits finish_reason=length', async () => {
    const doc = await seedDoc();
    const server = await makeServer({
      fetchImpl: okFetch(ocrPayload(['ok', 'truncated'], ['stop', 'length'])),
    });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    const text = textOf(out);
    expect(text).toContain('finish_reason: stop, length');
    expect(text).toContain('warnings: 第 2 页输出达上限');
  });
});

describe('deepseek-ocr bridge — ocr_get_text (no filesystem permission needed)', () => {
  async function recognize(server: BridgeServer, doc: string): Promise<string> {
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    return /^job: (.+)$/m.exec(textOf(out))![1].trim();
  }

  it('reads one page as cleaned text', async () => {
    const doc = await seedDoc();
    const page1 = '<｜ref｜>第1题 求导 f(x)=x²<｜/ref｜><｜box｜>[[10, 10, 100, 50]]<｜/box｜>';
    const page2 = '第2题 计算 ∫x dx';
    const server = await makeServer({ fetchImpl: okFetch(ocrPayload([page1, page2])) });
    const jobId = await recognize(server, doc);

    const out = await server.handleMessage(
      jsonRpc(2, 'tools/call', { name: 'ocr_get_text', arguments: { jobId, page: 2 } }),
    );
    const text = textOf(out);
    expect(isErrorOf(out)).toBe(false);
    expect(text).toContain('page: 2/2');
    expect(text).toContain('计算 ∫x dx');
    expect(text).not.toContain('<｜ref｜>');
    expect(text).toContain('ocr_get_text');
  });

  it('caps output and tells the caller how to continue', async () => {
    const doc = await seedDoc();
    const long = 'A'.repeat(500);
    const server = await makeServer({ fetchImpl: okFetch(ocrPayload([long])) });
    const jobId = await recognize(server, doc);

    const out = await server.handleMessage(
      jsonRpc(2, 'tools/call', {
        name: 'ocr_get_text',
        arguments: { jobId, maxChars: 50 },
      }),
    );
    expect(textOf(out)).toContain('已截断');
    expect(textOf(out)).toContain('pages: 1');
  });

  it('rejects an out-of-range page', async () => {
    const doc = await seedDoc();
    const server = await makeServer({ fetchImpl: okFetch(ocrPayload(['only'])) });
    const jobId = await recognize(server, doc);
    const out = await server.handleMessage(
      jsonRpc(2, 'tools/call', { name: 'ocr_get_text', arguments: { jobId, page: 9 } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('超出范围');
  });

  it('recovers from a bridge restart when outputDir is supplied', async () => {
    const doc = await seedDoc();
    const first = await makeServer({ fetchImpl: okFetch(ocrPayload(['persisted text'])) });
    const jobId = await recognize(first, doc);

    // A fresh bridge knows nothing about the job — disk is the only source of truth.
    const restarted = await makeServer();
    const recovered = await restarted.handleMessage(
      jsonRpc(3, 'tools/call', {
        name: 'ocr_get_text',
        arguments: { jobId, outputDir: join(workDir, 'ocr-out') },
      }),
    );
    expect(isErrorOf(recovered)).toBe(false);
    expect(textOf(recovered)).toContain('persisted text');

    const missing = await restarted.handleMessage(
      jsonRpc(4, 'tools/call', { name: 'ocr_get_text', arguments: { jobId } }),
    );
    expect(isErrorOf(missing)).toBe(true);
    expect(textOf(missing)).toContain('outputDir');
  });
});

describe('deepseek-ocr bridge — upstream error handling', () => {
  it('treats a 200 body containing {error} as a failure', async () => {
    const doc = await seedDoc();
    const server = await makeServer({
      fetchImpl: okFetch({
        error: {
          message: 'OCR did not finish in time',
          type: 'gateway_timeout_error',
          code: 'gateway_timeout_error',
        },
      }),
    });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('OCR did not finish in time');
  });

  it('surfaces HTTP 400 without retrying', async () => {
    const doc = await seedDoc();
    let calls = 0;
    const server = await makeServer({
      fetchImpl: async () => {
        calls += 1;
        return statusFetch(400, '{"error":{"message":"bad form"}}')();
      },
    });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('HTTP 400');
    expect(calls).toBe(1);
  });

  it('surfaces a non-JSON 200 body instead of crashing', async () => {
    const doc = await seedDoc();
    const server = await makeServer({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>gateway</html>' }),
    });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('无法解析');
  });
});

describe('deepseek-ocr bridge — 30s wall: long-poll instead of blocking', () => {
  it('returns status=running with a jobId, then ocr_status finishes it', async () => {
    const doc = await seedDoc();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetchImpl: FetchFn = async () => {
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify(ocrPayload(['late'])) };
    };
    const server = await makeServer({ fetchImpl });

    const first = await server.handleMessage(
      jsonRpc(1, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: doc, maxWaitMs: 20 },
      }),
    );
    expect(isErrorOf(first)).toBe(false);
    const runningText = textOf(first);
    expect(runningText).toContain('status: running');
    expect(runningText).toContain('不要对同一文件重复');
    const jobId = /^job: (.+)$/m.exec(runningText)![1].trim();

    release();
    const second = await server.handleMessage(
      jsonRpc(2, 'tools/call', {
        name: 'ocr_status',
        arguments: { jobId, maxWaitMs: 5000 },
      }),
    );
    expect(isErrorOf(second)).toBe(false);
    expect(textOf(second)).toContain('status: done');
    expect(textOf(second)).toContain('pages: 1');
  });

  it('dedupes a resubmission of the same in-flight file (no double billing)', async () => {
    const doc = await seedDoc();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetchImpl: FetchFn = async () => {
      calls += 1;
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify(ocrPayload(['x'])) };
    };
    const server = await makeServer({ fetchImpl });

    const args = { filePath: doc, maxWaitMs: 10 };
    const a = await server.handleMessage(jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: args }));
    const b = await server.handleMessage(jsonRpc(2, 'tools/call', { name: 'ocr_recognize', arguments: args }));
    const jobA = /^job: (.+)$/m.exec(textOf(a))![1].trim();
    const jobB = /^job: (.+)$/m.exec(textOf(b))![1].trim();
    expect(jobB).toBe(jobA);
    expect(calls).toBe(1);

    release();
    await server.settleAll();
  });

  it('rejects an unknown jobId with an actionable message', async () => {
    const server = await makeServer();
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_status', arguments: { jobId: 'ocr-gone' } }),
    );
    expect(isErrorOf(out)).toBe(true);
    expect(textOf(out)).toContain('bridge 可能已重启');
  });
});

describe('deepseek-ocr bridge — helpers', () => {
  it('strips ref/box markup and collapses blank lines', () => {
    const raw = '<｜ref｜>标题<｜/ref｜><｜box｜>[[52, 40, 948, 96]]<｜/box｜>\n\n\n\n正文';
    expect(stripOcrMarkers(raw)).toBe('标题\n\n正文');
  });

  it('defaults allowed roots to cwd and accepts an explicit list', () => {
    expect(resolveAllowedRootsFromEnv({})).toEqual([resolve(process.cwd())]);
    const roots = resolveAllowedRootsFromEnv({
      DEEPSEEK_OCR_ALLOWED_ROOTS: `${workDir}${process.platform === 'win32' ? ';' : ':'}${tmpdir()}`,
    });
    expect(roots).toHaveLength(2);
    expect(roots[0]).toBe(resolve(workDir));
  });

  it('documents the 25s local wait ceiling (must stay under the 30s client timeout)', () => {
    expect(DEFAULT_WAIT_MS).toBe(25_000);
    expect(MAX_WAIT_MS).toBeLessThan(30_000);
  });
});

// ─── Sanity: default output dir fallback ──────────────────────────────────

describe('deepseek-ocr bridge — output dir resolution', () => {
  it('falls back to <cwd>/.pueblo/ocr when nothing is configured', async () => {
    const doc = await seedDoc();
    const server = await makeServer({ defaultOutputDir: null, fetchImpl: okFetch(ocrPayload(['x'])) });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', { name: 'ocr_recognize', arguments: { filePath: doc } }),
    );
    expect(textOf(out)).toContain(join('.pueblo', 'ocr'));
    await server.settleAll();
  });

  it('honours an explicit outputDir argument', async () => {
    const doc = await seedDoc();
    const custom = join(workDir, 'custom-out');
    await mkdir(custom, { recursive: true });
    const server = await makeServer({ fetchImpl: okFetch(ocrPayload(['x'])) });
    const out = await server.handleMessage(
      jsonRpc(1, 'tools/call', {
        name: 'ocr_recognize',
        arguments: { filePath: doc, outputDir: custom },
      }),
    );
    expect(textOf(out)).toContain(custom);
  });
});
