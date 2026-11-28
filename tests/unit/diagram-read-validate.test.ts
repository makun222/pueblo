// ---------------------------------------------------------------------------
// Diagram validators —deterministic checks, no model calls
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';

// @ts-expect-error —standalone .mjs module has no declaration file
import {
  validateCircuit,
  validateGeometry,
} from '../../mcp/diagram-read/validate.mjs';

function circuit(overrides: Record<string, unknown> = {}): any {
  return {
    components: [
      {
        id: 'BAT1',
        type: 'battery',
        value: { raw: '9 V', value: 9, unit: 'volt' },
        terminals: [
          { id: 'BAT1.1', point: [0.1, 0.1] },
          { id: 'BAT1.2', point: [0.1, 0.2] },
        ],
      },
      {
        id: 'R1',
        type: 'resistor',
        value: { raw: '10 Ω', value: 10, unit: 'ohm' },
        terminals: [
          { id: 'R1.1', point: [0.2, 0.2] },
          { id: 'R1.2', point: [0.3, 0.2] },
        ],
      },
    ],
    nets: [
      { id: 'N1', terminals: ['BAT1.1', 'R1.1'] },
      { id: 'N2', terminals: ['BAT1.2', 'R1.2'] },
    ],
    ...overrides,
  };
}

function geometry(overrides: Record<string, unknown> = {}): any {
  return {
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
        evidence: { kind: 'visible_mark' },
      },
    ],
    constraints: [
      {
        type: 'perpendicular',
        subjects: ['AB', 'BC'],
        evidence: { kind: 'visible_mark', markId: 'M1' },
      },
    ],
    ...overrides,
  };
}

/** Unit square ABCD with both corner angles measurable at B and D. */
function squareGeometry(overrides: Record<string, unknown> = {}): any {
  return geometry({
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
    constraints: [
      {
        type: 'equal_angle',
        subjects: ['AB', 'BC', 'CD', 'DA'],
        evidence: { kind: 'visible_mark', markId: 'M1' },
      },
    ],
    ...overrides,
  });
}

describe('validateCircuit', () => {
  it('accepts a consistent two-loop IR', () => {
    const result = validateCircuit(circuit());
    expect(result.ok).toBe(true);
    expect(result.contradictions).toHaveLength(0);
  });

  it('reports a wire end that touches nothing as unknown, not as a connection', () => {
    const result = validateCircuit(
      circuit({
        wires: [{ id: 'W1', from: [0.1, 0.1], to: [0.5, 0.5] }],
        junctions: [],
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        status: 'unknown',
        rule: 'wire_endpoint_floating',
      }),
    );
  });

  it('fails a zero-length wire', () => {
    const result = validateCircuit(
      circuit({ wires: [{ id: 'W1', from: [0.4, 0.4], to: [0.4, 0.4] }] }),
    );
    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual(
      expect.objectContaining({ status: 'fail', rule: 'wire_zero_length' }),
    );
  });

  it('anchors a wire end on an explicit junction dot', () => {
    const result = validateCircuit(
      circuit({
        wires: [{ id: 'W1', from: [0.1, 0.1], to: [0.6, 0.45] }],
        junctions: [{ id: 'J1', point: [0.6, 0.45] }],
      }),
    );
    expect(
      result.checks.some((c: any) => c.rule === 'wire_endpoint_floating'),
    ).toBe(false);
  });

  it('flags a single-terminal net as unknown', () => {
    const result = validateCircuit(
      circuit({
        nets: [
          { id: 'N1', terminals: ['R1.1'] },
          { id: 'N2', terminals: ['R1.2'] },
          { id: 'N3', terminals: ['BAT1.1'] },
          { id: 'N4', terminals: ['BAT1.2'] },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        status: 'unknown',
        rule: 'net_single_terminal',
      }),
    );
  });

  it('flags a voltage source shorted onto one net', () => {
    const result = validateCircuit(
      circuit({ nets: [{ id: 'N1', terminals: ['BAT1.1', 'BAT1.2'] }] }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'voltage_source_short'),
    ).toBe(true);
  });

  it('flags a net referencing an unknown terminal', () => {
    const result = validateCircuit(
      circuit({ nets: [{ id: 'N1', terminals: ['R9.1'] }] }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'net_references'),
    ).toBe(true);
  });

  it('flags a terminal in two nets', () => {
    const result = validateCircuit(
      circuit({
        nets: [
          { id: 'N1', terminals: ['R1.1', 'BAT1.1'] },
          { id: 'N2', terminals: ['R1.1', 'BAT1.2'] },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'terminal_single_net'),
    ).toBe(true);
  });

  it('reports missing topology as unknown, not pass', () => {
    const result = validateCircuit(circuit({ nets: [] }));
    expect(result.ok).toBe(true);
    expect(
      result.checks.some(
        (c: any) => c.rule === 'topology_present' && c.status === 'unknown',
      ),
    ).toBe(true);
  });

  it('flags a duplicate component id', () => {
    const ir = circuit();
    ir.components.push({ ...ir.components[1] });
    const result = validateCircuit(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some(
        (c: any) => c.rule === 'duplicate_component_id',
      ),
    ).toBe(true);
  });

  it('fails two wires with identical endpoints', () => {
    const result = validateCircuit(
      circuit({
        wires: [
          { id: 'W1', from: [0.1, 0.1], to: [0.4, 0.4] },
          { id: 'W2', from: [0.4, 0.4], to: [0.1, 0.1] },
        ],
        junctions: [],
      }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'duplicate_wire'),
    ).toBe(true);
  });

  it('fails junction dots that coincide', () => {
    const result = validateCircuit(
      circuit({
        wires: [{ id: 'W1', from: [0.1, 0.1], to: [0.4, 0.4] }],
        junctions: [
          { id: 'J1', point: [0.1, 0.1] },
          { id: 'J2', point: [0.101, 0.1] },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some(
        (c: any) => c.rule === 'duplicate_junction_point',
      ),
    ).toBe(true);
  });

  it('reports a junction dot that sits on no wire as unknown', () => {
    const result = validateCircuit(
      circuit({
        wires: [{ id: 'W1', from: [0.1, 0.1], to: [0.4, 0.4] }],
        junctions: [{ id: 'J1', point: [0.8, 0.8] }],
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual(
      expect.objectContaining({ status: 'unknown', rule: 'junction_off_wire' }),
    );
  });

  it('accepts a junction dot in the middle of a wire', () => {
    const result = validateCircuit(
      circuit({
        wires: [{ id: 'W1', from: [0.1, 0.1], to: [0.5, 0.5] }],
        junctions: [{ id: 'J1', point: [0.3, 0.3] }],
      }),
    );
    expect(result.checks.some((c: any) => c.rule === 'junction_off_wire')).toBe(
      false,
    );
  });

  it('flags an unsupported unit and reports an unparsed value as unknown', () => {
    const result = validateCircuit(
      circuit({
        components: [
          {
            id: 'R1',
            type: 'resistor',
            value: { raw: '10 furlongs', value: 10, unit: 'furlong' },
            terminals: [],
          },
          {
            id: 'R2',
            type: 'resistor',
            value: { raw: 'R?', value: null, unit: null },
            terminals: [],
          },
        ],
        nets: [],
      }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'value_unit'),
    ).toBe(true);
    expect(
      result.checks.some(
        (c: any) => c.rule === 'value_unparsed' && c.status === 'unknown',
      ),
    ).toBe(true);
  });
});

describe('validateGeometry', () => {
  it('accepts a marked right angle', () => {
    const result = validateGeometry(geometry());
    expect(result.ok).toBe(true);
    expect(result.contradictions).toHaveLength(0);
  });

  it('fails a perpendicular constraint the drawing contradicts', () => {
    const ir = geometry();
    ir.points[2] = { id: 'C', point: [0.9, 0.5] };
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'perpendicular'),
    ).toBe(true);
  });

  it('fails a constraint with no evidence', () => {
    const ir = geometry();
    delete ir.constraints[0].evidence;
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'constraint_evidence'),
    ).toBe(true);
  });

  it('fails a constraint citing a missing mark', () => {
    const ir = geometry();
    ir.constraints[0].evidence = { kind: 'visible_mark', markId: 'M9' };
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'constraint_evidence'),
    ).toBe(true);
  });

  it('fails equal_length when the segments differ', () => {
    const ir = geometry({
      constraints: [
        {
          type: 'equal_length',
          subjects: ['AB', 'BC'],
          evidence: { kind: 'visible_mark', markId: 'M1' },
        },
      ],
    });
    ir.points[2] = { id: 'C', point: [0.5, 0.9] };
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'equal_length'),
    ).toBe(true);
  });

  it('fails a segment referencing a missing point', () => {
    const ir = geometry();
    ir.segments[0].to = 'Z';
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'references'),
    ).toBe(true);
  });

  it('accepts equal_angle when both pairs measure the same angle', () => {
    const result = validateGeometry(squareGeometry());
    expect(result.ok).toBe(true);
    expect(result.contradictions).toHaveLength(0);
  });

  it('fails equal_angle when the two pairs differ', () => {
    const ir = squareGeometry();
    // Move D so ∠CDA shrinks to ~53° while ∠ABC stays 90°.
    ir.points[3] = { id: 'D', point: [0.1, 0.8] };
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'equal_angle'),
    ).toBe(true);
  });

  it('reports equal_angle as unknown when a pair has no shared vertex', () => {
    const ir = squareGeometry({
      constraints: [
        {
          type: 'equal_angle',
          subjects: ['AB', 'CD', 'BC', 'DA'],
          evidence: { kind: 'visible_mark', markId: 'M1' },
        },
      ],
    });
    const result = validateGeometry(ir);
    expect(result.ok).toBe(true);
    expect(
      result.checks.some(
        (c: any) => c.status === 'unknown' && c.rule === 'constraint_subjects',
      ),
    ).toBe(true);
  });

  it('measures angle_value at the shared vertex, not as a deflection', () => {
    // ∠ABC = 45°: AB points east from A, BC points north-west from B.
    const ir = geometry({
      points: [
        { id: 'A', point: [0.1, 0.1] },
        { id: 'B', point: [0.5, 0.1] },
        { id: 'C', point: [0.1, 0.5] },
      ],
      constraints: [
        {
          type: 'angle_value',
          subjects: ['AB', 'BC'],
          value: 45,
          evidence: { kind: 'visible_mark', markId: 'M1' },
        },
      ],
    });
    expect(validateGeometry(ir).ok).toBe(true);

    ir.constraints[0].value = 135; // the deflection angle, not the interior one
    const result = validateGeometry(ir);
    expect(result.ok).toBe(false);
    expect(
      result.contradictions.some((c: any) => c.rule === 'angle_value'),
    ).toBe(true);
  });

  it('reports angle_value with a point subject as unknown', () => {
    const ir = geometry({
      constraints: [
        {
          type: 'angle_value',
          subjects: ['A', 'BC'],
          value: 90,
          evidence: { kind: 'visible_mark', markId: 'M1' },
        },
      ],
    });
    const result = validateGeometry(ir);
    expect(result.ok).toBe(true);
    expect(
      result.checks.some(
        (c: any) => c.status === 'unknown' && c.rule === 'constraint_subjects',
      ),
    ).toBe(true);
  });

  it('reports absent constraints as unknown', () => {
    const result = validateGeometry(geometry({ constraints: [], marks: [] }));
    expect(result.ok).toBe(true);
    expect(
      result.checks.some(
        (c: any) => c.rule === 'constraints_present' && c.status === 'unknown',
      ),
    ).toBe(true);
  });
});
