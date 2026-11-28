// ---------------------------------------------------------------------------
// Deterministic validators — pure functions, no I/O, no model calls
// ---------------------------------------------------------------------------
// Contract: never throw for bad IR content; return checks with status
// pass | fail | unknown. `ok` is true iff no check failed.

import { VALUE_UNITS } from './ir.mjs';

const EPS = 1e-3;
const POINT_TOLERANCE = 0.005;
const LENGTH_RTOL = 0.01;
const ANGLE_TOLERANCE_DEG = 0.5;

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function result(checks) {
  return {
    ok: !checks.some((check) => check.status === 'fail'),
    checks,
    contradictions: checks.filter((check) => check.status === 'fail'),
  };
}

function check(status, rule, detail, subject = undefined) {
  return subject === undefined
    ? { status, rule, detail }
    : { status, rule, detail, subject };
}

function vector(a, b) {
  return [b[0] - a[0], b[1] - a[1]];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1];
}

function cross(a, b) {
  return a[0] * b[1] - a[1] * b[0];
}

function norm(a) {
  return Math.hypot(a[0], a[1]);
}

function distance(a, b) {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

function pointKeyOf(point) {
  const [x, y] = point;
  return `${Number.isFinite(x) ? x.toFixed(4) : '?'},${Number.isFinite(y) ? y.toFixed(4) : '?'}`;
}

function segmentVector(segment, pointById) {
  const from = pointById.get(segment.from);
  const to = pointById.get(segment.to);
  if (!from || !to) return null;
  return vector(from, to);
}

// ∠(a, b) measured AT the vertex the two segments share, using the two far
// endpoints. Null means "no shared vertex", which is not measurable: a
// segment-pair angle without a vertex would silently collapse into the
// direction angle (deflection) and report 135° for a 45° interior angle.
function angleAtSharedVertex(a, b, pointById) {
  let vertex = null;
  let farA = null;
  let farB = null;
  if (a.from === b.from) {
    [vertex, farA, farB] = [a.from, a.to, b.to];
  } else if (a.from === b.to) {
    [vertex, farA, farB] = [a.from, a.to, b.from];
  } else if (a.to === b.from) {
    [vertex, farA, farB] = [a.to, a.from, b.to];
  } else if (a.to === b.to) {
    [vertex, farA, farB] = [a.to, a.from, b.from];
  } else {
    return null;
  }
  const origin = pointById.get(vertex);
  const pa = pointById.get(farA);
  const pb = pointById.get(farB);
  if (!origin || !pa || !pb) return null;
  const va = vector(origin, pa);
  const vb = vector(origin, pb);
  if (norm(va) === 0 || norm(vb) === 0) return null;
  const cosine = dot(va, vb) / (norm(va) * norm(vb));
  return (Math.acos(Math.max(-1, Math.min(1, cosine))) * 180) / Math.PI;
}

export function validateCircuit(ir) {
  const checks = [];
  if (!isObject(ir)) {
    return result([check('fail', 'ir_shape', 'IR must be an object')]);
  }

  const components = Array.isArray(ir.components) ? ir.components : [];
  const nets = Array.isArray(ir.nets) ? ir.nets : [];

  const componentIds = new Set();
  for (const component of components) {
    if (
      !isObject(component) ||
      typeof component.id !== 'string' ||
      component.id === ''
    ) {
      checks.push(
        check('fail', 'component_id', 'component is missing a non-empty id'),
      );
      continue;
    }
    if (componentIds.has(component.id)) {
      checks.push(
        check(
          'fail',
          'duplicate_component_id',
          `duplicate component id ${component.id}`,
          component.id,
        ),
      );
    }
    componentIds.add(component.id);
  }

  const terminalIds = new Set();
  const terminalOwner = new Map();
  for (const component of components) {
    if (!isObject(component) || !Array.isArray(component.terminals)) continue;
    for (const terminal of component.terminals) {
      if (
        !isObject(terminal) ||
        typeof terminal.id !== 'string' ||
        terminal.id === ''
      ) {
        checks.push(
          check(
            'fail',
            'terminal_id',
            `component ${component.id} has a terminal without id`,
            component.id,
          ),
        );
        continue;
      }
      if (terminalIds.has(terminal.id)) {
        checks.push(
          check(
            'fail',
            'duplicate_terminal_id',
            `duplicate terminal id ${terminal.id}`,
            terminal.id,
          ),
        );
      }
      terminalIds.add(terminal.id);
      terminalOwner.set(terminal.id, component.id);
      if (
        !Array.isArray(terminal.point) ||
        terminal.point.length !== 2 ||
        !terminal.point.every(finite)
      ) {
        checks.push(
          check(
            'fail',
            'terminal_point',
            `terminal ${terminal.id} has no finite point`,
            terminal.id,
          ),
        );
      }
    }
  }

  const terminalNetCount = new Map();
  const netIds = new Set();
  for (const net of nets) {
    if (!isObject(net) || typeof net.id !== 'string' || net.id === '') {
      checks.push(check('fail', 'net_id', 'net is missing a non-empty id'));
      continue;
    }
    if (netIds.has(net.id)) {
      checks.push(
        check('fail', 'duplicate_net_id', `duplicate net id ${net.id}`, net.id),
      );
    }
    netIds.add(net.id);
    const members = Array.isArray(net.terminals) ? net.terminals : [];
    if (members.length === 0) {
      checks.push(
        check('unknown', 'net_empty', `net ${net.id} has no terminals`, net.id),
      );
    }
    for (const terminalId of members) {
      if (!terminalIds.has(terminalId)) {
        checks.push(
          check(
            'fail',
            'net_references',
            `net ${net.id} references unknown terminal ${terminalId}`,
            net.id,
          ),
        );
        continue;
      }
      terminalNetCount.set(
        terminalId,
        (terminalNetCount.get(terminalId) ?? 0) + 1,
      );
    }
  }

  for (const terminalId of terminalIds) {
    const count = terminalNetCount.get(terminalId) ?? 0;
    if (count > 1) {
      checks.push(
        check(
          'fail',
          'terminal_single_net',
          `terminal ${terminalId} belongs to ${count} nets`,
          terminalId,
        ),
      );
    } else if (count === 0 && nets.length > 0) {
      checks.push(
        check(
          'unknown',
          'terminal_unassigned',
          `terminal ${terminalId} is in no net`,
          terminalId,
        ),
      );
    }
  }

  // --- wires / junctions: observations only, never invented topology --------
  const wires = Array.isArray(ir.wires) ? ir.wires : [];
  const junctions = Array.isArray(ir.junctions) ? ir.junctions : [];

  const wireIds = new Set();
  const wireEnds = [];
  for (const wire of wires) {
    if (!isObject(wire) || typeof wire.id !== 'string' || wire.id === '') {
      checks.push(check('fail', 'wire_id', 'wire is missing a non-empty id'));
      continue;
    }
    if (wireIds.has(wire.id)) {
      checks.push(
        check(
          'fail',
          'duplicate_wire_id',
          `duplicate wire id ${wire.id}`,
          wire.id,
        ),
      );
    }
    wireIds.add(wire.id);
    const hasEnds = ['from', 'to'].every(
      (key) =>
        Array.isArray(wire[key]) &&
        wire[key].length === 2 &&
        wire[key].every(finite),
    );
    if (!hasEnds) {
      checks.push(
        check(
          'fail',
          'wire_endpoint',
          `wire ${wire.id} has no finite endpoints`,
          wire.id,
        ),
      );
      continue;
    }
    if (distance(wire.from, wire.to) < EPS) {
      checks.push(
        check(
          'fail',
          'wire_zero_length',
          `wire ${wire.id} has zero length`,
          wire.id,
        ),
      );
    }
    wireEnds.push(
      { wireId: wire.id, key: 'from', point: wire.from },
      { wireId: wire.id, key: 'to', point: wire.to },
    );
  }

  const junctionIds = new Set();
  const junctionPoints = [];
  for (const junction of junctions) {
    if (
      !isObject(junction) ||
      typeof junction.id !== 'string' ||
      junction.id === ''
    ) {
      checks.push(
        check('fail', 'junction_id', 'junction is missing a non-empty id'),
      );
      continue;
    }
    if (junctionIds.has(junction.id)) {
      checks.push(
        check(
          'fail',
          'duplicate_junction_id',
          `duplicate junction id ${junction.id}`,
          junction.id,
        ),
      );
    }
    junctionIds.add(junction.id);
    if (
      !Array.isArray(junction.point) ||
      junction.point.length !== 2 ||
      !junction.point.every(finite)
    ) {
      checks.push(
        check(
          'fail',
          'junction_point',
          `junction ${junction.id} has no finite point`,
          junction.id,
        ),
      );
      continue;
    }
    junctionPoints.push(junction.point);
  }

  const terminalPoints = [];
  for (const component of components) {
    if (!isObject(component) || !Array.isArray(component.terminals)) continue;
    for (const terminal of component.terminals) {
      if (
        isObject(terminal) &&
        Array.isArray(terminal.point) &&
        terminal.point.length === 2 &&
        terminal.point.every(finite)
      ) {
        terminalPoints.push(terminal.point);
      }
    }
  }

  // A wire end must land on a terminal, a junction dot, or another wire end.
  // Otherwise the conductor is visibly there but its connection is unknown.
  const anchorPoints = [...terminalPoints, ...junctionPoints];
  const floating = [];
  for (const end of wireEnds) {
    const onAnchor = anchorPoints.some(
      (point) => distance(point, end.point) <= POINT_TOLERANCE,
    );
    const onOtherWire = wireEnds.some(
      (other) =>
        other.wireId !== end.wireId &&
        distance(other.point, end.point) <= POINT_TOLERANCE,
    );
    if (!onAnchor && !onOtherWire) floating.push(`${end.wireId}.${end.key}`);
  }
  for (const end of floating.slice(0, 5)) {
    checks.push(
      check(
        'unknown',
        'wire_endpoint_floating',
        `wire end ${end} touches no terminal, junction or wire`,
        end,
      ),
    );
  }

  // Duplicates survive normalisation only when it regressed, and duplicated
  // geometry silently doubles graph degree, so report them as failures.
  const duplicateSubjects = new Set();
  for (let i = 0; i < wires.length; i += 1) {
    const a = wires[i];
    if (!isObject(a) || !Array.isArray(a.from) || !Array.isArray(a.to))
      continue;
    const endsA = [pointKeyOf(a.from), pointKeyOf(a.to)].sort().join('|');
    for (let j = i + 1; j < wires.length; j += 1) {
      const b = wires[j];
      if (!isObject(b) || !Array.isArray(b.from) || !Array.isArray(b.to))
        continue;
      if (duplicateSubjects.has(`${a.id}|${b.id}`)) continue;
      const endsB = [pointKeyOf(b.from), pointKeyOf(b.to)].sort().join('|');
      if (endsA === endsB) {
        duplicateSubjects.add(`${a.id}|${b.id}`);
        checks.push(
          check(
            'fail',
            'duplicate_wire',
            `wires ${a.id} and ${b.id} have identical endpoints`,
            a.id,
          ),
        );
      }
    }
  }

  for (let i = 0; i < junctionPoints.length; i += 1) {
    for (let j = i + 1; j < junctionPoints.length; j += 1) {
      if (distance(junctionPoints[i], junctionPoints[j]) <= POINT_TOLERANCE) {
        checks.push(
          check(
            'fail',
            'duplicate_junction_point',
            `junctions at ${pointKeyOf(junctionPoints[i])} coincide`,
            pointKeyOf(junctionPoints[i]),
          ),
        );
      }
    }
  }

  // A junction dot that sits on no observed conductor is a misplaced claim.
  for (const point of junctionPoints) {
    const nearEnd = wireEnds.some(
      (end) => distance(end.point, point) <= POINT_TOLERANCE,
    );
    const onBody = wires.some((wire) => {
      if (
        !isObject(wire) ||
        !Array.isArray(wire.from) ||
        !Array.isArray(wire.to)
      )
        return false;
      const v = vector(wire.from, wire.to);
      const lengthSq = dot(v, v);
      if (lengthSq < EPS) return false;
      const t = dot(vector(wire.from, point), v) / lengthSq;
      return (
        t > 0 &&
        t < 1 &&
        distance([wire.from[0] + t * v[0], wire.from[1] + t * v[1]], point) <=
          POINT_TOLERANCE
      );
    });
    if (!nearEnd && !onBody) {
      checks.push(
        check(
          'unknown',
          'junction_off_wire',
          `junction ${pointKeyOf(point)} lies on no observed wire`,
          pointKeyOf(point),
        ),
      );
    }
  }

  // Voltage sources must not have both leads on the same net (a dead short).
  for (const component of components) {
    if (!isObject(component) || !Array.isArray(component.terminals)) continue;
    if (!['battery', 'dc_source', 'ac_source'].includes(component.type))
      continue;
    const own = component.terminals
      .filter(isObject)
      .map((terminal) => terminal.id);
    if (own.length < 2) continue;
    for (const net of nets) {
      if (!isObject(net) || !Array.isArray(net.terminals)) continue;
      const hits = own.filter((id) => net.terminals.includes(id));
      if (hits.length >= 2) {
        checks.push(
          check(
            'fail',
            'source_short',
            `${component.type} ${component.id} has both leads on net ${net.id}`,
            component.id,
          ),
        );
      }
    }
  }

  for (const net of nets) {
    if (!isObject(net) || !Array.isArray(net.terminals)) continue;
    if (net.terminals.length === 1) {
      checks.push(
        check(
          'unknown',
          'net_single_terminal',
          `net ${net.id} has a single terminal`,
          net.id,
        ),
      );
    }
  }

  if (wires.length > 0 && nets.length === 0) {
    for (const terminalId of terminalIds) {
      const component = components.find(
        (c) =>
          Array.isArray(c?.terminals) &&
          c.terminals.some((t) => t.id === terminalId),
      );
      const terminal = component?.terminals.find((t) => t.id === terminalId);
      if (!terminal || !Array.isArray(terminal.point)) continue;
      const touched = wireEnds.some(
        (end) => distance(end.point, terminal.point) <= POINT_TOLERANCE,
      );
      if (!touched) {
        checks.push(
          check(
            'unknown',
            'terminal_unconnected',
            `terminal ${terminalId} has no net and no wire end`,
            terminalId,
          ),
        );
      }
    }
  }

  if (nets.length === 0 && components.length > 0) {
    checks.push(
      check(
        'unknown',
        'topology_present',
        'no nets were extracted (M1 draft keeps wires only; M2 synthesises nets)',
      ),
    );
  }

  const voltageTypes = new Set(['battery', 'dc_source', 'ac_source']);
  for (const component of components) {
    if (!isObject(component) || !Array.isArray(component.terminals)) continue;
    if (!voltageTypes.has(component.type)) continue;
    if (component.terminals.length < 2) continue;
    const ids = component.terminals
      .map((terminal) => terminal?.id)
      .filter(Boolean);
    for (const net of nets) {
      const members = new Set(
        Array.isArray(net.terminals) ? net.terminals : [],
      );
      const onNet = ids.filter((id) => members.has(id));
      if (onNet.length >= 2) {
        checks.push(
          check(
            'fail',
            'voltage_source_short',
            `${component.id} has both terminals on net ${net.id}`,
            component.id,
          ),
        );
      }
    }
  }

  for (const component of components) {
    if (!isObject(component) || !isObject(component.value)) continue;
    const { raw, value, unit } = component.value;
    if (value !== null && value !== undefined) {
      if (!finite(value)) {
        checks.push(
          check(
            'fail',
            'value_unit',
            `${component.id} value is not a finite number`,
            component.id,
          ),
        );
      }
      if (unit !== null && unit !== undefined && !VALUE_UNITS.has(unit)) {
        checks.push(
          check(
            'fail',
            'value_unit',
            `${component.id} has unsupported unit ${unit}`,
            component.id,
          ),
        );
      }
      if (
        (unit === null || unit === undefined) &&
        typeof raw === 'string' &&
        raw !== ''
      ) {
        checks.push(
          check(
            'unknown',
            'value_unit',
            `${component.id} value "${raw}" has no unit`,
            component.id,
          ),
        );
      }
    } else if (typeof raw === 'string' && raw !== '') {
      checks.push(
        check(
          'unknown',
          'value_unparsed',
          `${component.id} value "${raw}" could not be parsed`,
          component.id,
        ),
      );
    }
  }

  return result(checks);
}

function resolveSegment(subject, segmentById) {
  if (segmentById.has(subject)) return segmentById.get(subject);
  for (const segment of segmentById.values()) {
    if (segment.label === subject) return segment;
  }
  return null;
}

export function validateGeometry(ir) {
  const checks = [];
  if (!isObject(ir)) {
    return result([check('fail', 'ir_shape', 'IR must be an object')]);
  }

  const points = Array.isArray(ir.points) ? ir.points : [];
  const segments = Array.isArray(ir.segments) ? ir.segments : [];
  const marks = Array.isArray(ir.marks) ? ir.marks : [];
  const constraints = Array.isArray(ir.constraints) ? ir.constraints : [];

  const pointById = new Map();
  for (const point of points) {
    if (!isObject(point) || typeof point.id !== 'string' || point.id === '') {
      checks.push(check('fail', 'point_id', 'point is missing a non-empty id'));
      continue;
    }
    if (
      !Array.isArray(point.point) ||
      point.point.length !== 2 ||
      !point.point.every(finite)
    ) {
      checks.push(
        check(
          'fail',
          'point_coordinates',
          `point ${point.id} has invalid coordinates`,
          point.id,
        ),
      );
      continue;
    }
    if (pointById.has(point.id)) {
      checks.push(
        check(
          'fail',
          'duplicate_point_id',
          `duplicate point id ${point.id}`,
          point.id,
        ),
      );
    }
    pointById.set(point.id, point.point);
  }

  const segmentById = new Map();
  for (const segment of segments) {
    if (
      !isObject(segment) ||
      typeof segment.id !== 'string' ||
      segment.id === ''
    ) {
      checks.push(
        check('fail', 'segment_id', 'segment is missing a non-empty id'),
      );
      continue;
    }
    if (segmentById.has(segment.id)) {
      checks.push(
        check(
          'fail',
          'duplicate_segment_id',
          `duplicate segment id ${segment.id}`,
          segment.id,
        ),
      );
    }
    segmentById.set(segment.id, segment);
  }

  for (const segment of segments) {
    if (!isObject(segment) || typeof segment.id !== 'string') continue;
    for (const end of ['from', 'to']) {
      if (!pointById.has(segment[end])) {
        checks.push(
          check(
            'fail',
            'references',
            `segment ${segment.id} references missing point ${String(segment[end])}`,
            segment.id,
          ),
        );
      }
    }
    const a = pointById.get(segment.from);
    const b = pointById.get(segment.to);
    if (a && b && distance(a, b) < 1e-6) {
      checks.push(
        check(
          'fail',
          'zero_length',
          `segment ${segment.id} has zero length`,
          segment.id,
        ),
      );
    }
  }

  const markById = new Map();
  for (const mark of marks) {
    if (!isObject(mark) || typeof mark.id !== 'string' || mark.id === '') {
      checks.push(check('fail', 'mark_id', 'mark is missing a non-empty id'));
      continue;
    }
    if (markById.has(mark.id)) {
      checks.push(
        check(
          'fail',
          'duplicate_mark_id',
          `duplicate mark id ${mark.id}`,
          mark.id,
        ),
      );
    }
    markById.set(mark.id, mark);
    for (const subject of Array.isArray(mark.subjects) ? mark.subjects : []) {
      if (
        !pointById.has(subject) &&
        !segmentById.has(subject) &&
        ![...segmentById.values()].some((s) => s.label === subject)
      ) {
        checks.push(
          check(
            'fail',
            'references',
            `mark ${mark.id} references missing subject ${subject}`,
            mark.id,
          ),
        );
      }
    }
    if (!isObject(mark.evidence) || mark.evidence.kind !== 'visible_mark') {
      checks.push(
        check(
          'fail',
          'constraint_evidence',
          `mark ${mark.id} has no visible-mark evidence`,
          mark.id,
        ),
      );
    }
  }

  for (const constraint of constraints) {
    if (!isObject(constraint)) continue;
    const label = String(constraint.type);
    const subjects = Array.isArray(constraint.subjects)
      ? constraint.subjects
      : [];

    if (!isObject(constraint.evidence)) {
      checks.push(
        check(
          'fail',
          'constraint_evidence',
          `constraint ${label} has no evidence`,
          label,
        ),
      );
    } else if (
      constraint.evidence.markId &&
      !markById.has(constraint.evidence.markId)
    ) {
      checks.push(
        check(
          'fail',
          'constraint_evidence',
          `constraint ${label} references missing mark ${constraint.evidence.markId}`,
          label,
        ),
      );
    } else if (
      constraint.evidence.kind === 'visible_mark' &&
      !constraint.evidence.markId
    ) {
      checks.push(
        check(
          'fail',
          'constraint_evidence',
          `constraint ${label} cites a visible mark without markId`,
          label,
        ),
      );
    } else if (
      constraint.evidence.kind !== 'visible_mark' &&
      constraint.evidence.kind !== 'problem_text'
    ) {
      checks.push(
        check(
          'fail',
          'constraint_evidence',
          `constraint ${label} has unsupported evidence kind`,
          label,
        ),
      );
    }

    for (const subject of subjects) {
      if (!pointById.has(subject) && !resolveSegment(subject, segmentById)) {
        checks.push(
          check(
            'fail',
            'constraint_subject_unresolved',
            `constraint ${label} references ${subject}`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'perpendicular' || constraint.type === 'parallel') {
      const a = resolveSegment(subjects[0], segmentById);
      const b = resolveSegment(subjects[1], segmentById);
      if (!a || !b) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            `constraint ${label} needs two segments`,
            label,
          ),
        );
        continue;
      }
      const va = segmentVector(a, pointById);
      const vb = segmentVector(b, pointById);
      if (!va || !vb || norm(va) === 0 || norm(vb) === 0) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            `constraint ${label} has a degenerate segment`,
            label,
          ),
        );
        continue;
      }
      const score =
        constraint.type === 'perpendicular'
          ? Math.abs(dot(va, vb)) / (norm(va) * norm(vb))
          : Math.abs(cross(va, vb)) / (norm(va) * norm(vb));
      if (score > EPS) {
        checks.push(
          check(
            'fail',
            constraint.type,
            `${constraint.type} residual ${score.toFixed(4)} > ${EPS}`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'equal_length') {
      const a = resolveSegment(subjects[0], segmentById);
      const b = resolveSegment(subjects[1], segmentById);
      if (!a || !b) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'equal_length needs two segments',
            label,
          ),
        );
        continue;
      }
      const va = segmentVector(a, pointById);
      const vb = segmentVector(b, pointById);
      if (!va || !vb) continue;
      const la = norm(va);
      const lb = norm(vb);
      const denom = Math.max(la, lb);
      const error = denom === 0 ? Infinity : Math.abs(la - lb) / denom;
      if (error > LENGTH_RTOL) {
        checks.push(
          check(
            'fail',
            'equal_length',
            `relative length error ${error.toFixed(4)} > ${LENGTH_RTOL}`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'collinear') {
      const pts = subjects
        .map((subject) => pointById.get(subject))
        .filter(Boolean);
      if (pts.length < 3) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'collinear needs three points',
            label,
          ),
        );
        continue;
      }
      const [a, b, c] = pts;
      const area2 = Math.abs(cross(vector(a, b), vector(a, c)));
      const scale =
        Math.max(distance(a, b), distance(a, c), distance(b, c)) ** 2 || 1;
      if (area2 / scale > EPS) {
        checks.push(
          check(
            'fail',
            'collinear',
            `collinearity residual ${(area2 / scale).toFixed(4)}`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'point_on_segment') {
      const point = pointById.get(subjects[0]);
      const segment = resolveSegment(subjects[1], segmentById);
      if (!point || !segment) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'point_on_segment needs a point and a segment',
            label,
          ),
        );
        continue;
      }
      const a = pointById.get(segment.from);
      const b = pointById.get(segment.to);
      if (!a || !b) continue;
      const ab = vector(a, b);
      const length = norm(ab);
      if (length === 0) continue;
      const distanceToLine = Math.abs(cross(ab, vector(a, point))) / length;
      if (distanceToLine > POINT_TOLERANCE) {
        checks.push(
          check(
            'fail',
            'point_on_segment',
            `distance ${distanceToLine.toFixed(4)} > ${POINT_TOLERANCE}`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'concyclic') {
      const pts = subjects
        .map((subject) => pointById.get(subject))
        .filter(Boolean);
      if (pts.length < 4) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'concyclic needs four points',
            label,
          ),
        );
        continue;
      }
      const [a, b, c, d] = pts;
      const determinant =
        (a[0] - d[0]) *
          ((b[1] - d[1]) * (c[0] ** 2 + c[1] ** 2 - d[0] ** 2 - d[1] ** 2) -
            (c[1] - d[1]) * (b[0] ** 2 + b[1] ** 2 - d[0] ** 2 - d[1] ** 2)) -
        (b[0] - d[0]) *
          ((a[1] - d[1]) * (c[0] ** 2 + c[1] ** 2 - d[0] ** 2 - d[1] ** 2) -
            (c[1] - d[1]) * (a[0] ** 2 + a[1] ** 2 - d[0] ** 2 - d[1] ** 2)) +
        (c[0] - d[0]) *
          ((a[1] - d[1]) * (b[0] ** 2 + b[1] ** 2 - d[0] ** 2 - d[1] ** 2) -
            (b[1] - d[1]) * (a[0] ** 2 + a[1] ** 2 - d[0] ** 2 - d[1] ** 2));
      if (Math.abs(determinant) > EPS) {
        checks.push(
          check(
            'fail',
            'concyclic',
            `concyclic determinant ${determinant.toFixed(6)}`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'angle_value') {
      const a = resolveSegment(subjects[0], segmentById);
      const b = resolveSegment(subjects[1], segmentById);
      if (!a || !b || !finite(constraint.value)) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'angle_value needs two segment ids and a number',
            label,
          ),
        );
        continue;
      }
      const measured = angleAtSharedVertex(a, b, pointById);
      if (measured === null) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'angle_value needs two segments that share a vertex',
            label,
          ),
        );
        continue;
      }
      if (Math.abs(measured - constraint.value) > ANGLE_TOLERANCE_DEG) {
        checks.push(
          check(
            'fail',
            'angle_value',
            `measured ${measured.toFixed(1)}° vs stated ${constraint.value}°`,
            label,
          ),
        );
      }
    }

    if (constraint.type === 'equal_angle') {
      const pair = [0, 1, 2, 3].map((index) =>
        resolveSegment(subjects[index], segmentById),
      );
      if (pair.some((segment) => !segment)) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'equal_angle needs four segment ids [s1, s2, s3, s4]',
            label,
          ),
        );
        continue;
      }
      const first = angleAtSharedVertex(pair[0], pair[1], pointById);
      const second = angleAtSharedVertex(pair[2], pair[3], pointById);
      if (first === null || second === null) {
        checks.push(
          check(
            'unknown',
            'constraint_subjects',
            'equal_angle needs each segment pair to share a vertex',
            label,
          ),
        );
        continue;
      }
      if (Math.abs(first - second) > ANGLE_TOLERANCE_DEG) {
        checks.push(
          check(
            'fail',
            'equal_angle',
            `angles differ: ${first.toFixed(1)}° vs ${second.toFixed(1)}°`,
            label,
          ),
        );
      }
    }
  }

  if (constraints.length === 0) {
    checks.push(
      check(
        'unknown',
        'constraints_present',
        'no geometry constraints were extracted',
      ),
    );
  }

  return result(checks);
}
