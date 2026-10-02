import { describe, it, expect } from 'vitest';
import { SubAgentDenialRegistry } from '../subagent-denial-registry';
import type { ToolDenialRecord } from '../../task-runner';

function denial(toolName: ToolDenialRecord['toolName']): ToolDenialRecord {
  return { toolName, taskId: 'turn', reason: '审批拒绝' };
}

describe('SubAgentDenialRegistry · R1 runtime denial aggregation', () => {
  it('returns empty for unknown sessions', () => {
    expect(new SubAgentDenialRegistry().get('nope')).toEqual([]);
  });

  it('records the latest cumulative list per session (overwrite, not append)', () => {
    const registry = new SubAgentDenialRegistry();
    registry.record('s1', [denial('shell')]);
    registry.record('s1', [denial('shell'), denial('write_file')]);
    expect(registry.get('s1').map((d) => d.toolName)).toEqual(['shell', 'write_file']);
  });

  it('keeps sessions isolated and clears on empty report', () => {
    const registry = new SubAgentDenialRegistry();
    registry.record('s1', [denial('shell')]);
    registry.record('s2', [denial('read_file')]);
    expect(registry.get('s1').map((d) => d.toolName)).toEqual(['shell']);
    expect(registry.get('s2').map((d) => d.toolName)).toEqual(['read_file']);

    registry.record('s1', []);
    expect(registry.get('s1')).toEqual([]);
    expect(registry.get('s2').map((d) => d.toolName)).toEqual(['read_file']);
  });

  it('covers clear()', () => {
    const registry = new SubAgentDenialRegistry();
    registry.record('s1', [denial('shell')]);
    registry.clear('s1');
    expect(registry.get('s1')).toEqual([]);
  });
});
