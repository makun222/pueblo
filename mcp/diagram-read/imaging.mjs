// ---------------------------------------------------------------------------
// Diagram imaging — the only module that touches pixels
// ---------------------------------------------------------------------------
// sharp is the single native dependency. Everything here is injectable via
// `createSharpImageEngine`; bridge tests substitute a fake engine.

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { basename, extname, join, resolve } from 'path';
import sharp from 'sharp';
import { DiagramReadError } from './ir.mjs';

export const MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const MAX_INPUT_PIXELS = 40_000_000;
export const MAX_OUTPUT_SIDE = 4096;
export const DEFAULT_VISION_SIDE = 2048;

const MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
]);

export function mimeForPath(filePath) {
  return MIME_BY_EXT.get(extname(filePath).toLowerCase()) ?? null;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function fileHash(filePath) {
  const bytes = await fs.readFile(filePath);
  return { sha256: sha256(bytes), sizeBytes: bytes.byteLength };
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * @param {object} [options]
 * @param {string} [options.outputDir] artifact directory
 */
export function createSharpImageEngine(options = {}) {
  const outputDir =
    options.outputDir ?? resolve(process.cwd(), '.pueblo', 'diagram-read');
  const maxInputBytes = options.maxInputBytes ?? MAX_INPUT_BYTES;
  const maxInputPixels = options.maxInputPixels ?? MAX_INPUT_PIXELS;
  const maxOutputSide = options.maxOutputSide ?? MAX_OUTPUT_SIDE;

  async function metadata(filePath) {
    const stat = await fs.stat(filePath);
    if (!stat.isFile())
      throw new DiagramReadError('BAD_PATH', `not a file: ${filePath}`);
    if (stat.size > maxInputBytes) {
      throw new DiagramReadError(
        'IMAGE_TOO_LARGE',
        `image is ${stat.size} bytes; limit is ${maxInputBytes}`,
      );
    }
    const meta = await sharp(filePath).metadata();
    if (!meta.width || !meta.height) {
      throw new DiagramReadError(
        'BAD_IMAGE',
        `cannot read image dimensions: ${filePath}`,
      );
    }
    if (meta.width * meta.height > maxInputPixels) {
      throw new DiagramReadError(
        'IMAGE_TOO_MANY_PIXELS',
        `image is ${meta.width}x${meta.height}; limit is ${maxInputPixels} pixels`,
      );
    }
    // EXIF orientations 5-8 swap the displayed axes.
    const swapped =
      typeof meta.orientation === 'number' && meta.orientation >= 5;
    const hash = await fileHash(filePath);
    return {
      path: filePath,
      format: meta.format ?? extname(filePath).slice(1),
      width: swapped ? meta.height : meta.width,
      height: swapped ? meta.width : meta.height,
      rawWidth: meta.width,
      rawHeight: meta.height,
      orientation: meta.orientation ?? 1,
      sizeBytes: hash.sizeBytes,
      sha256: hash.sha256,
      mime: mimeForPath(filePath) ?? `image/${meta.format ?? 'png'}`,
    };
  }

  async function prepareForVision({ filePath, maxSide = DEFAULT_VISION_SIDE }) {
    const meta = await metadata(filePath);
    if (
      meta.width <= maxSide &&
      meta.height <= maxSide &&
      meta.sizeBytes < maxInputBytes
    ) {
      return {
        path: filePath,
        width: meta.width,
        height: meta.height,
        cached: true,
        source: meta,
      };
    }
    await ensureDir(outputDir);
    const key = sha256(`${meta.sha256}|vision|${maxSide}`).slice(0, 16);
    const out = join(
      outputDir,
      `${basename(filePath, extname(filePath))}-vision-${key}.png`,
    );
    try {
      await fs.access(out);
      const outMeta = await sharp(out).metadata();
      return {
        path: out,
        width: outMeta.width,
        height: outMeta.height,
        cached: true,
        source: meta,
      };
    } catch {
      // not cached
    }
    const info = await sharp(filePath)
      .rotate()
      .resize({
        width: maxSide,
        height: maxSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toFile(out);
    return {
      path: out,
      width: info.width,
      height: info.height,
      cached: false,
      source: meta,
    };
  }

  async function zoom({
    filePath,
    bbox,
    scale = 2,
    grayscale = false,
    sharpen = true,
    padding = 0,
  }) {
    const meta = await metadata(filePath);
    const pad = Math.min(0.2, Math.max(0, padding));
    const x = clamp01(bbox[0] - bbox[2] * pad);
    const y = clamp01(bbox[1] - bbox[3] * pad);
    const right = clamp01(bbox[0] + bbox[2] * (1 + pad));
    const bottom = clamp01(bbox[1] + bbox[3] * (1 + pad));
    const w = right - x;
    const h = bottom - y;
    if (!(w > 0) || !(h > 0)) {
      throw new DiagramReadError('BAD_BBOX', 'bbox is empty after clamping');
    }

    let outW = Math.round(w * meta.width * scale);
    let outH = Math.round(h * meta.height * scale);
    let effectiveScale = scale;
    if (Math.max(outW, outH) > maxOutputSide) {
      const factor = maxOutputSide / Math.max(outW, outH);
      outW = Math.max(1, Math.round(outW * factor));
      outH = Math.max(1, Math.round(outH * factor));
      effectiveScale = scale * factor;
    }

    await ensureDir(outputDir);
    const key = sha256(
      `${meta.sha256}|${x},${y},${w},${h}|${scale}|${grayscale}|${sharpen}|${pad}|${maxOutputSide}`,
    ).slice(0, 16);
    const out = join(
      outputDir,
      `${basename(filePath, extname(filePath))}-zoom-${key}.png`,
    );
    try {
      await fs.access(out);
      const cachedMeta = await sharp(out).metadata();
      return {
        path: out,
        width: cachedMeta.width,
        height: cachedMeta.height,
        cached: true,
        bbox: [x, y, w, h],
        scale: effectiveScale,
      };
    } catch {
      // not cached
    }

    let pipeline = sharp(filePath)
      .rotate()
      .extract({
        left: Math.min(meta.width - 1, Math.round(x * meta.width)),
        top: Math.min(meta.height - 1, Math.round(y * meta.height)),
        width: Math.max(
          1,
          Math.min(
            meta.width - Math.round(x * meta.width),
            Math.round(w * meta.width),
          ),
        ),
        height: Math.max(
          1,
          Math.min(
            meta.height - Math.round(y * meta.height),
            Math.round(h * meta.height),
          ),
        ),
      })
      .resize({ width: outW, height: outH, fit: 'fill', kernel: 'lanczos3' });

    if (grayscale)
      pipeline = pipeline.grayscale().normalise({ lower: 1, upper: 99 });
    if (sharpen) pipeline = pipeline.sharpen({ sigma: 1 });

    const info = await pipeline.png().toFile(out);
    return {
      path: out,
      width: info.width,
      height: info.height,
      cached: false,
      bbox: [x, y, w, h],
      scale: effectiveScale,
    };
  }

  async function renderOverlay({ ir, showUnknowns = true }) {
    const sourcePath = ir?.source?.path;
    if (typeof sourcePath !== 'string' || sourcePath === '') {
      throw new DiagramReadError(
        'BAD_IR',
        'ir.source.path is required for overlay rendering',
      );
    }
    const meta = await metadata(sourcePath);
    const width = meta.width;
    const height = meta.height;
    const px = (value, axis) =>
      Math.round(value * (axis === 'x' ? width : height));
    const rect = (bbox, stroke, dash, label, fill = 'none') => {
      const [x, y, w, h] = bbox.map((v, i) =>
        i % 2 === 0 ? px(v, 'x') : px(v, 'y'),
      );
      const text = label
        ? `<text x="${x + 3}" y="${Math.max(16, y - 4)}" font-family="monospace" font-size="18" fill="${stroke}" stroke="#fff" stroke-width="3" paint-order="stroke">${escapeXml(label)}</text>`
        : '';
      return `<rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" fill="${fill}" stroke="${stroke}" stroke-width="3"${dash ? ' stroke-dasharray="10 7"' : ''}/>${text}`;
    };
    const parts = [];

    for (const component of Array.isArray(ir.components) ? ir.components : []) {
      if (!Array.isArray(component.bbox)) continue;
      const color = component.type === 'unknown' ? '#d97706' : '#2563eb';
      parts.push(rect(component.bbox, color, false, component.id));
    }

    for (const point of Array.isArray(ir.points) ? ir.points : []) {
      if (!Array.isArray(point.point)) continue;
      const [cx, cy] = point.point;
      parts.push(
        `<circle cx="${px(cx, 'x')}" cy="${px(cy, 'y')}" r="7" fill="#7c3aed" stroke="#fff" stroke-width="2"/>`,
      );
      parts.push(
        `<text x="${px(cx, 'x') + 10}" y="${px(cy, 'y') - 8}" font-family="monospace" font-size="18" fill="#7c3aed" stroke="#fff" stroke-width="3" paint-order="stroke">${escapeXml(point.label ?? point.id)}</text>`,
      );
    }

    for (const wire of Array.isArray(ir.wires) ? ir.wires : []) {
      if (!Array.isArray(wire.from) || !Array.isArray(wire.to)) continue;
      parts.push(
        `<line x1="${px(wire.from[0], 'x')}" y1="${px(wire.from[1], 'y')}" x2="${px(wire.to[0], 'x')}" y2="${px(wire.to[1], 'y')}" stroke="#059669" stroke-width="3" opacity="0.8"/>`,
      );
    }

    for (const junction of Array.isArray(ir.junctions) ? ir.junctions : []) {
      if (!Array.isArray(junction.point)) continue;
      parts.push(
        `<circle cx="${px(junction.point[0], 'x')}" cy="${px(junction.point[1], 'y')}" r="6" fill="#b45309" stroke="#fff" stroke-width="2"/>`,
      );
    }

    for (const component of Array.isArray(ir.components) ? ir.components : []) {
      for (const terminal of Array.isArray(component.terminals)
        ? component.terminals
        : []) {
        if (!Array.isArray(terminal.point)) continue;
        parts.push(
          `<circle cx="${px(terminal.point[0], 'x')}" cy="${px(terminal.point[1], 'y')}" r="4" fill="#0ea5e9" stroke="#fff" stroke-width="1"/>`,
        );
      }
    }

    const pointById = new Map(
      (Array.isArray(ir.points) ? ir.points : []).map((point) => [
        point.id,
        point.point,
      ]),
    );
    for (const segment of Array.isArray(ir.segments) ? ir.segments : []) {
      const from = pointById.get(segment.from);
      const to = pointById.get(segment.to);
      if (!Array.isArray(from) || !Array.isArray(to)) continue;
      parts.push(
        `<line x1="${px(from[0], 'x')}" y1="${px(from[1], 'y')}" x2="${px(to[0], 'x')}" y2="${px(to[1], 'y')}" stroke="#ea580c" stroke-width="2" opacity="0.85"/>`,
      );
    }

    for (const mark of Array.isArray(ir.marks) ? ir.marks : []) {
      if (!Array.isArray(mark.at)) continue;
      const [cx, cy] = mark.at;
      parts.push(
        `<circle cx="${px(cx, 'x')}" cy="${px(cy, 'y')}" r="5" fill="#db2777"/>`,
      );
      parts.push(
        `<text x="${px(cx, 'x') + 8}" y="${px(cy, 'y') - 8}" font-family="monospace" font-size="16" fill="#db2777" stroke="#fff" stroke-width="3" paint-order="stroke">${escapeXml(mark.id)}:${escapeXml(mark.type)}</text>`,
      );
    }

    const terminalById = new Map();
    for (const component of Array.isArray(ir.components) ? ir.components : []) {
      for (const terminal of Array.isArray(component.terminals)
        ? component.terminals
        : []) {
        if (Array.isArray(terminal.point))
          terminalById.set(terminal.id, terminal.point);
      }
    }
    const netColors = ['#059669', '#0891b2', '#65a30d', '#0d9488'];
    (Array.isArray(ir.nets) ? ir.nets : []).forEach((net, index) => {
      const color = netColors[index % netColors.length];
      for (const terminalId of Array.isArray(net.terminals)
        ? net.terminals
        : []) {
        const point = terminalById.get(terminalId);
        if (!Array.isArray(point)) continue;
        parts.push(
          `<circle cx="${px(point[0], 'x')}" cy="${px(point[1], 'y')}" r="9" fill="${color}" stroke="#fff" stroke-width="2"/>`,
        );
      }
    });

    for (const crossing of Array.isArray(ir.crossings_not_connected)
      ? ir.crossings_not_connected
      : []) {
      if (!Array.isArray(crossing.point)) continue;
      const [cx, cy] = crossing.point;
      parts.push(
        `<line x1="${px(cx, 'x') - 8}" y1="${px(cy, 'y') - 8}" x2="${px(cx, 'x') + 8}" y2="${px(cy, 'y') + 8}" stroke="#111827" stroke-width="2"/>`,
        `<line x1="${px(cx, 'x') + 8}" y1="${px(cy, 'y') - 8}" x2="${px(cx, 'x') - 8}" y2="${px(cy, 'y') + 8}" stroke="#111827" stroke-width="2"/>`,
      );
    }

    if (showUnknowns) {
      for (const unknown of Array.isArray(ir.unknowns) ? ir.unknowns : []) {
        if (!Array.isArray(unknown.bbox)) continue;
        parts.push(rect(unknown.bbox, '#dc2626', true, '?'));
      }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join('')}</svg>`;
    await ensureDir(outputDir);
    const key = sha256(`${meta.sha256}|${JSON.stringify(parts)}`).slice(0, 16);
    const out = join(
      outputDir,
      `${basename(sourcePath, extname(sourcePath))}-overlay-${key}.png`,
    );
    try {
      await fs.access(out);
      return { path: out, width, height, cached: true };
    } catch {
      // not cached
    }

    const info = await sharp(sourcePath)
      .rotate()
      .resize({ width, height, fit: 'fill' })
      .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
      .png()
      .toFile(out);
    return { path: out, width: info.width, height: info.height, cached: false };
  }

  return {
    outputDir,
    metadata,
    prepareForVision,
    zoom,
    renderOverlay,
    ensureDir,
    fileHash,
  };
}
