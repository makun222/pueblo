// ---------------------------------------------------------------------------
// Contract tests: diagram-read MCP Bridge
// ---------------------------------------------------------------------------
// Drives the real JSON-RPC surface with a fake image engine and fake VLM:
// no network, no image files, no API key.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  parseResponse,
  parseListToolsResult,
  parseCallToolResult,
} from '../../src/mcp/mcp-protocol';

// @ts-expect-error — standalone .mjs module has no declaration file
import { createDiagramReadServer } from '../../mcp/diagram-read-bridge.mjs';

const CIRCUIT_JSON = JSON.stringify({
  summary: 'battery and resistor',
  components: [
    {
      type: 'resistor',
      label: 'R1',
      value: '10 Ω',
      bbox: [0.1, 0.1, 0.2, 0.2],
      orientation: 'horizontal',
      confidence: 0.9,
    },
  ],
  terminals: [],
  crossings_not_connected: [],
  unknowns: [],
  notes: [],
});

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  dirs = [];
});

function makeFixture(handler?: (request: any) => Promise<any>) {
  const dir = mkdtempSync(join(tmpdir(), 'diagram-read-'));
  dirs.push(dir);
  const outputDir = join(dir, 'out');
  let overlayCalls = 0;

  const imageEngine = {
    outputDir,
    async metadata(filePath: string) {
      return {
        path: filePath,
        width: 1000,
        height: 1000,
        sizeBytes: 10,
        sha256: 'deadbeef',
        mime: 'image/png',
        format: 'png',
      };
    },
    async prepareForVision({ filePath }: { filePath: string }) {
      return { path: filePath, width: 1000, height: 1000, cached: true };
    },
    async zoom({ filePath, bbox }: { filePath: string; bbox: number[] }) {
      return {
        path: join(outputDir, 'crop.png'),
        width: 400,
        height: 200,
        bbox,
        scale: 2,
        cached: false,
        sourcePath: filePath,
      };
    },
    async renderOverlay() {
      overlayCalls += 1;
      return {
        path: join(outputDir, 'overlay.png'),
        width: 1000,
        height: 1000,
        cached: false,
      };
    },
  };

  const call = vi.fn(
    handler ??
      (async () => ({
        text: CIRCUIT_JSON,
        provider: 'zhipu',
        model: 'glm-4.6v',
        finishReason: 'stop',
      })),
  );
  const server = createDiagramReadServer({
    allowedRoots: [dir],
    outputDir,
    imageEngine,
    vlm: { call },
  });

  async function rpc(method: string, params?: unknown) {
    return server.handleMessage(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    );
  }

  async function callTool(name: string, args: Record<string, unknown>) {
    const out = await rpc('tools/call', { name, arguments: args });
    const result = parseCallToolResult(parseResponse(out as string)?.result);
    const text = result.content[0]?.text ?? '';
    let json: any = null;
    if (result.content[0]?.type === 'text') {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { result, text, json };
  }

  return {
    dir,
    outputDir,
    server,
    call,
    rpc,
    callTool,
    overlayCalls: () => overlayCalls,
    filePath: join(dir, 'circuit.png'),
  };
}

describe('diagram-read MCP', () => {
  it('answers initialize with the stdio protocol contract', async () => {
    const fixture = makeFixture();
    const out = await fixture.rpc('initialize', {});
    const result = parseResponse(out as string)?.result as any;
    expect(result.protocolVersion).toBe('2024-11-05');
    expect(result.serverInfo.name).toBe('diagram-read');
  });

  it('lists exactly the five M1 tools', async () => {
    const fixture = makeFixture();
    const out = await fixture.rpc('tools/list');
    const tools = parseListToolsResult(parseResponse(out as string)?.result);
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'read_diagram',
      'render_overlay',
      'validate_circuit',
      'validate_geometry',
      'zoom_region',
    ]);
    expect(
      tools.find((tool) => tool.name === 'read_diagram')?.inputSchema.required,
    ).toEqual(['filePath', 'kind']);
  });

  it('reads a diagram, writes an IR sidecar and an overlay', async () => {
    const fixture = makeFixture();
    const { result, json } = await fixture.callTool('read_diagram', {
      filePath: fixture.filePath,
      kind: 'circuit',
    });

    expect(result.isError).toBe(false);
    expect(json.ir.kind).toBe('circuit');
    expect(json.ir.components[0]).toMatchObject({ id: 'R1', type: 'resistor' });
    expect(json.ir.components[0].value).toMatchObject({
      value: 10,
      unit: 'ohm',
    });
    expect(json.validation.ok).toBe(true);
    expect(existsSync(json.irPath)).toBe(true);
    expect(json.overlayPath).toBe(join(fixture.outputDir, 'overlay.png'));
    expect(fixture.overlayCalls()).toBe(1);
  });

  it('maps focus-region coordinates back to the full page', async () => {
    const fixture = makeFixture();
    const { json } = await fixture.callTool('read_diagram', {
      filePath: fixture.filePath,
      kind: 'circuit',
      focus: [0.1, 0.1, 0.2, 0.2],
    });

    expect(fixture.call.mock.calls[0][0].imagePath).toBe(
      join(fixture.outputDir, 'crop.png'),
    );
    expect(json.ir.components[0].bbox).toEqual([0.12, 0.12, 0.04, 0.04]);
    expect(json.ir.regions[0].cropPath).toBe(
      join(fixture.outputDir, 'crop.png'),
    );
  });

  it('repairs invalid JSON with a text-only retry (no second image)', async () => {
    let callCount = 0;
    const fixture = makeFixture(async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          text: 'I think this is a resistor',
          provider: 'zhipu',
          model: 'glm-4.6v',
        };
      }
      return { text: CIRCUIT_JSON, provider: 'zhipu', model: 'glm-4.6v' };
    });

    const { result, json } = await fixture.callTool('read_diagram', {
      filePath: fixture.filePath,
      kind: 'circuit',
    });
    expect(result.isError).toBe(false);
    expect(json.repaired).toBe(true);
    expect(fixture.call).toHaveBeenCalledTimes(2);
    expect(fixture.call.mock.calls[1][0].imagePath).toBeUndefined();
  });

  it('fails the tool call when the model keeps returning non-JSON', async () => {
    const fixture = makeFixture(async () => ({
      text: 'still not json',
      provider: 'zhipu',
      model: 'glm-4.6v',
    }));
    const { result, text } = await fixture.callTool('read_diagram', {
      filePath: fixture.filePath,
      kind: 'circuit',
    });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/not valid JSON/i);
  });

  it('zooms a region and can describe the crop', async () => {
    const fixture = makeFixture(async () => ({
      text: '10 Ω, label R1',
      provider: 'zhipu',
      model: 'glm-4.6v',
    }));
    const { result, json } = await fixture.callTool('zoom_region', {
      filePath: fixture.filePath,
      bbox: [0.1, 0.1, 0.2, 0.2],
      describe: true,
    });
    expect(result.isError).toBe(false);
    expect(json.path).toBe(join(fixture.outputDir, 'crop.png'));
    expect(json.text).toBe('10 Ω, label R1');
    expect(json.parsed).toBeUndefined();
  });

  it('renders an overlay from an inline IR', async () => {
    const fixture = makeFixture();
    const { result, json } = await fixture.callTool('render_overlay', {
      ir: {
        source: { path: fixture.filePath, width: 1000, height: 1000 },
        components: [
          {
            id: 'R1',
            type: 'resistor',
            bbox: [0.1, 0.1, 0.2, 0.2],
            terminals: [],
          },
        ],
        points: [],
        segments: [],
        marks: [],
        nets: [],
        unknowns: [],
      },
    });
    expect(result.isError).toBe(false);
    expect(json.path).toBe(join(fixture.outputDir, 'overlay.png'));
  });

  it('validates a shorted voltage source inline', async () => {
    const fixture = makeFixture();
    const { result, json } = await fixture.callTool('validate_circuit', {
      ir: {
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
        ],
        nets: [{ id: 'N1', terminals: ['BAT1.1', 'BAT1.2'] }],
      },
    });
    expect(result.isError).toBe(false);
    expect(json.ok).toBe(false);
    expect(
      json.contradictions.some((c: any) => c.rule === 'voltage_source_short'),
    ).toBe(true);
  });

  it('rejects a path outside the allowed roots', async () => {
    const fixture = makeFixture();
    const { result, text } = await fixture.callTool('read_diagram', {
      filePath: join(fixture.dir, '..', 'outside.png'),
      kind: 'circuit',
    });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/outside allowed roots/);
    expect(fixture.call).not.toHaveBeenCalled();
  });

  it('applies allowed roots to an inline IR source path', async () => {
    const fixture = makeFixture();
    const { result, text } = await fixture.callTool('render_overlay', {
      ir: {
        source: { path: join(fixture.dir, '..', 'outside.png') },
        components: [],
        points: [],
        segments: [],
        marks: [],
        nets: [],
        unknowns: [],
      },
    });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/outside allowed roots/);
  });

  it('reports an unsupported kind instead of guessing', async () => {
    const fixture = makeFixture();
    const { result, text } = await fixture.callTool('read_diagram', {
      filePath: fixture.filePath,
      kind: 'chart',
    });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/kind/);
  });
});
