/**
 * CLI 自主审批开关映射（D3 遗留项）：
 * `--yes` / `--allow-tools` → 强制放行；`--ask-tools` → 升级为人工提示。
 */
import { describe, it, expect } from 'vitest';

import { resolveAutonomousToolOptions } from '../../src/cli/index';

describe('resolveAutonomousToolOptions — 自主审批 CLI 开关映射', () => {
  it('--yes 强制放行', () => {
    expect(resolveAutonomousToolOptions({ yes: true })).toEqual({
      allowAutonomousTools: true,
    });
  });

  it('--allow-tools 强制放行', () => {
    expect(resolveAutonomousToolOptions({ allowTools: true })).toEqual({
      allowAutonomousTools: true,
    });
  });

  it('--ask-tools 升级为人工提示', () => {
    expect(resolveAutonomousToolOptions({ askTools: true })).toEqual({
      promptAutonomousTools: true,
    });
  });

  it('放行优先于提示（同时给出时以放行为准）', () => {
    expect(resolveAutonomousToolOptions({ yes: true, askTools: true })).toEqual({
      allowAutonomousTools: true,
    });
    expect(resolveAutonomousToolOptions({ allowTools: true, askTools: true })).toEqual({
      allowAutonomousTools: true,
    });
  });

  it('未提供任何开关 → 不覆盖默认策略', () => {
    expect(resolveAutonomousToolOptions(undefined)).toEqual({});
    expect(resolveAutonomousToolOptions({})).toEqual({});
  });

  it('显式 false 不改变默认策略', () => {
    expect(
      resolveAutonomousToolOptions({ yes: false, allowTools: false, askTools: false }),
    ).toEqual({});
  });
});
