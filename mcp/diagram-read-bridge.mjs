// ---------------------------------------------------------------------------
// diagram-read MCP Bridge — local stdio server for structured diagram reading
// ---------------------------------------------------------------------------
// Design: docs/designs/diagram-read-mcp-design.md
// Tools: read_diagram / zoom_region / render_overlay / validate_circuit /
//        validate_geometry
//
// The bridge never puts image bytes into the MCP result: it writes artifacts
// (CROP PNG / overlay PNG / IR JSON) under .pueblo/diagram-read and returns
// text paths plus the IR object.

import { promises as fs } from 'fs';
import { createInterface } from 'readline';
import { basename, extname, isAbsolute, relative, resolve } from 'path';
import { pathToFileURL } from 'url';

import {
  DiagramReadError,
  buildDraftIr,
  extractJsonObject,
} from './diagram-read/ir.mjs';
import { createSharpImageEngine } from './diagram-read/imaging.mjs';
import {
  DEFAULT_ZOOM_PROMPT,
  JSON_REPAIR_PROMPT,
  buildObservationPrompt,
} from './diagram-read/prompts.mjs';
import {
  createVisionClient,
  resolveProvider,
} from './diagram-read/providers.mjs';
import { validateCircuit, validateGeometry } from './diagram-read/validate.mjs';

export const BRIDGE_PROTOCOL_VERSION = '2024-11-05';
export const BRIDGE_SERVER_NAME = 'diagram-read';
export const BRIDGE_VERSION = '0.1.0';

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_OUTPUT_DIR = resolve(process.cwd(), '.pueblo', 'diagram-read');

class ToolFailure extends Error {}

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function log(message) {
  console.error(`[diagram-read] ${message}`);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInsideRoot(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveAllowedRootsFromEnv(env = process.env) {
  const raw = env.DIAGRAM_READ_ALLOWED_ROOTS;
  if (typeof raw === 'string' && raw.trim() !== '') {
    return raw
      .split(process.platform === 'win32' ? ';' : ':')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => resolve(entry));
  }
  return [resolve(process.cwd())];
}

const TOOLS = [
  {
    name: 'read_diagram',
    description:
      'Structured reading of a circuit or geometry diagram. Preprocesses the image locally, asks the vision model for a strict JSON observation, normalises it into a Diagram IR v1 (normalised coordinates, evidence, unknowns), runs deterministic validators, writes an IR sidecar and an overlay PNG. M1 returns a draft IR including component terminals, wires and explicit junctions; nets/topology synthesis is M2.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Image path inside the allowed roots.',
        },
        kind: {
          type: 'string',
          enum: ['circuit', 'geometry'],
          description: 'Diagram kind (required, never guessed).',
        },
        focus: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
          description:
            'Optional normalised [x, y, w, h] region of the full image to analyse.',
        },
        provider: {
          type: 'string',
          enum: ['auto', 'zhipu', 'deepseek'],
          description: 'Vision provider (default auto by configured key).',
        },
        maxTokens: { type: 'integer', minimum: 256, maximum: 32768 },
        thinking: {
          type: 'boolean',
          description: 'Enable model thinking (default false).',
        },
        instructions: {
          type: 'string',
          description: 'Optional extra instruction appended to the prompt.',
        },
        overlay: {
          type: 'boolean',
          description: 'Render an overlay PNG (default true).',
        },
      },
      required: ['filePath', 'kind'],
    },
  },
  {
    name: 'zoom_region',
    description:
      'Crop + upscale (+ optional grayscale/sharpen) a region of an image, write the PNG to .pueblo/diagram-read, and optionally ask the vision model about just that crop. The main tool for small text and dense symbols.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        bbox: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
        },
        unit: {
          type: 'string',
          enum: ['normalized', 'pixel'],
          description: 'Default normalized.',
        },
        scale: {
          type: 'number',
          minimum: 1,
          maximum: 4,
          description: 'Default 2.',
        },
        grayscale: { type: 'boolean' },
        sharpen: { type: 'boolean' },
        padding: {
          type: 'number',
          minimum: 0,
          maximum: 0.2,
          description: 'Fractional padding around the bbox.',
        },
        describe: {
          type: 'boolean',
          description: 'Call the VLM on the crop and return its text.',
        },
        kind: { type: 'string', enum: ['circuit', 'geometry'] },
        prompt: { type: 'string' },
        provider: { type: 'string', enum: ['auto', 'zhipu', 'deepseek'] },
        maxTokens: { type: 'integer', minimum: 64, maximum: 32768 },
        thinking: { type: 'boolean' },
      },
      required: ['filePath', 'bbox'],
    },
  },
  {
    name: 'render_overlay',
    description:
      'Draw IR bboxes, component ids, points/segments/marks, net terminals and unknown regions onto the source image; returns the overlay PNG path. Read-only with respect to the IR.',
    inputSchema: {
      type: 'object',
      properties: {
        ir: { type: 'object', description: 'Inline Diagram IR v1.' },
        irPath: {
          type: 'string',
          description: 'Path to a saved IR JSON (use instead of ir).',
        },
        showUnknowns: { type: 'boolean', description: 'Default true.' },
      },
    },
  },
  {
    name: 'validate_circuit',
    description:
      'Deterministic circuit IR checks: duplicate ids, net references, terminal/multiple-net conflicts, voltage-source shorts, value/unit validity. Returns checks with pass/fail/unknown; never invents topology.',
    inputSchema: {
      type: 'object',
      properties: {
        ir: { type: 'object' },
        irPath: { type: 'string' },
      },
    },
  },
  {
    name: 'validate_geometry',
    description:
      'Deterministic geometry IR checks: references, zero-length segments, required evidence, perpendicular/parallel/equal-length/collinear/point-on-segment/concyclic/angle constraints.',
    inputSchema: {
      type: 'object',
      properties: {
        ir: { type: 'object' },
        irPath: { type: 'string' },
      },
    },
  },
];

function requireString(args, key) {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolFailure(`"${key}" must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(args, key, fallback) {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean')
    throw new ToolFailure(`"${key}" must be a boolean`);
  return value;
}

function optionalNumber(args, key, fallback) {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolFailure(`"${key}" must be a finite number`);
  }
  return value;
}

function parseBBoxInput(args, key) {
  const value = args[key];
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    value.some((n) => typeof n !== 'number' || !Number.isFinite(n))
  ) {
    throw new ToolFailure(
      `"${key}" must be [x, y, w, h] with four finite numbers`,
    );
  }
  if (value[2] <= 0 || value[3] <= 0)
    throw new ToolFailure(`"${key}" width/height must be positive`);
  return value;
}

function toNormalizedBBox(bbox, unit, meta) {
  if (unit === 'pixel') {
    if (!meta?.width || !meta?.height)
      throw new ToolFailure('pixel bbox requires readable image dimensions');
    const normalized = [
      bbox[0] / meta.width,
      bbox[1] / meta.height,
      bbox[2] / meta.width,
      bbox[3] / meta.height,
    ];
    if (
      normalized[0] < 0 ||
      normalized[1] < 0 ||
      normalized[0] + normalized[2] > 1.0001 ||
      normalized[1] + normalized[3] > 1.0001
    ) {
      throw new ToolFailure('pixel bbox lies outside the image');
    }
    return normalized;
  }
  if (
    bbox[0] < 0 ||
    bbox[1] < 0 ||
    bbox[0] + bbox[2] > 1.0001 ||
    bbox[1] + bbox[3] > 1.0001
  ) {
    throw new ToolFailure('normalized bbox must lie within [0, 1]');
  }
  return bbox;
}

function contentText(value) {
  return [
    {
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    },
  ];
}

function hashSuffix(text) {
  let h = 0;
  for (let i = 0; i < text.length; i += 1)
    h = (h * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16).padStart(8, '0').slice(0, 8);
}

/**
 * @param {object} options
 * @param {string[]} [options.allowedRoots]
 * @param {object} [options.imageEngine]
 * @param {{call: Function}} [options.vlm]
 */
export function createDiagramReadServer(options = {}) {
  const allowedRoots = (
    options.allowedRoots ?? resolveAllowedRootsFromEnv()
  ).map((root) => resolve(root));
  if (allowedRoots.length === 0) allowedRoots.push(resolve(process.cwd()));
  const outputDir = options.outputDir ?? DEFAULT_OUTPUT_DIR;
  const imageEngine =
    options.imageEngine ?? createSharpImageEngine({ outputDir });
  const vlm =
    options.vlm ?? createVisionClient({ env: options.env ?? process.env });

  function resolveFilePath(input) {
    const candidate = isAbsolute(input)
      ? resolve(input)
      : resolve(allowedRoots[0], input);
    const inside = allowedRoots.some((root) => isInsideRoot(root, candidate));
    if (!inside) {
      throw new ToolFailure(
        `path is outside allowed roots: ${input} (roots: ${allowedRoots.join('; ')})`,
      );
    }
    return candidate;
  }

  async function loadIr(args) {
    if (isPlainObject(args.ir)) return args.ir;
    if (typeof args.irPath === 'string' && args.irPath.trim() !== '') {
      const path = resolveFilePath(args.irPath.trim());
      let text;
      try {
        text = await fs.readFile(path, 'utf8');
      } catch (err) {
        throw new ToolFailure(`cannot read irPath: ${errText(err)}`);
      }
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new ToolFailure(`irPath is not valid JSON: ${errText(err)}`);
      }
    }
    throw new ToolFailure(
      'provide either "ir" (object) or "irPath" (JSON file)',
    );
  }

  async function writeIrSidecar(ir) {
    await fs.mkdir(outputDir, { recursive: true });
    const base = basename(
      ir.source?.path ?? 'diagram',
      extname(ir.source?.path ?? 'diagram'),
    );
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = resolve(
      outputDir,
      `${base}-${hashSuffix(ir.source?.sha256 ?? base)}-${stamp}.ir.json`,
    );
    await fs.writeFile(path, JSON.stringify(ir, null, 2), 'utf8');
    return path;
  }

  async function toolReadDiagram(args) {
    const filePath = resolveFilePath(requireString(args, 'filePath'));
    const kind = args.kind;
    if (kind !== 'circuit' && kind !== 'geometry') {
      throw new ToolFailure('"kind" must be "circuit" or "geometry"');
    }
    const provider = args.provider ?? 'auto';
    // Fail fast on a missing key before doing any image work (unless a test
    // client is injected).
    if (!options.vlm) resolveProvider(provider, options.env ?? process.env);
    const thinking = optionalBoolean(args, 'thinking', false);
    const maxTokens = optionalNumber(args, 'maxTokens', DEFAULT_MAX_TOKENS);
    const overlayWanted = optionalBoolean(args, 'overlay', true);
    const instructions =
      typeof args.instructions === 'string' ? args.instructions : '';

    const source = await imageEngine.metadata(filePath);
    const focus =
      args.focus === undefined ? null : parseBBoxInput(args, 'focus');
    if (focus) {
      if (
        focus[0] < 0 ||
        focus[1] < 0 ||
        focus[0] + focus[2] > 1.0001 ||
        focus[1] + focus[3] > 1.0001
      ) {
        throw new ToolFailure('"focus" must lie within [0, 1]');
      }
    }

    const region = focus
      ? {
          id: 'R0',
          x: focus[0],
          y: focus[1],
          w: focus[2],
          h: focus[3],
          cropPath: null,
        }
      : { id: 'R0', x: 0, y: 0, w: 1, h: 1, cropPath: null };

    let visionPath = source.path;
    if (focus) {
      const crop = await imageEngine.zoom({
        filePath: source.path,
        bbox: focus,
        scale: 2,
        grayscale: false,
        sharpen: true,
      });
      visionPath = crop.path;
      region.cropPath = crop.path;
    } else {
      const prepared = await imageEngine.prepareForVision({
        filePath: source.path,
        maxSide: 2048,
      });
      if (prepared.path !== source.path) {
        visionPath = prepared.path;
        region.cropPath = prepared.path;
      }
    }

    const prompt = buildObservationPrompt(kind, {
      focus,
      width: source.width,
      height: source.height,
      extra: instructions,
    });

    let answer;
    try {
      answer = await vlm.call({
        imagePath: visionPath,
        prompt,
        provider,
        maxTokens,
        thinking,
      });
    } catch (err) {
      if (err instanceof DiagramReadError) throw new ToolFailure(err.message);
      throw new ToolFailure(`vision call failed: ${errText(err)}`);
    }

    let parsed;
    let repaired = false;
    try {
      parsed = extractJsonObject(answer.text);
    } catch (firstError) {
      // JSON repair is text-only: the image is NOT sent again.
      let repairedAnswer;
      try {
        repairedAnswer = await vlm.call({
          prompt: `${JSON_REPAIR_PROMPT}\n\nPrevious answer:\n${answer.text}`,
          provider: answer.provider,
          maxTokens,
          thinking: false,
        });
        parsed = extractJsonObject(repairedAnswer.text);
        repaired = true;
      } catch {
        throw new ToolFailure(
          `model answer is not valid JSON and the repair retry failed: ${errText(firstError)}`,
        );
      }
    }

    const ir = buildDraftIr({
      kind,
      source: {
        path: source.path,
        width: source.width,
        height: source.height,
        sha256: source.sha256,
        mime: source.mime,
        sizeBytes: source.sizeBytes,
      },
      region,
      parsed,
      provider: answer.provider,
      model: answer.model,
      thinking,
    });

    const validation =
      kind === 'circuit' ? validateCircuit(ir) : validateGeometry(ir);
    ir.checks = validation.checks;

    let overlayPath = null;
    let overlayError = null;
    if (overlayWanted) {
      try {
        const overlay = await imageEngine.renderOverlay({
          ir,
          showUnknowns: true,
        });
        overlayPath = overlay.path;
      } catch (err) {
        overlayError = errText(err);
      }
    }

    const irPath = await writeIrSidecar(ir);
    return contentText({
      irPath,
      overlayPath,
      overlayError,
      repaired,
      validation: {
        ok: validation.ok,
        failCount: validation.contradictions.length,
        unknownCount: validation.checks.filter(
          (check) => check.status === 'unknown',
        ).length,
      },
      ir,
      note: 'M1 draft: components + terminals + observed wires/junctions, de-duplicated geometrically (see ir.topology for what was merged; nets are still empty until M2). Treat status="draft" as "needs human/overlay verification".',
    });
  }

  async function toolZoomRegion(args) {
    const filePath = resolveFilePath(requireString(args, 'filePath'));
    const meta = await imageEngine.metadata(filePath);
    const unit = args.unit === 'pixel' ? 'pixel' : 'normalized';
    const bbox = toNormalizedBBox(parseBBoxInput(args, 'bbox'), unit, meta);
    const scale = optionalNumber(args, 'scale', 2);
    if (scale < 1 || scale > 4)
      throw new ToolFailure('"scale" must be between 1 and 4');
    const padding = optionalNumber(args, 'padding', 0);
    if (padding < 0 || padding > 0.2)
      throw new ToolFailure('"padding" must be between 0 and 0.2');
    const grayscale = optionalBoolean(args, 'grayscale', false);
    const sharpen = optionalBoolean(args, 'sharpen', true);

    const crop = await imageEngine.zoom({
      filePath,
      bbox,
      scale,
      grayscale,
      sharpen,
      padding,
    });
    const result = {
      path: crop.path,
      width: crop.width,
      height: crop.height,
      bbox: crop.bbox ?? bbox,
      scale: crop.scale ?? scale,
      cached: !!crop.cached,
      source: {
        path: meta.path,
        width: meta.width,
        height: meta.height,
        sha256: meta.sha256,
      },
    };

    if (optionalBoolean(args, 'describe', false)) {
      const provider = args.provider ?? 'auto';
      const thinking = optionalBoolean(args, 'thinking', false);
      const maxTokens = optionalNumber(args, 'maxTokens', 2048);
      const prompt =
        typeof args.prompt === 'string' && args.prompt.trim() !== ''
          ? args.prompt
          : args.kind === 'circuit' || args.kind === 'geometry'
            ? buildObservationPrompt(args.kind, {
                focus: crop.bbox ?? bbox,
                width: meta.width,
                height: meta.height,
                extra:
                  'This is a zoomed crop; transcribe only what is visible.',
              })
            : DEFAULT_ZOOM_PROMPT;
      try {
        const answer = await vlm.call({
          imagePath: crop.path,
          prompt,
          provider,
          maxTokens,
          thinking,
        });
        result.text = answer.text;
        result.provider = answer.provider;
        result.model = answer.model;
        try {
          result.parsed = extractJsonObject(answer.text);
        } catch {
          // plain text answer is allowed for zoom_region
        }
      } catch (err) {
        throw new ToolFailure(`vision call failed: ${errText(err)}`);
      }
    }

    return contentText(result);
  }

  async function toolRenderOverlay(args) {
    const loadedIr = await loadIr(args);
    // An inline IR is model-controlled input: its source path must obey the
    // same allow-list as an explicit filePath.
    const ir =
      isPlainObject(loadedIr.source) && typeof loadedIr.source.path === 'string'
        ? {
            ...loadedIr,
            source: {
              ...loadedIr.source,
              path: resolveFilePath(loadedIr.source.path),
            },
          }
        : loadedIr;
    const showUnknowns = optionalBoolean(args, 'showUnknowns', true);
    try {
      const overlay = await imageEngine.renderOverlay({ ir, showUnknowns });
      return contentText({
        path: overlay.path,
        width: overlay.width,
        height: overlay.height,
        cached: !!overlay.cached,
      });
    } catch (err) {
      throw new ToolFailure(`overlay failed: ${errText(err)}`);
    }
  }

  async function toolValidate(args, validator, name) {
    const ir = await loadIr(args);
    const validation = validator(ir);
    return contentText({ validator: name, ...validation });
  }

  async function dispatchTool(name, args) {
    switch (name) {
      case 'read_diagram':
        return toolReadDiagram(args);
      case 'zoom_region':
        return toolZoomRegion(args);
      case 'render_overlay':
        return toolRenderOverlay(args);
      case 'validate_circuit':
        return toolValidate(args, validateCircuit, 'validate_circuit');
      case 'validate_geometry':
        return toolValidate(args, validateGeometry, 'validate_geometry');
      default:
        throw new ToolFailure(`unknown tool: ${name}`);
    }
  }

  let closed = false;

  return {
    async handleMessage(line) {
      if (closed) return null;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log(`ignoring non-JSON line: ${String(line).slice(0, 120)}`);
        return null;
      }
      if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;
      if (msg.id === undefined || msg.id === null) return null;

      const id = msg.id;
      const respond = (result) =>
        JSON.stringify({ jsonrpc: '2.0', id, result });
      const respondError = (code, message) =>
        JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });

      try {
        switch (msg.method) {
          case 'initialize':
            return respond({
              protocolVersion: BRIDGE_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: BRIDGE_SERVER_NAME, version: BRIDGE_VERSION },
            });
          case 'ping':
            return respond({});
          case 'tools/list':
            return respond({ tools: TOOLS });
          case 'tools/call': {
            const params = isPlainObject(msg.params) ? msg.params : {};
            const name = typeof params.name === 'string' ? params.name : '';
            const args = isPlainObject(params.arguments)
              ? params.arguments
              : {};
            try {
              const result = await dispatchTool(name, args);
              return respond({ content: result, isError: false });
            } catch (err) {
              if (err instanceof ToolFailure) {
                return respond({
                  content: contentText(`[${name}] ${err.message}`),
                  isError: true,
                });
              }
              log(`unexpected tool error (${name}): ${errText(err)}`);
              return respond({
                content: contentText(
                  `[${name}] internal error: ${errText(err)}`,
                ),
                isError: true,
              });
            }
          }
          default:
            return respondError(-32601, `Method not found: ${msg.method}`);
        }
      } catch (err) {
        log(`handler failure: ${errText(err)}`);
        return respondError(-32603, `Internal error: ${errText(err)}`);
      }
    },

    close() {
      closed = true;
    },
  };
}

function runStdioServer(server) {
  return new Promise((resolvePromise) => {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      void server
        .handleMessage(line)
        .then((out) => {
          if (out !== null) process.stdout.write(`${out}\n`);
        })
        .catch((err) => {
          log(`handler error: ${errText(err)}`);
        });
    });
    rl.on('close', () => {
      server.close();
      resolvePromise();
    });
  });
}

export async function main() {
  const server = createDiagramReadServer({});
  log(
    `ready — roots=${(process.env.DIAGRAM_READ_ALLOWED_ROOTS ?? process.cwd()).replace(/\n/g, ';')} output=${DEFAULT_OUTPUT_DIR}`,
  );
  await runStdioServer(server);
}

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
    log(`fatal: ${errText(err)}`);
    process.exitCode = 1;
  });
}
