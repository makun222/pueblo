// ---------------------------------------------------------------------------
// Diagram IR — model JSON extraction, normalisation, deterministic IDs
// ---------------------------------------------------------------------------
// Design: docs/designs/diagram-read-mcp-design.md
// Pure functions only: no I/O, no provider calls. Shared by the bridge and by
// the unit tests.

export const DIAGRAM_IR_SCHEMA = 'diagram-ir/v1';

export class DiagramReadError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'DiagramReadError';
    this.code = code;
    this.details = details;
  }
}

export const CIRCUIT_COMPONENT_TYPES = new Set([
  'resistor',
  'capacitor',
  'inductor',
  'battery',
  'dc_source',
  'ac_source',
  'lamp',
  'switch',
  'ammeter',
  'voltmeter',
  'galvanometer',
  'rheostat',
  'diode',
  'motor',
  'fuse',
  'unknown',
]);

export const GEOMETRY_MARK_TYPES = new Set([
  'right_angle',
  'equal_length',
  'parallel',
  'angle',
  'midpoint',
  'tangent',
  'circle_center',
]);

export const GEOMETRY_CONSTRAINT_TYPES = new Set([
  'perpendicular',
  'parallel',
  'equal_length',
  'collinear',
  'concyclic',
  'point_on_segment',
  'point_on_circle',
  'angle_value',
  'equal_angle',
]);

export const TERMINAL_ROLES = new Set([
  'positive',
  'negative',
  'passive',
  'unknown',
]);

export const VALUE_UNITS = new Set([
  'ohm',
  'kohm',
  'mohm',
  'farad',
  'uf',
  'nf',
  'pf',
  'henry',
  'mh',
  'volt',
  'ampere',
  'watt',
]);

const COMPONENT_PREFIX = {
  resistor: 'R',
  capacitor: 'C',
  inductor: 'L',
  battery: 'BAT',
  dc_source: 'SRC',
  ac_source: 'SRC',
  lamp: 'LAMP',
  switch: 'SW',
  ammeter: 'A',
  voltmeter: 'V',
  galvanometer: 'G',
  rheostat: 'RP',
  diode: 'D',
  motor: 'M',
  fuse: 'F',
  unknown: 'X',
};

const TYPE_ALIASES = new Map([
  ['resistance', 'resistor'],
  ['cell', 'battery'],
  ['battery_source', 'battery'],
  ['bulb', 'lamp'],
  ['light_bulb', 'lamp'],
  ['source', 'dc_source'],
  ['voltage_source', 'dc_source'],
  ['current_source', 'dc_source'],
  ['variable_resistor', 'rheostat'],
  ['potentiometer', 'rheostat'],
]);

const UNIT_ALIASES = new Map([
  ['ω', 'ohm'],
  ['ohm', 'ohm'],
  ['ohms', 'ohm'],
  ['kω', 'kohm'],
  ['kohm', 'kohm'],
  ['mω', 'mohm'],
  ['mohm', 'mohm'],
  ['f', 'farad'],
  ['farad', 'farad'],
  ['μf', 'uf'],
  ['µf', 'uf'],
  ['uf', 'uf'],
  ['nf', 'nf'],
  ['pf', 'pf'],
  ['h', 'henry'],
  ['henry', 'henry'],
  ['mh', 'mh'],
  ['v', 'volt'],
  ['volt', 'volt'],
  ['a', 'ampere'],
  ['ampere', 'ampere'],
  ['w', 'watt'],
  ['watt', 'watt'],
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value, digits = 5) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sanitizeId(value, fallback) {
  const text = asString(value);
  if (text === '') return fallback;
  return text.replace(/[^A-Za-z0-9_.+-]/g, '_').slice(0, 32) || fallback;
}

/**
 * Extract one JSON object from a model answer. Accepts a bare object, a
 * ```json fenced block, or prose with an embedded object. Never "repairs"
 * malformed JSON — the caller decides whether to retry.
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') {
    throw new DiagramReadError('JSON_PARSE', 'model answer is not text');
  }
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  const candidates = fenced ? [fenced[1].trim(), trimmed] : [trimmed];

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // try the next candidate
    }
  }

  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  throw new DiagramReadError(
    'JSON_PARSE',
    'model answer contains no parseable JSON object',
    {
      textLength: trimmed.length,
    },
  );
}

/** Convert a raw bbox to normalised [x, y, w, h]; null when unusable. */
export function normalizeBBox(
  raw,
  { width, height, unit = 'normalized' } = {},
) {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map(finiteNumber);
  if (nums.some((n) => n === null)) return null;

  let [x, y, w, h] = nums;
  if (unit === 'pixel') {
    if (!(width > 0) || !(height > 0)) return null;
    x /= width;
    y /= height;
    w /= width;
    h /= height;
  }
  if (!(w > 0) || !(h > 0)) return null;

  // Reject grossly out-of-frame boxes: >20% of the box outside the image.
  const outsideX = Math.max(0, -x) + Math.max(0, x + w - 1);
  const outsideY = Math.max(0, -y) + Math.max(0, y + h - 1);
  if (outsideX > w * 0.2 || outsideY > h * 0.2) return null;

  const left = clamp(x, 0, 1);
  const top = clamp(y, 0, 1);
  const right = clamp(x + w, left, 1);
  const bottom = clamp(y + h, top, 1);
  if (!(right > left) || !(bottom > top)) return null;
  return [round(left), round(top), round(right - left), round(bottom - top)];
}

export function normalizePoint(
  raw,
  { width, height, unit = 'normalized' } = {},
) {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const nums = raw.map(finiteNumber);
  if (nums.some((n) => n === null)) return null;
  let [x, y] = nums;
  if (unit === 'pixel') {
    if (!(width > 0) || !(height > 0)) return null;
    x /= width;
    y /= height;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < -0.2 || x > 1.2 || y < -0.2 || y > 1.2) return null;
  return [round(clamp(x, 0, 1)), round(clamp(y, 0, 1))];
}

function mapLocalBBox(bbox, region) {
  return [
    round(region.x + bbox[0] * region.w),
    round(region.y + bbox[1] * region.h),
    round(bbox[2] * region.w),
    round(bbox[3] * region.h),
  ];
}

function mapLocalPoint(point, region) {
  return [
    round(region.x + point[0] * region.w),
    round(region.y + point[1] * region.h),
  ];
}

export function normalizeComponentType(raw) {
  const text = asString(raw)
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (text === '') return 'unknown';
  if (CIRCUIT_COMPONENT_TYPES.has(text)) return text;
  return TYPE_ALIASES.get(text) ?? 'unknown';
}

export function normalizeUnit(raw) {
  const text = asString(raw).toLowerCase();
  if (text === '') return null;
  return UNIT_ALIASES.get(text) ?? null;
}

/**
 * Parse a printed value ("10 Ω", "2kΩ", "100μF", "1.5 V").
 * Returns { raw, value, unit }; value/unit are null when unparseable, so the
 * validator can report `unknown` instead of inventing a number.
 */
export function parseComponentValue(raw) {
  if (isPlainObject(raw)) {
    const rawText = asString(raw.raw ?? raw.text ?? raw.label);
    const value = finiteNumber(raw.value);
    const unit = normalizeUnit(raw.unit);
    return { raw: rawText, value, unit };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { raw: String(raw), value: raw, unit: null };
  }
  const text = asString(raw);
  if (text === '') return { raw: '', value: null, unit: null };

  const match = text.match(
    /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(m?[Ωω]|[kKmM]?[Ωω]|[μµnp]?F|[mM]?H|[mMkK]?[VAW]|ohm|ohms|farad|henry|volt|ampere|watt)?$/,
  );
  if (!match) return { raw: text, value: null, unit: null };
  const value = finiteNumber(match[1]);
  const unit = normalizeUnit(match[2] ?? '');
  return { raw: text, value, unit };
}

function normalizeOrientation(raw) {
  const text = asString(raw).toLowerCase();
  if (text === 'horizontal' || text === 'vertical') return text;
  return 'unknown';
}

function normalizeTerminalRole(raw) {
  const text = asString(raw).toLowerCase();
  return TERMINAL_ROLES.has(text) ? text : 'unknown';
}

function normalizeConfidence(raw) {
  const n = finiteNumber(raw);
  if (n === null) return null;
  return round(clamp(n, 0, 1), 2);
}

function normalizeUnknowns(list, region) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const reason = asString(item.reason ?? item.note ?? item.description);
    if (reason === '') continue;
    const bbox = normalizeBBox(item.bbox, { unit: 'normalized' });
    out.push({
      reason,
      bbox: bbox ? mapLocalBBox(bbox, region) : null,
      question: asString(item.question) || null,
      regionId: region.id,
    });
  }
  return out;
}

function dedupeBoxes(boxes) {
  const kept = [];
  for (const box of boxes) {
    const duplicate = kept.some((existing) => {
      const ix = Math.max(
        0,
        Math.min(existing[0] + existing[2], box[0] + box[2]) -
          Math.max(existing[0], box[0]),
      );
      const iy = Math.max(
        0,
        Math.min(existing[1] + existing[3], box[1] + box[3]) -
          Math.max(existing[1], box[1]),
      );
      const inter = ix * iy;
      const union = existing[2] * existing[3] + box[2] * box[3] - inter;
      return union > 0 && inter / union > 0.5;
    });
    if (!duplicate) kept.push(box);
  }
  return kept;
}

function buildCircuit(parsed, ir, region) {
  const counters = new Map();
  const usedIds = new Set();
  const rawComponents = Array.isArray(parsed.components)
    ? parsed.components
    : [];
  const seenBBoxes = [];

  for (const item of rawComponents) {
    if (!isPlainObject(item)) continue;
    const type = normalizeComponentType(item.type ?? item.kind);
    const bbox = normalizeBBox(item.bbox, { unit: 'normalized' });
    if (!bbox) {
      const reason =
        type === 'unknown'
          ? 'unrecognised component symbol'
          : `component ${type} has no usable bbox`;
      ir.unknowns.push({
        reason,
        bbox: null,
        question: 'What is this component and where exactly is it?',
        regionId: region.id,
      });
      continue;
    }
    if (dedupeBoxes([...seenBBoxes, bbox]).length === seenBBoxes.length)
      continue;
    seenBBoxes.push(bbox);

    const count = (counters.get(type) ?? 0) + 1;
    counters.set(type, count);
    const prefix = COMPONENT_PREFIX[type] ?? 'X';
    const label = asString(item.label);
    const baseId = sanitizeId(label, `${prefix}${count}`);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) id = `${baseId}_${suffix++}`;
    usedIds.add(id);

    const terminals = [];
    if (Array.isArray(item.terminals)) {
      item.terminals.forEach((terminal, index) => {
        if (!isPlainObject(terminal)) return;
        const point = normalizePoint(terminal.point, { unit: 'normalized' });
        if (!point) return;
        terminals.push({
          id: `${id}.${index + 1}`,
          point: mapLocalPoint(point, region),
          role: normalizeTerminalRole(terminal.role),
        });
      });
    }

    ir.components.push({
      id,
      type,
      label: label || null,
      value: parseComponentValue(item.value),
      bbox: mapLocalBBox(bbox, region),
      orientation: normalizeOrientation(item.orientation),
      terminals,
      confidence: normalizeConfidence(item.confidence),
      evidence: { regionId: region.id },
    });
  }

  // Wires are straight conductor runs in page space. "from"/"to" are points,
  // not ids: M2 pixel segments and model observations must share one space.
  const rawWires = Array.isArray(parsed.wires) ? parsed.wires : [];
  const wireIds = new Set();
  for (const item of rawWires) {
    if (!isPlainObject(item)) continue;
    const from = normalizePoint(item.from ?? item.a ?? item.start, {
      unit: 'normalized',
    });
    const to = normalizePoint(item.to ?? item.b ?? item.end, {
      unit: 'normalized',
    });
    if (!from || !to) continue;
    if (Math.hypot(from[0] - to[0], from[1] - to[1]) < 1e-4) continue;
    let id = sanitizeId(item.id, `W${ir.wires.length + 1}`);
    while (wireIds.has(id)) id = `${id}_`;
    wireIds.add(id);
    ir.wires.push({
      id,
      from: mapLocalPoint(from, region),
      to: mapLocalPoint(to, region),
      note: asString(item.note) || null,
    });
  }

  const rawJunctions = Array.isArray(parsed.junctions) ? parsed.junctions : [];
  const junctionIds = new Set();
  for (const item of rawJunctions) {
    if (!isPlainObject(item)) continue;
    const point = normalizePoint(item.point ?? item.at, { unit: 'normalized' });
    if (!point) continue;
    let id = sanitizeId(item.id, `J${ir.junctions.length + 1}`);
    while (junctionIds.has(id)) id = `${id}_`;
    junctionIds.add(id);
    ir.junctions.push({ id, point: mapLocalPoint(point, region) });
  }

  if (Array.isArray(parsed.crossings_not_connected)) {
    for (const item of parsed.crossings_not_connected) {
      if (!isPlainObject(item)) continue;
      const point = normalizePoint(item.point ?? item.at, {
        unit: 'normalized',
      });
      if (!point) continue;
      ir.crossings_not_connected.push({
        point: mapLocalPoint(point, region),
        note: asString(item.note) || null,
      });
    }
  }

  // Back-compat: models sometimes emit a top-level "terminals" list instead of
  // attaching terminals to components. Attach only when exactly one component
  // bbox contains the point; otherwise keep it as a bare point (no invented link).
  if (Array.isArray(parsed.terminals)) {
    parsed.terminals.filter(isPlainObject).forEach((terminal, index) => {
      const local = normalizePoint(terminal.point, { unit: 'normalized' });
      if (!local) return;
      const page = mapLocalPoint(local, region);
      const owners = ir.components.filter((component) => {
        const box = component.bbox;
        if (!Array.isArray(box) || box.length !== 4) return false;
        return (
          page[0] >= box[0] &&
          page[0] <= box[0] + box[2] &&
          page[1] >= box[1] &&
          page[1] <= box[1] + box[3]
        );
      });
      if (owners.length === 1) {
        const owner = owners[0];
        let n = owner.terminals.length + 1;
        while (owner.terminals.some((t) => t.id === `${owner.id}.T${n}`))
          n += 1;
        owner.terminals.push({
          id: `${owner.id}.T${n}`,
          point: page,
          role: normalizeTerminalRole(terminal.role),
        });
        return;
      }
      ir.points.push({
        id: sanitizeId(terminal.id, `T${index + 1}`),
        label: asString(terminal.label) || null,
        point: page,
      });
    });
  }
}

function buildGeometry(parsed, ir, region) {
  const pointIds = new Set();
  const rawPoints = Array.isArray(parsed.points) ? parsed.points : [];

  rawPoints.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const point = normalizePoint(item.point ?? item.at, { unit: 'normalized' });
    if (!point) return;
    let id = sanitizeId(item.id ?? item.label, `P${index + 1}`);
    while (pointIds.has(id)) id = `${id}_`;
    pointIds.add(id);
    ir.points.push({
      id,
      label: asString(item.label) || id,
      point: mapLocalPoint(point, region),
    });
  });

  const segmentIds = new Set();
  const rawSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
  rawSegments.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const from = asString(item.from ?? item.a ?? item.start);
    const to = asString(item.to ?? item.b ?? item.end);
    if (from === '' || to === '') return;
    let id = sanitizeId(item.id ?? item.label, `S${index + 1}`);
    while (segmentIds.has(id)) id = `${id}_`;
    segmentIds.add(id);
    ir.segments.push({ id, from, to, label: asString(item.label) || null });
  });

  const rawMarks = Array.isArray(parsed.marks) ? parsed.marks : [];
  rawMarks.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const type = asString(item.type).toLowerCase();
    if (!GEOMETRY_MARK_TYPES.has(type)) {
      ir.unknowns.push({
        reason: `unrecognised geometry mark: ${type || '(empty)'}`,
        bbox: null,
        question: 'What does this mark mean?',
        regionId: region.id,
      });
      return;
    }
    const at = normalizePoint(item.at ?? item.point, { unit: 'normalized' });
    ir.marks.push({
      id: sanitizeId(item.id, `M${index + 1}`),
      type,
      at: at ? mapLocalPoint(at, region) : null,
      subjects: Array.isArray(item.subjects)
        ? item.subjects.map((s) => asString(s)).filter(Boolean)
        : [],
      evidence: { kind: 'visible_mark', regionId: region.id },
    });
  });

  const angleMarkById = new Map();
  for (const mark of ir.marks) {
    if (mark.type === 'angle') angleMarkById.set(mark.id, mark);
  }

  const rawConstraints = Array.isArray(parsed.constraints)
    ? parsed.constraints
    : [];
  for (const item of rawConstraints) {
    if (!isPlainObject(item)) continue;
    const type = asString(item.type).toLowerCase();
    if (!GEOMETRY_CONSTRAINT_TYPES.has(type)) {
      ir.unknowns.push({
        reason: `unrecognised geometry constraint: ${type || '(empty)'}`,
        bbox: null,
        question: 'Which visible mark states this constraint?',
        regionId: region.id,
      });
      continue;
    }
    const evidence = isPlainObject(item.evidence)
      ? {
          kind: asString(item.evidence.kind) || 'visible_mark',
          markId: asString(item.evidence.markId) || null,
          text: asString(item.evidence.text) || null,
          regionId: region.id,
        }
      : undefined;
    // Angle constraints are about angles, and a mark names one: "M1" -> its two
    // segments. Expanding here keeps the validator's subject vocabulary to
    // segments and preserves the two-segments-per-angle order.
    const rawSubjects = Array.isArray(item.subjects)
      ? item.subjects.map((s) => asString(s)).filter(Boolean)
      : [];
    const subjects = [];
    for (const subject of rawSubjects) {
      const mark = angleMarkById.get(subject);
      if (
        (type === 'angle_value' || type === 'equal_angle') &&
        mark &&
        mark.subjects.length === 2
      ) {
        subjects.push(...mark.subjects);
      } else {
        subjects.push(subject);
      }
    }
    ir.constraints.push({
      type,
      subjects,
      value: finiteNumber(item.value),
      evidence,
    });
  }
}

// ---------------------------------------------------------------------------
// Topology normalisation (M1.5) — geometry only, no net synthesis
// ---------------------------------------------------------------------------
// The model emits wires/junctions/terminals as independent observations, so the
// same electrical node can appear as several points a few percent apart (and
// the same wire can be reported twice). M2 cannot cluster that reliably, so the
// IR is collapsed here with one explicit rule: never invent a connection, only
// merge observations that already claim the same point.

// Radii are derived from the diagram's own extent, because coordinates are
// normalised by the *page*, not by the drawing: the same 1 px jitter is 0.005 on
// a full-page circuit and 0.0005 on a small one.
//
// Measured on the three captured t3 passes (docs/designs/diagram-read-baseline.md):
//   duplicate-observation jitter   p50 ~0 / p90 0.017–0.033 page units
//   smallest genuine node spacing   0.0200 page units  (== 0.056 x bbox diagonal)
//   smallest component dimension    0.0250 page units
// The jitter tail overlaps genuine spacing, so the snap radius is deliberately
// below it and the normaliser refuses any snap that would fold a wire or collapse
// two terminals of one symbol. Missing a merge leaves a floating end (reported as
// `unknown`); a wrong merge silently invents a connection. Prefer the former.
// Two different questions, two different radii:
//   snap   — "are these observations the same physical node?" (moves coordinates)
//   dedupe — "is this drawable already covered by a longer one?" (drops a drawable)
// P0-0 decision (measured, not guessed): the observed nearest-neighbour
// distances in the S1 samples are *not* jitter. Replaying the final S1 sample
// yields 28 clusters for 92 observations, and the cluster centres sit on a
// 0.025 grid (e.g. 0.525/0.550, 0.735/0.776) where every point is a real pin or
// junction. A 0.03 radius collapses that grid (42 -> 18 clusters) and would
// invent connections; the 0.017–0.033 "jitter" tail in `_tol_probe.mjs` is the
// genuine spacing of neighbouring nodes.
//
// Therefore snapping stays below half the smallest genuine spacing we have
// measured (0.020), and unmerged near-misses are reported as `unknown` instead
// of being fused. Containment may be slightly looser because it never moves a
// coordinate.
export const TOPOLOGY_SNAP_FLOOR = 0.006;
export const TOPOLOGY_SNAP_RATIO = 0.02;
export const TOPOLOGY_SNAP_CAP = 0.01;
export const TOPOLOGY_DEDUPE_FLOOR = 0.002;
export const TOPOLOGY_DEDUPE_RATIO = 0.01;
export const TOPOLOGY_DEDUPE_CAP = 0.008;

/** Extent of the observed circuit geometry (bbox diagonal), 0 when unknown. */
export function circuitExtent(wires, junctions, components) {
  const xs = [];
  const ys = [];
  const add = (point) => {
    if (
      !Array.isArray(point) ||
      !Number.isFinite(point[0]) ||
      !Number.isFinite(point[1])
    )
      return;
    xs.push(point[0]);
    ys.push(point[1]);
  };
  for (const wire of wires ?? []) {
    add(wire.from);
    add(wire.to);
  }
  for (const junction of junctions ?? []) add(junction.point);
  for (const component of components ?? []) {
    for (const terminal of component.terminals ?? []) add(terminal.point);
  }
  if (xs.length < 2) return 0;
  return Math.hypot(
    Math.max(...xs) - Math.min(...xs),
    Math.max(...ys) - Math.min(...ys),
  );
}

/** Merge radius in normalised page units for one circuit IR. */
export function resolveTopologyTolerances(ir) {
  const extent = circuitExtent(ir?.wires, ir?.junctions, ir?.components);
  const scale = (floor, ratio, cap) =>
    extent > 0 ? Math.min(cap, Math.max(floor, ratio * extent)) : floor;
  return {
    extent,
    snapTolerance: scale(
      TOPOLOGY_SNAP_FLOOR,
      TOPOLOGY_SNAP_RATIO,
      TOPOLOGY_SNAP_CAP,
    ),
    dedupeTolerance: scale(
      TOPOLOGY_DEDUPE_FLOOR,
      TOPOLOGY_DEDUPE_RATIO,
      TOPOLOGY_DEDUPE_CAP,
    ),
  };
}

const TOPOLOGY_EPS = 1e-9;

function pointKey(point) {
  return `${round(point[0], 4)},${round(point[1], 4)}`;
}

function meanPoint(points) {
  const [sx, sy] = points.reduce(
    (acc, point) => [acc[0] + point[0], acc[1] + point[1]],
    [0, 0],
  );
  return [round(sx / points.length), round(sy / points.length)];
}

function segmentPointDistance(a, b, point) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const lengthSq = vx * vx + vy * vy;
  if (lengthSq < TOPOLOGY_EPS)
    return Math.hypot(point[0] - a[0], point[1] - a[1]);
  const t = Math.max(
    0,
    Math.min(1, ((point[0] - a[0]) * vx + (point[1] - a[1]) * vy) / lengthSq),
  );
  return Math.hypot(point[0] - (a[0] + t * vx), point[1] - (a[1] + t * vy));
}

function wireLength(wire) {
  return Math.hypot(wire.to[0] - wire.from[0], wire.to[1] - wire.from[1]);
}

/** True when `inner` lies entirely on `outer` within `tolerance`. */
function wireContainedIn(inner, outer, tolerance) {
  return (
    segmentPointDistance(outer.from, outer.to, inner.from) <= tolerance &&
    segmentPointDistance(outer.from, outer.to, inner.to) <= tolerance
  );
}

/**
 * Greedy centroid clustering of observation points. Deterministic: entries are
 * processed in IR order, and a point joins the nearest cluster whose current
 * centroid is within `tolerance`.
 *
 * Complete linkage: the point must also be within `tolerance` of the cluster's
 * anchor (its first member). A centroid drifts towards every new member, so
 * centroid-only matching lets a 0.01 radius chain three points 0.009 apart into
 * one cluster — exactly how two genuinely distinct nodes get fused.
 */
function clusterPoints(entries, tolerance) {
  const clusters = [];
  for (const entry of entries) {
    let best = null;
    let bestDistance = Infinity;
    for (const cluster of clusters) {
      const d = Math.hypot(
        cluster.centroid[0] - entry.point[0],
        cluster.centroid[1] - entry.point[1],
      );
      if (d > tolerance || d >= bestDistance) continue;
      const fromAnchor = Math.hypot(
        cluster.anchor[0] - entry.point[0],
        cluster.anchor[1] - entry.point[1],
      );
      if (fromAnchor > tolerance) continue;
      best = cluster;
      bestDistance = d;
    }
    if (best) {
      best.members.push(entry);
      best.centroid = meanPoint(best.members.map((member) => member.point));
    } else {
      clusters.push({
        id: `C${clusters.length + 1}`,
        anchor: [...entry.point],
        centroid: [...entry.point],
        members: [entry],
      });
    }
  }
  return clusters;
}

/** Two pins of the same symbol must never become one node. */
function collapsesSameComponentTerminals(members) {
  const seen = new Set();
  for (const member of members) {
    if (member.kind !== 'terminal' || !member.componentId) continue;
    if (seen.has(member.componentId)) return true;
    seen.add(member.componentId);
  }
  return false;
}

/**
 * Reject a snap that would fold a wire into a stub. A wire that was already
 * shorter than `minLength` is left alone: it carries no direction either way,
 * and rejecting every snap near it would keep real jitter unmerged.
 */
function wouldFoldWire(member, target, minLength) {
  if (member.kind !== 'wire') return false;
  const other = member.key === 'from' ? member.owner.to : member.owner.from;
  if (!Array.isArray(other)) return false;
  const before = Math.hypot(
    other[0] - member.point[0],
    other[1] - member.point[1],
  );
  if (before <= minLength) return false;
  const after = Math.hypot(other[0] - target[0], other[1] - target[1]);
  return after <= minLength;
}

/**
 * Collapse duplicate observations in a circuit IR, in place:
 *   1. cluster wire ends + junction dots + component terminals within
 *      `snapTolerance` and snap every member to the cluster centroid — but only
 *      when the snap cannot invent geometry (see the two guards below);
 *   2. merge junctions that now share a point (first id wins, ids land in
 *      `mergedFrom`);
 *   3. drop wires with identical endpoints, and wires fully contained in a
 *      longer observed wire within `dedupeTolerance` (the longer one absorbs them).
 *
 * Guards. A snap is refused when it would (a) collapse two terminals of the same
 * component, or (b) fold a real wire into a stub shorter than `2 x snapTolerance`.
 * Refusals are counted and listed on `ir.topology` next to every accepted merge,
 * because a missed merge leaves a floating end (reported as `unknown`), whereas a
 * wrong merge silently invents a connection.
 *
 * `tolerance` is a legacy alias that sets both radii.
 */
export function normalizeCircuitTopology(
  ir,
  { snapTolerance, dedupeTolerance, tolerance } = {},
) {
  if (!isPlainObject(ir) || ir.kind !== 'circuit') return ir;
  const wires = Array.isArray(ir.wires) ? ir.wires : [];
  const junctions = Array.isArray(ir.junctions) ? ir.junctions : [];
  const components = Array.isArray(ir.components) ? ir.components : [];
  const resolved = resolveTopologyTolerances(ir);
  const snapRadius = snapTolerance ?? tolerance ?? resolved.snapTolerance;
  const dedupeRadius = dedupeTolerance ?? tolerance ?? resolved.dedupeTolerance;
  const minWireLength = 2 * snapRadius;

  const entries = [];
  for (const wire of wires) {
    if (!Array.isArray(wire.from) || !Array.isArray(wire.to)) continue;
    entries.push(
      { point: wire.from, owner: wire, key: 'from', kind: 'wire' },
      { point: wire.to, owner: wire, key: 'to', kind: 'wire' },
    );
  }
  for (const junction of junctions) {
    if (!Array.isArray(junction.point)) continue;
    entries.push({
      point: junction.point,
      owner: junction,
      key: 'point',
      kind: 'junction',
    });
  }
  for (const component of components) {
    if (!Array.isArray(component.terminals)) continue;
    for (const terminal of component.terminals) {
      if (!Array.isArray(terminal.point)) continue;
      entries.push({
        point: terminal.point,
        owner: terminal,
        key: 'point',
        kind: 'terminal',
        componentId: component.id,
      });
    }
  }

  const clusters = clusterPoints(entries, snapRadius);
  let snappedPoints = 0;
  let rejectedSnaps = 0;
  const merges = [];
  for (const cluster of clusters) {
    if (cluster.members.length < 2) continue;
    const count = (kind) =>
      cluster.members.filter((member) => member.kind === kind).length;
    const candidate = {
      id: cluster.id,
      point: cluster.centroid,
      observations: cluster.members.length,
      wires: count('wire'),
      junctions: count('junction'),
      terminals: count('terminal'),
    };

    if (collapsesSameComponentTerminals(cluster.members)) {
      merges.push({
        ...candidate,
        snapped: 0,
        rejected: ['same_component_terminals'],
      });
      rejectedSnaps += cluster.members.length - 1;
      continue;
    }

    let snapped = 0;
    const rejected = [];
    for (const member of cluster.members) {
      if (
        member.point[0] === cluster.centroid[0] &&
        member.point[1] === cluster.centroid[1]
      )
        continue;
      if (wouldFoldWire(member, cluster.centroid, minWireLength)) {
        if (!rejected.includes('would_fold_wire'))
          rejected.push('would_fold_wire');
        rejectedSnaps += 1;
        continue;
      }
      member.owner[member.key] = [...cluster.centroid];
      snappedPoints += 1;
      snapped += 1;
    }
    merges.push({ ...candidate, snapped, rejected });
  }

  // Junctions that snapped onto the same point are one dot.
  const junctionByPoint = new Map();
  const keptJunctions = [];
  let mergedJunctions = 0;
  for (const junction of junctions) {
    if (!Array.isArray(junction.point)) {
      keptJunctions.push(junction);
      continue;
    }
    const key = pointKey(junction.point);
    const existing = junctionByPoint.get(key);
    if (existing) {
      existing.mergedFrom = [...(existing.mergedFrom ?? []), junction.id];
      mergedJunctions += 1;
    } else {
      junctionByPoint.set(key, junction);
      keptJunctions.push(junction);
    }
  }
  ir.junctions = keptJunctions;

  // Identical wires first (cheap, exact), then containment on the longer wire.
  const wireByEnds = new Map();
  const keptWires = [];
  let mergedWires = 0;
  for (const wire of wires) {
    if (!Array.isArray(wire.from) || !Array.isArray(wire.to)) {
      keptWires.push(wire);
      continue;
    }
    const key = [pointKey(wire.from), pointKey(wire.to)].sort().join('|');
    const existing = wireByEnds.get(key);
    if (existing) {
      existing.mergedFrom = [...(existing.mergedFrom ?? []), wire.id];
      mergedWires += 1;
    } else {
      wireByEnds.set(key, wire);
      keptWires.push(wire);
    }
  }
  for (const outer of keptWires) {
    if (!Array.isArray(outer.from) || !Array.isArray(outer.to)) continue;
    const absorbed = [];
    for (const inner of keptWires) {
      if (inner === outer || inner.absorbedBy) continue;
      if (!Array.isArray(inner.from) || !Array.isArray(inner.to)) continue;
      if (wireLength(inner) >= wireLength(outer) - TOPOLOGY_EPS) continue;
      if (!wireContainedIn(inner, outer, dedupeRadius)) continue;
      inner.absorbedBy = outer.id;
      absorbed.push(inner.id);
    }
    if (absorbed.length > 0) {
      outer.mergedFrom = [...(outer.mergedFrom ?? []), ...absorbed];
      mergedWires += absorbed.length;
    }
  }
  // Snapping can collapse a short stub onto one point; such a wire carries no
  // direction and would only add a self-loop to M2.
  ir.wires = [];
  for (const wire of keptWires) {
    if (wire.absorbedBy) continue;
    if (wireLength(wire) <= TOPOLOGY_EPS) {
      mergedWires += 1;
      continue;
    }
    ir.wires.push(wire);
  }

  if (entries.length > 0) {
    ir.topology = {
      snapTolerance: snapRadius,
      dedupeTolerance: dedupeRadius,
      minWireLength,
      extent: circuitExtent(wires, junctions, components),
      snappedPoints,
      rejectedSnaps,
      mergedJunctions,
      mergedWires,
      nodeCandidates: merges,
    };
  }
  return ir;
}

/**
 * Build a draft IR from one region's model JSON. Local coordinates are mapped
 * into whole-image normalised coordinates via `region`.
 */
export function buildDraftIr({
  kind,
  source,
  region,
  parsed,
  provider,
  model,
  thinking = false,
  createdAt = new Date().toISOString(),
}) {
  if (kind !== 'circuit' && kind !== 'geometry') {
    throw new DiagramReadError('BAD_KIND', `unsupported diagram kind: ${kind}`);
  }
  if (!isPlainObject(parsed)) {
    throw new DiagramReadError(
      'BAD_MODEL_JSON',
      'model answer must be a JSON object',
    );
  }

  const ir = {
    schema: DIAGRAM_IR_SCHEMA,
    kind,
    status: 'draft',
    source,
    regions: [
      {
        id: region.id,
        bbox: [region.x, region.y, region.w, region.h],
        cropPath: region.cropPath ?? null,
        provider,
        model,
        thinking,
      },
    ],
    components: [],
    nets: [],
    wires: [],
    junctions: [],
    crossings_not_connected: [],
    points: [],
    segments: [],
    marks: [],
    constraints: [],
    unknowns: [],
    checks: [],
    provenance: {
      createdAt,
      tool: 'read_diagram',
      m1: true,
    },
  };

  const summary = asString(parsed.summary);
  if (summary !== '') ir.provenance.summary = summary;

  if (kind === 'circuit') {
    buildCircuit(parsed, ir, region);
    normalizeCircuitTopology(ir);
  } else buildGeometry(parsed, ir, region);

  ir.unknowns.push(...normalizeUnknowns(parsed.unknowns, region));

  const notes = Array.isArray(parsed.notes)
    ? parsed.notes.map((note) => asString(note)).filter(Boolean)
    : [];
  if (notes.length > 0) ir.provenance.notes = notes;

  return ir;
}

/** Stable hash payload used for sidecar / overlay cache filenames. */
export function irCacheKey(ir) {
  const relevant = {
    kind: ir.kind,
    source: ir.source?.sha256 ?? ir.source?.path,
    regions: ir.regions,
    components: ir.components,
    points: ir.points,
    segments: ir.segments,
    marks: ir.marks,
    wires: ir.wires,
    junctions: ir.junctions,
  };
  return JSON.stringify(relevant);
}
