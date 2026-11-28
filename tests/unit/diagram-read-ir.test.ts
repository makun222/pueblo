// ---------------------------------------------------------------------------
// Diagram IR — JSON tolerance, bbox normalisation, deterministic assembly
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';

// @ts-expect-error — standalone .mjs module has no declaration file
import {
  extractJsonObject,
  normalizeBBox,
  parseComponentValue,
  buildDraftIr,
  normalizeCircuitTopology,
  DIAGRAM_IR_SCHEMA,
} from '../../mcp/diagram-read/ir.mjs';

/** Bare IR with explicit radii, for the guard tests. */
function topologyIr(parts: any) {
  return normalizeCircuitTopology(
    { kind: 'circuit', wires: [], junctions: [], components: [], ...parts },
    { snapTolerance: 0.02, dedupeTolerance: 0.01 },
  );
}

const SOURCE = {
  path: 'C:/img/circuit.jpg',
  width: 2000,
  height: 1000,
  sha256: 'abc',
};
const FULL = { id: 'R0', x: 0, y: 0, w: 1, h: 1, cropPath: null };

function build(parsed: unknown, region = FULL, kind = 'circuit') {
  return buildDraftIr({
    kind,
    source: SOURCE,
    region,
    parsed,
    provider: 'zhipu',
    model: 'glm-4.6v',
    createdAt: '2026-11-22T00:00:00.000Z',
  });
}

describe('extractJsonObject', () => {
  it('parses a bare object', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it('strips a ```json fence', () => {
    expect(extractJsonObject('```json\n{"a":2}\n```')).toEqual({ a: 2 });
  });

  it('extracts an object embedded in prose', () => {
    expect(extractJsonObject('here it is: {"a":3} done')).toEqual({ a: 3 });
  });

  it('throws a labelled error for non-JSON', () => {
    expect(() => extractJsonObject('not json')).toThrowError(
      /no parseable JSON/,
    );
  });

  it('rejects arrays even if valid JSON', () => {
    expect(() => extractJsonObject('[1,2]')).toThrowError(/no parseable JSON/);
  });
});

describe('normalizeBBox', () => {
  it('keeps a valid normalised bbox', () => {
    expect(normalizeBBox([0.1, 0.2, 0.3, 0.4])).toEqual([0.1, 0.2, 0.3, 0.4]);
  });

  it('converts pixels using image dimensions', () => {
    expect(
      normalizeBBox([200, 100, 400, 200], {
        width: 2000,
        height: 1000,
        unit: 'pixel',
      }),
    ).toEqual([0.1, 0.1, 0.2, 0.2]);
  });

  it('rejects an empty box', () => {
    expect(normalizeBBox([0.1, 0.1, 0, 0.2])).toBeNull();
  });

  it('rejects a box mostly outside the frame', () => {
    expect(normalizeBBox([1.2, 0.1, 0.5, 0.2])).toBeNull();
  });

  it('rejects an overhang larger than 20% of the box', () => {
    expect(normalizeBBox([0.95, 0.1, 0.1, 0.2])).toBeNull();
  });
});

describe('parseComponentValue', () => {
  it('parses 10 Ω', () => {
    expect(parseComponentValue('10 Ω')).toMatchObject({
      value: 10,
      unit: 'ohm',
    });
  });

  it('parses 2kΩ', () => {
    expect(parseComponentValue('2kΩ')).toMatchObject({
      value: 2,
      unit: 'kohm',
    });
  });

  it('parses 100μF', () => {
    expect(parseComponentValue('100μF')).toMatchObject({
      value: 100,
      unit: 'uf',
    });
  });

  it('keeps the raw text when unparseable', () => {
    expect(parseComponentValue('R?')).toMatchObject({
      raw: 'R?',
      value: null,
      unit: null,
    });
  });
});

describe('buildDraftIr', () => {
  it('assigns deterministic ids and maps local coordinates to the page', () => {
    const ir = build(
      {
        summary: 'one resistor',
        components: [
          {
            type: 'resistor',
            label: '',
            value: '10 Ω',
            bbox: [0.1, 0.1, 0.2, 0.1],
            confidence: 0.9,
          },
          {
            type: 'resistor',
            label: '',
            value: '20 Ω',
            bbox: [0.5, 0.5, 0.2, 0.1],
            confidence: 0.8,
          },
        ],
      },
      { id: 'R0', x: 0.25, y: 0.5, w: 0.5, h: 0.5, cropPath: 'crop.png' },
    );

    expect(ir.schema).toBe(DIAGRAM_IR_SCHEMA);
    expect(ir.status).toBe('draft');
    expect(ir.components.map((c: { id: string }) => c.id)).toEqual([
      'R1',
      'R2',
    ]);
    expect(ir.components[0].bbox).toEqual([0.3, 0.55, 0.1, 0.05]);
    expect(ir.regions[0].cropPath).toBe('crop.png');
    expect(ir.provenance.createdAt).toBe('2026-11-22T00:00:00.000Z');
  });

  it('deduplicates the same component observed twice by bbox overlap', () => {
    const ir = build({
      components: [
        {
          type: 'battery',
          label: 'BAT1',
          value: '9 V',
          bbox: [0.1, 0.1, 0.1, 0.05],
        },
        {
          type: 'battery',
          label: 'BAT1',
          value: '9 V',
          bbox: [0.11, 0.1, 0.1, 0.05],
        },
      ],
    });
    expect(ir.components).toHaveLength(1);
  });

  it('keeps ids unique when the model repeats the same printed label', () => {
    const ir = build({
      components: [
        { type: 'resistor', label: 'R1', bbox: [0.1, 0.1, 0.1, 0.05] },
        { type: 'resistor', label: 'R1', bbox: [0.6, 0.6, 0.1, 0.05] },
      ],
    });
    expect(ir.components.map((c: { id: string }) => c.id)).toEqual([
      'R1',
      'R1_2',
    ]);
  });

  it('turns an unusable component bbox into an unknown instead of guessing', () => {
    const ir = build({
      components: [{ type: 'resistor', value: '10 Ω', bbox: [5, 5, 0, 0] }],
    });
    expect(ir.components).toHaveLength(0);
    expect(ir.unknowns[0].reason).toMatch(/bbox/);
  });

  it('keeps unknown component types as X-prefixed unknowns', () => {
    const ir = build({
      components: [{ type: 'flux_capacitor', bbox: [0.1, 0.1, 0.1, 0.1] }],
    });
    expect(ir.components[0].type).toBe('unknown');
    expect(ir.components[0].id).toBe('X1');
  });

  it('builds geometry points/segments/marks and preserves missing evidence', () => {
    const ir = build(
      {
        points: [
          { id: 'A', point: [0.1, 0.1] },
          { id: 'B', point: [0.5, 0.1] },
          { id: 'C', point: [0.5, 0.5] },
        ],
        segments: [
          { id: 'AB', from: 'A', to: 'B' },
          { id: 'BC', from: 'B', to: 'C' },
        ],
        marks: [
          {
            id: 'M1',
            type: 'right_angle',
            at: [0.5, 0.1],
            subjects: ['AB', 'BC'],
          },
        ],
        constraints: [{ type: 'perpendicular', subjects: ['AB', 'BC'] }],
      },
      FULL,
      'geometry',
    );

    expect(ir.points).toHaveLength(3);
    expect(ir.segments[1]).toMatchObject({ id: 'BC', from: 'B', to: 'C' });
    expect(ir.marks[0].type).toBe('right_angle');
    expect(ir.constraints[0].evidence).toBeUndefined();
  });

  it('keeps equal_angle and expands angle mark ids to their two segments', () => {
    const ir = build(
      {
        points: [
          { id: 'A', point: [0.1, 0.1] },
          { id: 'B', point: [0.5, 0.1] },
          { id: 'C', point: [0.5, 0.5] },
          { id: 'D', point: [0.1, 0.5] },
        ],
        segments: [
          { id: 'AB', from: 'A', to: 'B' },
          { id: 'BC', from: 'B', to: 'C' },
          { id: 'CD', from: 'C', to: 'D' },
          { id: 'DA', from: 'D', to: 'A' },
        ],
        marks: [
          { id: 'M1', type: 'angle', at: [0.5, 0.15], subjects: ['AB', 'BC'] },
          { id: 'M2', type: 'angle', at: [0.15, 0.5], subjects: ['CD', 'DA'] },
        ],
        constraints: [{ type: 'equal_angle', subjects: ['M1', 'M2'] }],
      },
      FULL,
      'geometry',
    );

    expect(ir.constraints[0].type).toBe('equal_angle');
    expect(ir.constraints[0].subjects).toEqual(['AB', 'BC', 'CD', 'DA']);
    expect(
      ir.unknowns.some((u: any) =>
        String(u.reason).includes('unrecognised geometry constraint'),
      ),
    ).toBe(false);
  });

  it('rejects an unsupported kind', () => {
    expect(() => build({}, FULL, 'chart')).toThrowError(
      /unsupported diagram kind/,
    );
  });

  it('keeps wires and junctions in page space and drops zero-length wires', () => {
    const ir = build(
      {
        components: [
          {
            type: 'resistor',
            label: 'R1',
            bbox: [0.2, 0.4, 0.2, 0.1],
            terminals: [{ point: [0.4, 0.45], role: 'passive' }],
          },
        ],
        wires: [
          { from: [0.4, 0.45], to: [0.6, 0.45] },
          { from: [0.5, 0.5], to: [0.5, 0.5] },
        ],
        junctions: [{ point: [0.6, 0.45] }],
      },
      FULL,
      'circuit',
    );

    expect(ir.wires).toHaveLength(1);
    expect(ir.wires[0]).toMatchObject({
      id: 'W1',
      from: [0.4, 0.45],
      to: [0.6, 0.45],
    });
    expect(ir.junctions).toHaveLength(1);
    expect(ir.junctions[0].point).toEqual([0.6, 0.45]);
  });

  it('attaches a loose terminal to the single component containing it', () => {
    const ir = build(
      {
        components: [
          {
            type: 'battery',
            label: 'B1',
            bbox: [0.2, 0.4, 0.2, 0.1],
            terminals: [],
          },
        ],
        terminals: [
          { point: [0.3, 0.45], role: 'positive' },
          { point: [0.9, 0.9], label: 'X' },
        ],
      },
      FULL,
      'circuit',
    );

    expect(ir.components[0].terminals).toHaveLength(1);
    expect(ir.components[0].terminals[0]).toMatchObject({
      id: 'B1.T1',
      role: 'positive',
    });
    expect(ir.points.map((p: any) => p.id)).toContain('T2');
  });

  it('normalises unknown terminal roles instead of trusting the model string', () => {
    const ir = build(
      {
        components: [
          {
            type: 'lamp',
            bbox: [0.1, 0.1, 0.1, 0.1],
            terminals: [{ point: [0.1, 0.15], role: 'anode-ish' }],
          },
        ],
      },
      FULL,
      'circuit',
    );
    expect(ir.components[0].terminals[0].role).toBe('unknown');
  });
});

describe('normalizeCircuitTopology', () => {
  it('snaps near-coincident wire ends, junctions and terminals to one point', () => {
    const ir = build({
      components: [
        {
          type: 'resistor',
          bbox: [0.2, 0.4, 0.06, 0.04],
          terminals: [{ point: [0.26, 0.42] }, { point: [0.2, 0.42] }],
        },
      ],
      wires: [{ from: [0.26, 0.42], to: [0.5, 0.6] }],
      junctions: [{ point: [0.262, 0.421] }],
    });

    expect(ir.wires[0].from).toEqual(ir.components[0].terminals[0].point);
    const snap = ir.topology.nodeCandidates.find(
      (candidate: any) =>
        candidate.point[0] === ir.wires[0].from[0] &&
        candidate.point[1] === ir.wires[0].from[1],
    );
    expect(snap).toMatchObject({ terminals: 1, wires: 1, junctions: 1 });
    expect(ir.topology.snappedPoints).toBe(3);
  });

  it('keeps genuinely separate points apart', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.1, 0.1], to: [0.3, 0.1] },
        { from: [0.1, 0.2], to: [0.3, 0.2] },
      ],
      junctions: [],
    });
    expect(ir.wires).toHaveLength(2);
    expect(ir.topology.nodeCandidates).toEqual([]);
    expect(ir.topology.snappedPoints).toBe(0);
  });

  it('merges junctions that snapped onto the same point and records their ids', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.1, 0.5], to: [0.5, 0.5] },
        { from: [0.5, 0.5], to: [0.9, 0.5] },
      ],
      junctions: [{ point: [0.5, 0.5] }, { point: [0.503, 0.501] }],
    });

    expect(ir.junctions).toHaveLength(1);
    expect(ir.junctions[0].mergedFrom).toHaveLength(1);
    expect(ir.topology.mergedJunctions).toBe(1);
  });

  it('drops a wire fully contained in a longer observed wire', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.1, 0.3], to: [0.9, 0.3] },
        { from: [0.4, 0.3], to: [0.5, 0.302] },
      ],
      junctions: [],
    });

    expect(ir.wires).toHaveLength(1);
    expect(ir.wires[0].from).toEqual([0.1, 0.3]);
    expect(ir.topology.mergedWires).toBe(1);
  });

  it('keeps two collinear wires that meet end to end at a junction', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.1, 0.5], to: [0.5, 0.5] },
        { from: [0.5, 0.5], to: [0.9, 0.5] },
      ],
      junctions: [{ point: [0.5, 0.5] }],
    });
    expect(ir.wires).toHaveLength(2);
  });

  it('drops a stub that collapses to zero length after snapping', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.5, 0.5], to: [0.9, 0.5] },
        { from: [0.5, 0.5], to: [0.503, 0.501] },
      ],
      junctions: [],
    });
    expect(ir.wires).toHaveLength(1);
    expect(ir.topology.mergedWires).toBe(1);
  });

  it('scales both radii with the diagram extent and caps them independently', () => {
    const wide = build({
      components: [],
      wires: [{ from: [0.05, 0.05], to: [0.95, 0.95] }],
      junctions: [],
    });
    // extent ~1.27 -> snap ratio 0.0254 capped at 0.01, dedupe 0.0127 capped at 0.008
    expect(wide.topology.snapTolerance).toBeCloseTo(0.01, 6);
    expect(wide.topology.dedupeTolerance).toBeCloseTo(0.008, 6);
    expect(wide.topology.extent).toBeGreaterThan(1);
    expect(wide.topology.minWireLength).toBeCloseTo(0.02, 6);

    const small = build({
      components: [],
      wires: [{ from: [0.4, 0.4], to: [0.45, 0.4] }],
      junctions: [],
    });
    // extent 0.05 -> both ratios fall below their floors
    expect(small.topology.snapTolerance).toBeCloseTo(0.006, 6);
    expect(small.topology.dedupeTolerance).toBeCloseTo(0.002, 6);
  });

  it('never lets the snap radius reach the 0.020 genuine node spacing', () => {
    // The S1 samples place real pins on a 0.020/0.025 grid. Even on a page whose
    // extent would allow a bigger ratio, the cap must stay below that spacing:
    // these two junctions are 0.018 apart and must remain two nodes.
    const ir = build({
      components: [],
      wires: [{ from: [0.05, 0.3], to: [0.95, 0.3] }],
      junctions: [{ point: [0.5, 0.5] }, { point: [0.518, 0.5] }],
    });
    expect(ir.topology.snapTolerance).toBeCloseTo(0.01, 6);
    expect(ir.junctions).toHaveLength(2);
    expect(ir.topology.mergedJunctions).toBe(0);
  });

  it('does not chain three collinear points through a drifting centroid', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.2, 0.5], to: [0.206, 0.5] },
        { from: [0.212, 0.5], to: [0.4, 0.5] },
        { from: [0.401, 0.5], to: [0.6, 0.5] },
      ],
      junctions: [],
    });
    // Snap radius here is 0.008. The first two points are 0.006 apart and may
    // merge, but the third is 0.012 from the anchor: complete linkage forbids
    // the chain that centroid-only matching would have produced.
    expect(ir.topology.snapTolerance).toBeCloseTo(0.008, 6);
    for (const candidate of ir.topology.nodeCandidates) {
      expect(candidate.observations).toBe(2);
    }
    // Two independent 0.006-apart pairs (0.2/0.206 and 0.4/0.401) snap; no
    // cluster may hold all three collinear points.
    expect(ir.topology.snappedPoints).toBe(4);
    expect(
      Math.max(
        ...ir.topology.nodeCandidates.map(
          (candidate: any) => candidate.observations,
        ),
      ),
    ).toBe(2);
  });

  it('refuses to collapse two terminals of the same component', () => {
    const ir = topologyIr({
      components: [
        {
          id: 'C1',
          type: 'capacitor',
          bbox: [0.2, 0.4, 0.03, 0.03],
          terminals: [{ point: [0.2, 0.4] }, { point: [0.205, 0.401] }],
        },
      ],
    });
    expect(
      ir.components[0].terminals.map((terminal: any) => terminal.point),
    ).toEqual([
      [0.2, 0.4],
      [0.205, 0.401],
    ]);
    expect(ir.topology.snappedPoints).toBe(0);
    expect(ir.topology.rejectedSnaps).toBe(1);
    expect(ir.topology.nodeCandidates[0]).toMatchObject({
      snapped: 0,
      rejected: ['same_component_terminals'],
    });
  });

  it('refuses a snap that would fold a real wire into a stub', () => {
    const ir = topologyIr({
      wires: [
        // The first wire is 0.05 long (> minWireLength 0.04). Two other wire
        // ends sit 0.019 past its `from`, so the cluster centroid lands at
        // 0.2127 and would leave a 0.0373 stub: the endpoint must stay put.
        { id: 'W1', from: [0.2, 0.5], to: [0.25, 0.5] },
        { id: 'W2', from: [0.219, 0.5], to: [0.6, 0.5] },
        { id: 'W3', from: [0.219, 0.5], to: [0.7, 0.5] },
      ],
    });
    expect(ir.wires.find((wire: any) => wire.id === 'W1').from).toEqual([
      0.2, 0.5,
    ]);
    expect(ir.topology.minWireLength).toBeCloseTo(0.04, 6);
    expect(ir.topology.rejectedSnaps).toBeGreaterThan(0);
    expect(
      ir.topology.nodeCandidates.some((candidate: any) =>
        candidate.rejected.includes('would_fold_wire'),
      ),
    ).toBe(true);
  });

  it('does not merge genuinely distinct nodes 0.02 apart (the old 0.02 radius did)', () => {
    const ir = build({
      components: [],
      wires: [
        { from: [0.2, 0.5], to: [0.4, 0.5] },
        { from: [0.42, 0.5], to: [0.6, 0.5] },
      ],
      junctions: [{ point: [0.4, 0.5] }, { point: [0.42, 0.5] }],
    });
    expect(ir.junctions).toHaveLength(2);
    expect(ir.topology.mergedJunctions).toBe(0);
    expect(ir.wires[1].from).toEqual([0.42, 0.5]);
  });

  it('leaves a terminal one symbol away from a wire end unsnapped', () => {
    const ir = build({
      components: [
        {
          type: 'battery',
          bbox: [0.411, 0.71, 0.025, 0.244],
          terminals: [{ point: [0.411, 0.71] }, { point: [0.436, 0.954] }],
        },
      ],
      wires: [{ from: [0.436, 0.71], to: [0.436, 0.735] }],
      junctions: [],
    });
    expect(ir.wires[0].from).toEqual([0.436, 0.71]);
    expect(ir.components[0].terminals[0].point).toEqual([0.411, 0.71]);
    expect(ir.topology.nodeCandidates).toHaveLength(0);
  });
});
