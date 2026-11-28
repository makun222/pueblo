// ---------------------------------------------------------------------------
// DeepSeek OCR MCP Bridge — local stdio MCP server exposing ocr_recognize / ocr_status
// ---------------------------------------------------------------------------
//
// Design: docs/designs/deepseek-ocr-mcp-design.md
// Upstream: POST https://api.deepseek.com/v1/tools/ocr (multipart, 1.5 CNY / 1000 pages)
//
// Why a separate server from deepseek-vision-bridge.mjs:
//   vision  = stateless "one image -> one answer" inside a 25s HTTP budget.
//   ocr     = stateful "one document -> N pages", server-side limit 180s, and the
//             upstream keeps billing even if the client disconnects.
//   -> OCR needs a job state machine + disk spill; sharing a process would let a
//      multi-MB JSON parse block the event loop of describe_image.
//   The DEEPSEEK_API_KEY credential is shared purely through `apiKeyName` in
//   .pueblo/mcp-servers.json, so no key duplication.
//
// The 30s wall (src/mcp/mcp-connection.ts:20 DEFAULT_TIMEOUT_MS = 30_000) is the
// single most important design input. We never wait longer than MAX_WAIT_MS
// (25s) inside one tools/call. If the OCR job is still running we return
// `status: running` + jobId and let the caller long-poll via ocr_status.
// We never abort the upstream request because the caller stopped waiting:
// aborting does NOT cancel billing, only the local result.
//
// Protocol: line-delimited JSON-RPC 2.0 over stdio, aligned with the client
// parsers in src/mcp/mcp-protocol.ts:
//   - handled methods: initialize | notifications/initialized | tools/list |
//     tools/call | ping
//   - notifications (no id): never answered
//   - stdout: JSON-RPC responses only (never log to stdout)
//   - stderr: diagnostics
//
// Env:
//   DEEPSEEK_API_KEY            required at call time (injected by Pueblo from keychain)
//   DEEPSEEK_OCR_ALLOWED_ROOTS  optional, path-delimiter separated, default cwd
//   DEEPSEEK_OCR_OUTPUT_DIR     optional default output root
//   DEEPSEEK_OCR_API_BASE       optional override (tests / proxies)
//
// Run: node mcp/deepseek-ocr-bridge.mjs
// ---------------------------------------------------------------------------
import { createInterface } from 'node:readline';
import { readFile, mkdir, writeFile, stat, rename, rm } from 'node:fs/promises';
import { delimiter, extname, resolve, sep, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

// ─── Constants (exported for tests) ───────────────────────────────────────

export const BRIDGE_SERVER_ID = 'deepseek-ocr';

const DEFAULT_API_BASE = 'https://api.deepseek.com/v1/tools/ocr';

/** Upstream hard limits (see OCR docs). Pre-check locally to avoid a doomed upload. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/**
 * Stays under the client's 30s tools/call timeout. Anything longer and Pueblo
 * gives up while our upstream request keeps billing.
 */
export const DEFAULT_WAIT_MS = 25_000;
export const MAX_WAIT_MS = 25_000;

/** Upstream total budget is 180s; we give the local HTTP leg slightly less. */
const UPSTREAM_TIMEOUT_MS = 175_000;

/** Account-wide cap is 15 concurrent recognitions; stay far below it. */
const MAX_CONCURRENT_JOBS = 2;

const PURPOSES = ['text_recognition', 'rich_layout_recognition'];
const DEFAULT_PURPOSE = 'rich_layout_recognition';

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const SUPPORTED_EXTS = Object.keys(MIME_BY_EXT).join(' / ');

/** Preview cap per page in tool output — keeps context small. */
const PREVIEW_CHARS = 400;

/** ocr_get_text output caps. */
const DEFAULT_GET_TEXT_CHARS = 4000;
const MAX_GET_TEXT_CHARS = 20_000;

// ─── Tool Schemas ─────────────────────────────────────────────────────────

const OCR_RECOGNIZE_TOOL = {
  name: 'ocr_recognize',
  description:
    'Transcribe a document (PDF/Word/PowerPoint/image) to text via the DeepSeek OCR API ' +
    `${SUPPORTED_EXTS}, max ${MAX_FILE_BYTES / 1024 / 1024} MiB, max 1000 pages. ` +
    'Results are written to disk (<outputDir>/<jobId>/document.md + pages.json + meta.json) ' +
    'and only a summary + absolute paths + a short preview are returned — read document.md ' +
    'for the full text. This call waits at most maxWaitMs (≤25s); if the document is still ' +
    'being recognized it returns status=running with a jobId, then call ocr_status to keep ' +
    'waiting. Do NOT resubmit the same file to "retry" — the same filePath+purpose reuses the ' +
    'running job, and upstream bills per page even if you stop waiting.',
  inputSchema: {
    type: 'object',
    properties: {
      filePath: {
        type: 'string',
        description: 'Absolute path of the document to transcribe; must be inside allowed roots.',
      },
      purpose: {
        type: 'string',
        enum: PURPOSES,
        description:
          `text_recognition = plain text extraction; rich_layout_recognition (default) = ` +
          `page-by-page with <|ref|>/<|box|> coordinates preserved in pages.json.`,
      },
      outputDir: {
        type: 'string',
        description:
          'Directory that will contain <jobId>/. Prefer an ABSOLUTE path inside your agent ' +
          'workspace, otherwise the built-in read tool may refuse to open the result.',
      },
      maxWaitMs: {
        type: 'number',
        minimum: 1,
        maximum: MAX_WAIT_MS,
        description: `How long this call may wait (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS}).`,
      },
    },
    required: ['filePath'],
  },
};

const OCR_STATUS_TOOL = {
  name: 'ocr_status',
  description:
    'Check (and long-poll) a previous ocr_recognize job. Waits at most maxWaitMs (≤25s). ' +
    'Returns status=done with the output paths, or status=running so you can call again. ' +
    'Jobs live in the bridge process: if the bridge restarted, the job is gone — check the ' +
    'output directory on disk instead.',
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'jobId returned by ocr_recognize.' },
      maxWaitMs: {
        type: 'number',
        minimum: 1,
        maximum: MAX_WAIT_MS,
        description: `How long this call may wait (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS}).`,
      },
    },
    required: ['jobId'],
  },
};

const OCR_GET_TEXT_TOOL = {
  name: 'ocr_get_text',
  description:
    'Read transcribed text back from a finished job, paginated and length-capped. Use this ' +
    'instead of a filesystem read when the output directory is outside your workspace root ' +
    '(the built-in read tool refuses those paths). page is 1-based; omit it for the whole ' +
    'document (truncated to maxChars). Markup is stripped — use pages.json on disk when you ' +
    'need the <|ref|>/<|box|> coordinates.',
  inputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'jobId returned by ocr_recognize.' },
      page: { type: 'number', minimum: 1, description: 'Optional 1-based page number.' },
      maxChars: {
        type: 'number',
        minimum: 1,
        maximum: MAX_GET_TEXT_CHARS,
        description: `Output cap (default ${DEFAULT_GET_TEXT_CHARS}, max ${MAX_GET_TEXT_CHARS}).`,
      },
      outputDir: {
        type: 'string',
        description: 'Output root used when recognizing, if the bridge has since restarted.',
      },
    },
    required: ['jobId'],
  },
};

// ─── Small helpers (kept behaviorally identical to deepseek-vision-bridge) ─

/** Case-insensitive containment test for Windows drive letters / casing. */
function isInsideRoot(root, target) {
  if (root === target) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (process.platform === 'win32') {
    return target.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return target.startsWith(prefix);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function mimeForPath(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function log(message) {
  console.error(`[deepseek-ocr] ${message}`);
}

/** Strip <|ref|> / <|box|>…</|box|> markup, keep human-readable text. */
export function stripOcrMarkers(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/<｜box｜>\[\[[^\]]*\]\]<｜\/box｜>/g, '')
    .replace(/<｜\/?ref｜>/g, '')
    .replace(/<｜\/?[a-zA-Z_]+｜>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function nowIso() {
  return new Date().toISOString();
}

function shortJobId() {
  const rand = Math.random().toString(36).slice(2, 8);
  return `ocr-${Date.now().toString(36)}-${rand}`;
}

function clampWait(value) {
  if (value === undefined) return DEFAULT_WAIT_MS;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > MAX_WAIT_MS) {
    throw new ToolFailure(`参数 maxWaitMs 必须是 1–${MAX_WAIT_MS} 之间的整数`);
  }
  return n;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class ToolFailure extends Error {}

// ─── Factory ──────────────────────────────────────────────────────────────

/**
 * Build the bridge server. Everything external is injectable so the contract
 * tests never touch the network or the real clock.
 */
export function createOcrBridgeServer(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    readFileImpl = readFile,
    statImpl = stat,
    writeFileImpl = writeFile,
    mkdirImpl = mkdir,
    renameImpl = rename,
    rmImpl = rm,
    apiKeyProvider = () => process.env.DEEPSEEK_API_KEY,
    allowedRoots = resolveAllowedRootsFromEnv(),
    apiBaseUrl = process.env.DEEPSEEK_OCR_API_BASE || DEFAULT_API_BASE,
    defaultOutputDir = process.env.DEEPSEEK_OCR_OUTPUT_DIR || null,
    logger = log,
  } = options;

  /** jobId -> job record (metadata only; page text lives on disk). */
  const jobs = new Map();
  /** `${filePath}\u0000${purpose}` -> jobId, for in-flight dedupe. */
  const inflightByKey = new Map();

  let activeJobs = 0;
  const waiters = [];

  async function withSlot(fn) {
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
      await new Promise((res) => waiters.push(res));
    }
    activeJobs += 1;
    try {
      return await fn();
    } finally {
      activeJobs -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  }

  // ─── Argument validation ────────────────────────────────────────────────

  function resolveOutputRoot(requested) {
    const raw = typeof requested === 'string' && requested.trim() ? requested.trim() : defaultOutputDir;
    if (!raw) return resolve(process.cwd(), '.pueblo', 'ocr');
    return resolve(raw);
  }

  function assertInsideRoots(filePath, roots, label) {
    const abs = resolve(filePath);
    for (const root of roots) {
      if (isInsideRoot(resolve(root), abs)) return abs;
    }
    throw new ToolFailure(`${label} 必须位于允许的根目录内：${roots.join('; ')}`);
  }

  function parseRecognizeArgs(args) {
    const raw = isPlainObject(args) ? args : {};
    if (typeof raw.filePath !== 'string' || !raw.filePath.trim()) {
      throw new ToolFailure('缺少必填参数 filePath（文档绝对路径）');
    }
    const filePath = assertInsideRoots(raw.filePath.trim(), allowedRoots, 'filePath');
    const ext = extname(filePath).toLowerCase();
    if (!MIME_BY_EXT[ext]) {
      throw new ToolFailure(`不支持的扩展名 "${ext || '(无)'}"；支持：${SUPPORTED_EXTS}`);
    }

    let purpose = DEFAULT_PURPOSE;
    if (raw.purpose !== undefined) {
      if (typeof raw.purpose !== 'string' || !PURPOSES.includes(raw.purpose)) {
        throw new ToolFailure(`参数 purpose 必须是 ${PURPOSES.join(' | ')}`);
      }
      purpose = raw.purpose;
    }

    const outputDir = resolveOutputRoot(raw.outputDir);
    const maxWaitMs = clampWait(raw.maxWaitMs);
    return { filePath, purpose, outputDir, maxWaitMs };
  }

  function parseGetTextArgs(args) {
    const raw = isPlainObject(args) ? args : {};
    if (typeof raw.jobId !== 'string' || !raw.jobId.trim()) {
      throw new ToolFailure('缺少必填参数 jobId');
    }
    let page = null;
    if (raw.page !== undefined) {
      const n = Math.floor(Number(raw.page));
      if (!Number.isInteger(n) || n < 1) throw new ToolFailure('参数 page 必须是 ≥1 的整数（1-based）');
      page = n;
    }
    let maxChars = DEFAULT_GET_TEXT_CHARS;
    if (raw.maxChars !== undefined) {
      const n = Math.floor(Number(raw.maxChars));
      if (!Number.isInteger(n) || n < 1 || n > MAX_GET_TEXT_CHARS) {
        throw new ToolFailure(`参数 maxChars 必须是 1–${MAX_GET_TEXT_CHARS} 之间的整数`);
      }
      maxChars = n;
    }
    let outputDir = null;
    if (typeof raw.outputDir === 'string' && raw.outputDir.trim()) {
      outputDir = assertInsideRoots(raw.outputDir.trim(), allowedRoots, 'outputDir');
    }
    return { jobId: raw.jobId.trim(), page, maxChars, outputDir };
  }

  function parseStatusArgs(args) {
    const raw = isPlainObject(args) ? args : {};
    if (typeof raw.jobId !== 'string' || !raw.jobId.trim()) {
      throw new ToolFailure('缺少必填参数 jobId');
    }
    return { jobId: raw.jobId.trim(), maxWaitMs: clampWait(raw.maxWaitMs) };
  }

  // ─── Upstream call ──────────────────────────────────────────────────────

  /** True for failures worth exactly one retry. */
  function isTransientStatus(status) {
    return status === 429 || status === 500 || status === 503 || status === 504;
  }

  async function callUpstream(filePath, purpose) {
    const apiKey = apiKeyProvider();
    if (!apiKey) {
      throw new ToolFailure(
        '缺少 DEEPSEEK_API_KEY：无法调用 DeepSeek OCR API（该 key 与 deepseek-vision 共用）',
      );
    }

    const buf = await readFileImpl(filePath);
    if (buf.byteLength > MAX_FILE_BYTES) {
      throw new ToolFailure(
        `文件 ${buf.byteLength} 字节超过 OCR 上限 ${MAX_FILE_BYTES} 字节（100 MiB）`,
      );
    }

    const buildInit = () => {
      const form = new FormData();
      form.append('purpose', purpose);
      form.append('file', new Blob([buf], { type: mimeForPath(filePath) }), basename(filePath));
      return {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      };
    };

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
      let resp;
      try {
        resp = await fetchImpl(apiBaseUrl, { ...buildInit(), signal: controller.signal });
      } catch (err) {
        clearTimeout(timer);
        lastError = new ToolFailure(`OCR 请求失败（网络/超时）：${errText(err)}`);
        if (attempt === 0) {
          await sleep(500);
          continue;
        }
        throw lastError;
      }
      clearTimeout(timer);

      const respText = await resp.text();

      if (!resp.ok) {
        const snippet = respText.slice(0, 300).replace(/\s+/g, ' ').trim();
        if (isTransientStatus(resp.status) && attempt === 0) {
          lastError = new ToolFailure(`OCR 暂时不可用 HTTP ${resp.status}：${snippet}`);
          await sleep(800);
          continue;
        }
        throw new ToolFailure(`OCR 上游错误 HTTP ${resp.status}：${snippet}`);
      }

      // 200 does NOT mean success: recognition starts with a 200 status, and a
      // failure/timeout arrives as {error:{...}} in the body. Leading newlines
      // (keep-alive) are JSON whitespace, so a plain parse handles them.
      let payload;
      try {
        payload = JSON.parse(respText);
      } catch {
        throw new ToolFailure('OCR 返回了无法解析的响应');
      }
      if (payload && payload.error) {
        const message = payload.error.message ?? 'unknown error';
        throw new ToolFailure(`OCR 识别失败：${message}（code=${payload.error.code ?? 'n/a'}）`);
      }
      if (!Array.isArray(payload?.pages)) {
        throw new ToolFailure('OCR 响应缺少 pages 字段');
      }
      return payload;
    }

    throw lastError ?? new ToolFailure('OCR 请求失败');
  }

  // ─── Persistence ────────────────────────────────────────────────────────

  async function writeFileAtomic(path, content) {
    const tmp = `${path}.tmp`;
    await writeFileImpl(tmp, content, 'utf-8');
    try {
      await renameImpl(tmp, path);
    } catch {
      // Windows: rename onto an existing file can fail; replace it explicitly.
      await rmImpl(path, { force: true });
      await renameImpl(tmp, path);
    }
  }

  function buildDocumentMarkdown(payload, sourceName) {
    const lines = [
      `# OCR result: ${sourceName}`,
      '',
      `- job: ${payload.id ?? '(n/a)'}`,
      `- purpose: ${payload.purpose ?? DEFAULT_PURPOSE}`,
      `- pages: ${payload.page_count ?? payload.pages.length}`,
      '',
    ];
    payload.pages.forEach((page) => {
      const index = typeof page.index === 'number' ? page.index + 1 : 1;
      const note = page.finish_reason && page.finish_reason !== 'stop' ? `（输出达上限：${page.finish_reason}）` : '';
      lines.push('---', '', `## Page ${index}${note}`, '', stripOcrMarkers(page.text), '');
    });
    return `${lines.join('\n')}\n`;
  }

  async function persistResult(job, payload) {
    const dir = resolve(job.outputDir, job.jobId);
    await mkdirImpl(dir, { recursive: true });

    const pagesPath = resolve(dir, 'pages.json');
    const documentPath = resolve(dir, 'document.md');
    const metaPath = resolve(dir, 'meta.json');

    const finishReasons = payload.pages.map((p) => p.finish_reason ?? 'stop');
    const truncatedPages = finishReasons
      .map((reason, i) => (reason !== 'stop' ? i + 1 : null))
      .filter((v) => v !== null);

    await writeFileAtomic(pagesPath, `${JSON.stringify(payload, null, 2)}\n`);
    await writeFileAtomic(documentPath, buildDocumentMarkdown(payload, job.sourceName));

    const meta = {
      jobId: job.jobId,
      source: job.filePath,
      sourceName: job.sourceName,
      purpose: job.purpose,
      upstreamId: payload.id ?? null,
      pageCount: payload.page_count ?? payload.pages.length,
      usage: payload.usage ?? null,
      finishReasons,
      truncatedPages,
      createdAt: job.createdAt,
      completedAt: nowIso(),
      outputDir: job.outputDir,
      files: { document: documentPath, pages: pagesPath, meta: metaPath },
    };
    await writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return { meta, documentPath, pagesPath, metaPath };
  }

  function releaseKey(job) {
    if (inflightByKey.get(job.key) === job.jobId) inflightByKey.delete(job.key);
  }

  function startJob({ filePath, purpose, outputDir }) {
    const key = `${filePath}\u0000${purpose}`;
    const existingId = inflightByKey.get(key);
    if (existingId) {
      const existing = jobs.get(existingId);
      if (existing && existing.state === 'running') return { job: existing, reused: true };
    }

    const job = {
      jobId: shortJobId(),
      key,
      filePath,
      sourceName: basename(filePath),
      purpose,
      outputDir,
      createdAt: nowIso(),
      state: 'running',
      error: null,
      meta: null,
    };
    jobs.set(job.jobId, job);
    inflightByKey.set(key, job.jobId);

    job.promise = withSlot(() => callUpstream(filePath, purpose))
      .then(async (payload) => {
        const persisted = await persistResult(job, payload);
        job.state = 'done';
        job.meta = persisted.meta;
        releaseKey(job);
        logger(`done ${job.jobId} pages=${persisted.meta.pageCount}`);
        return job;
      })
      .catch((err) => {
        job.state = 'failed';
        job.error = err instanceof ToolFailure ? err.message : errText(err);
        releaseKey(job);
        logger(`failed ${job.jobId}: ${job.error}`);
        return job;
      });

    logger(`start ${job.jobId} purpose=${purpose} file=${filePath}`);
    return { job, reused: false };
  }

  /** Wait until the job settles or the caller's local budget runs out. */
  async function waitForSettle(job, maxWaitMs) {
    if (job.state !== 'running') return job;
    let timer;
    const timeout = new Promise((r) => {
      timer = setTimeout(() => r('timeout'), maxWaitMs);
    });
    try {
      await Promise.race([job.promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
    return job;
  }

  // ─── Output formatting ──────────────────────────────────────────────────

  function formatRunning(job, waitedMs) {
    return [
      'status: running',
      `job: ${job.jobId}`,
      `purpose: ${job.purpose}`,
      `waited: ${(waitedMs / 1000).toFixed(1)}s（上游总时限 180s）`,
      'pages: 未完成',
      '',
      `next: 再次调用 ocr_status(jobId="${job.jobId}", maxWaitMs=25000) 继续等待。`,
      '不要对同一文件重复 ocr_recognize —— 会重复计费。',
    ].join('\n');
  }

  function formatDone(job) {
    const meta = job.meta;
    const lines = [
      'status: done',
      `job: ${job.jobId}`,
      `purpose: ${meta.purpose}`,
      `pages: ${meta.pageCount}`,
    ];
    if (meta.usage) {
      lines.push(
        `usage: in=${meta.usage.input_tokens ?? '?'} out=${meta.usage.output_tokens ?? '?'} total=${meta.usage.total_tokens ?? '?'}`,
      );
    }
    lines.push(`finish_reason: ${meta.finishReasons.join(', ')}`);
    if (meta.truncatedPages.length > 0) {
      lines.push(
        `warnings: 第 ${meta.truncatedPages.join(', ')} 页输出达上限，文本可能不完整（可对该页单独重跑或用 describe_image 精读）`,
      );
    }
    lines.push(
      '',
      'output:',
      `  document.md  ${meta.files.document}   ← 清洗后纯文本，用 read 打开`,
      `  pages.json   ${meta.files.pages}   ← 官方原始输出，保留 <|ref|>/<|box|> 坐标`,
      `  meta.json    ${meta.files.meta}`,
    );
    return lines.join('\n');
  }

  function formatFailed(job) {
    return [`status: failed`, `job: ${job.jobId}`, `error: ${job.error ?? 'unknown'}`].join('\n');
  }

  async function previewPageOne(job) {
    try {
      const doc = await readFileImpl(job.meta.files.document, 'utf-8');
      const firstPageStart = doc.indexOf('## Page 1');
      if (firstPageStart < 0) return null;
      const nextPage = doc.indexOf('## Page 2', firstPageStart);
      const body = doc.slice(firstPageStart, nextPage < 0 ? undefined : nextPage);
      const text = body.replace(/^## Page 1[^\n]*\n*/, '').trim();
      if (!text) return null;
      return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
    } catch {
      return null;
    }
  }

  // ─── Tool handlers ──────────────────────────────────────────────────────

  async function callRecognize(args) {
    const parsed = parseRecognizeArgs(args);

    let size;
    try {
      size = await statImpl(parsed.filePath);
    } catch {
      throw new ToolFailure(`文件不存在或不可读：${parsed.filePath}`);
    }
    if (typeof size?.size === 'number' && size.size > MAX_FILE_BYTES) {
      throw new ToolFailure(
        `文件 ${size.size} 字节超过 OCR 上限 ${MAX_FILE_BYTES} 字节（100 MiB）`,
      );
    }

    const { job, reused } = startJob(parsed);
    const started = Date.now();
    await waitForSettle(job, parsed.maxWaitMs);
    const waited = Date.now() - started;

    if (job.state === 'running') {
      return { content: [{ type: 'text', text: formatRunning(job, waited) }], isError: false };
    }
    if (job.state === 'failed') {
      return { content: [{ type: 'text', text: formatFailed(job) }], isError: true };
    }

    const parts = [formatDone(job)];
    if (reused) parts.push('', 'note: 复用了本次运行中相同文件的在途任务（未重复提交）。');
    const preview = await previewPageOne(job);
    if (preview) parts.push('', 'preview (Page 1):', preview);
    return { content: [{ type: 'text', text: parts.join('\n') }], isError: false };
  }

  async function callStatus(args) {
    const { jobId, maxWaitMs } = parseStatusArgs(args);
    const job = jobs.get(jobId);
    if (!job) {
      throw new ToolFailure(
        `未知 jobId "${jobId}"：bridge 可能已重启，在途任务已不可查询。请检查输出目录下是否已有 <jobId>/document.md。`,
      );
    }

    const started = Date.now();
    await waitForSettle(job, maxWaitMs);
    const waited = Date.now() - started;

    if (job.state === 'running') {
      return { content: [{ type: 'text', text: formatRunning(job, waited) }], isError: false };
    }
    if (job.state === 'failed') {
      return { content: [{ type: 'text', text: formatFailed(job) }], isError: true };
    }

    const parts = [formatDone(job)];
    const preview = await previewPageOne(job);
    if (preview) parts.push('', 'preview (Page 1):', preview);
    return { content: [{ type: 'text', text: parts.join('\n') }], isError: false };
  }

  async function callGetText(args) {
    const { jobId, page, maxChars, outputDir } = parseGetTextArgs(args);
    const job = jobs.get(jobId);
    if (job && job.state === 'running') {
      return { content: [{ type: 'text', text: formatRunning(job, 0) }], isError: false };
    }
    if (job && job.state === 'failed') {
      return { content: [{ type: 'text', text: formatFailed(job) }], isError: true };
    }

    const root = outputDir ?? job?.outputDir ?? null;
    if (!root) {
      throw new ToolFailure(
        `未知 jobId "${jobId}" 且未提供 outputDir：bridge 可能已重启，请传 outputDir 指向当时的输出根目录。`,
      );
    }

    const dir = resolve(root, jobId);
    let pages;
    try {
      pages = JSON.parse(await readFileImpl(resolve(dir, 'pages.json'), 'utf-8'));
    } catch {
      throw new ToolFailure(`读不到 ${resolve(dir, 'pages.json')}：job 可能未完成或目录已被清理。`);
    }
    if (!Array.isArray(pages?.pages)) {
      throw new ToolFailure(`${resolve(dir, 'pages.json')} 结构异常（缺少 pages）。`);
    }

    const total = pages.pages.length;
    if (page !== null && page > total) {
      throw new ToolFailure(`page=${page} 超出范围（该文档共 ${total} 页）`);
    }

    const selected = page === null ? pages.pages : [pages.pages[page - 1]];
    const header =
      page === null ? [`pages: ${total}（全文，已截断到 ${maxChars} 字符上限）`] : [`page: ${page}/${total}`];

    let body = selected
      .map((p) => {
        const text = stripOcrMarkers(p.text);
        if (page !== null) return text;
        const index = typeof p.index === 'number' ? p.index + 1 : 1;
        return `## Page ${index}\n\n${text}`;
      })
      .join('\n\n');

    let note = '';
    if (body.length > maxChars) {
      body = body.slice(0, maxChars);
      note = `\n\n…（已截断；用 page=<页码> 或更大的 maxChars 继续读取）`;
    }

    const outro =
      page === null
        ? ''
        : `\n\nnext: 若需其它页，继续调用 ocr_get_text(jobId="${jobId}", page=N)。`;

    return {
      content: [{ type: 'text', text: `${header.join('\n')}\n\n${body}${note}${outro}` }],
      isError: false,
    };
  }

  // ─── JSON-RPC dispatch ──────────────────────────────────────────────────

  class RpcError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  async function dispatch(method, params) {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: BRIDGE_SERVER_ID, version: '0.1.0' },
        };
      case 'notifications/initialized':
        return {};
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: [OCR_RECOGNIZE_TOOL, OCR_STATUS_TOOL, OCR_GET_TEXT_TOOL] };
      case 'tools/call': {
        const call = isPlainObject(params) ? params : {};
        const name = call.name;
        try {
          if (name === OCR_RECOGNIZE_TOOL.name) return await callRecognize(call.arguments);
          if (name === OCR_STATUS_TOOL.name) return await callStatus(call.arguments);
          if (name === OCR_GET_TEXT_TOOL.name) return await callGetText(call.arguments);
          return {
            content: [{ type: 'text', text: `未知工具：${String(name ?? '(缺省)')}` }],
            isError: true,
          };
        } catch (err) {
          if (err instanceof ToolFailure) {
            return {
              content: [{ type: 'text', text: `[${String(name)}] ${err.message}` }],
              isError: true,
            };
          }
          logger(`unexpected tools/call error: ${errText(err)}`);
          return {
            content: [{ type: 'text', text: `[${String(name)}] 内部错误：${errText(err)}` }],
            isError: true,
          };
        }
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  return {
    async handleMessage(line) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        logger(`ignoring non-JSON line: ${line.slice(0, 120)}`);
        return null;
      }
      if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;

      // Notification (no id): never answered.
      if (msg.id === undefined || msg.id === null) return null;

      const id = msg.id;
      const respond = (result) => JSON.stringify({ jsonrpc: '2.0', id, result });
      const respondError = (code, message) => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });

      try {
        return respond(await dispatch(msg.method, msg.params));
      } catch (err) {
        const code = err instanceof RpcError ? err.code : -32603;
        return respondError(code, errText(err));
      }
    },

    /** Test/ops helper: list known jobs (metadata only). */
    listJobs() {
      return [...jobs.values()].map((j) => ({
        jobId: j.jobId,
        state: j.state,
        purpose: j.purpose,
        source: j.filePath,
        createdAt: j.createdAt,
      }));
    },

    /** Test/ops helper: drain in-flight jobs (never used by the protocol loop). */
    async settleAll() {
      await Promise.all([...jobs.values()].map((j) => j.promise ?? Promise.resolve()));
    },
  };
}

// ─── Allowed roots ────────────────────────────────────────────────────────

export function resolveAllowedRootsFromEnv(env = process.env) {
  const raw = env.DEEPSEEK_OCR_ALLOWED_ROOTS;
  if (!raw || !raw.trim()) return [resolve(process.cwd())];
  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(entry));
}

// ─── stdio loop ───────────────────────────────────────────────────────────

async function runStdioServer(server) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const out = await server.handleMessage(line);
    if (out !== null) process.stdout.write(`${out}\n`);
  }
}

async function main() {
  const server = createOcrBridgeServer();
  log(
    `ready — api=${process.env.DEEPSEEK_OCR_API_BASE || DEFAULT_API_BASE} ` +
      `allowedRoots=${resolveAllowedRootsFromEnv().join('; ')} ` +
      `maxWaitMs=${MAX_WAIT_MS}`,
  );
  await runStdioServer(server);
}

// Only start the stdio loop when executed directly (not when imported by tests).
const isDirectRun =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
    } catch {
      return false;
    }
  })();

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[deepseek-ocr] fatal: ${errText(err)}`);
    process.exitCode = 1;
  });
}
