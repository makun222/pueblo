import { describe, it, expect } from 'vitest';
import { formatStatus } from '../../../src/channel/channel-command-router';
import type { ChannelSessionStatus } from '../../../src/channel/channel-types';

function baseStatus(overrides: Partial<ChannelSessionStatus> = {}): ChannelSessionStatus {
  return {
    sessionId: 'abcdef123456',
    title: 'R1 会话',
    sessionStatus: 'active',
    taskStatus: 'running',
    goal: '整理 R1',
    outputSummary: '进行中',
    ...overrides,
  };
}

describe('formatStatus · R1 subagent denied tools', () => {
  it('renders a 子代理拒绝 line listing denied tool names when present', () => {
    const text = formatStatus(
      baseStatus({
        deniedSubagentTools: [
          { toolName: 'shell', reason: '审批拒绝' },
          { toolName: 'write_file', reason: '审批拒绝' },
        ],
      }),
    );
    expect(text).toContain('子代理拒绝');
    expect(text).toContain('shell');
    expect(text).toContain('write_file');
  });

  it('omits the 子代理拒绝 line when no denials are recorded', () => {
    expect(formatStatus(baseStatus())).not.toContain('子代理拒绝');
  });

  it('omits the line for an empty denial list (not just undefined)', () => {
    expect(formatStatus(baseStatus({ deniedSubagentTools: [] }))).not.toContain('子代理拒绝');
  });
});
