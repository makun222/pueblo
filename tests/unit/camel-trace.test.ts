import { describe, it, expect } from 'vitest';

import { compactPreview, digestStepResult } from '../../src/agent/camel/camel-trace.js';
import type { ProviderStepResult } from '../../src/providers/provider-adapter.js';

describe('camel-trace / digestStepResult', () => {
  it('final 有正文：outputChars > 0 且 reasoningOnly=false，并透传 finishReason', () => {
    const result: ProviderStepResult = {
      type: 'final',
      outputSummary: 'done',
      reasoningContent: 'reasoning...',
      finishReason: 'stop',
    };

    const digest = digestStepResult(result);

    expect(digest.type).toBe('final');
    expect(digest.outputChars).toBe(4);
    expect(digest.reasoningChars).toBe('reasoning...'.length);
    expect(digest.finishReason).toBe('stop');
    expect(digest.reasoningOnly).toBe(false);
  });

  it('reasoning-only（空回合判据）：outputChars=0、reasoningChars>0、reasoningOnly=true', () => {
    const result: ProviderStepResult = {
      type: 'final',
      outputSummary: '',
      reasoningContent: 'only reasoning, no content',
      finishReason: 'length',
    };

    const digest = digestStepResult(result);

    expect(digest.outputChars).toBe(0);
    expect(digest.reasoningChars).toBeGreaterThan(0);
    expect(digest.finishReason).toBe('length');
    expect(digest.reasoningOnly).toBe(true);
  });

  it('final 既无正文也无推理：reasoningOnly=false', () => {
    const result: ProviderStepResult = { type: 'final', outputSummary: '' };

    const digest = digestStepResult(result);

    expect(digest.reasoningOnly).toBe(false);
    expect(digest.reasoningChars).toBe(0);
    expect(digest.finishReason).toBeUndefined();
  });

  it('tool-call 变体缺少诊断字段时不抛错，finishReason 为 undefined', () => {
    const result: ProviderStepResult = {
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'read',
      args: { path: 'a.ts' },
    };

    const digest = digestStepResult(result);

    expect(digest.type).toBe('tool-call');
    expect(digest.toolName).toBe('read');
    expect(digest.reasoningChars).toBe(0);
    expect(digest.finishReason).toBeUndefined();
  });
});

describe('camel-trace / compactPreview', () => {
  it('折叠空白并截断超长文本', () => {
    expect(compactPreview('  a\n b  ')).toBe('a b');

    const truncated = compactPreview('x'.repeat(100), 10);
    expect(truncated.startsWith('x'.repeat(10))).toBe(true);
    expect(truncated).toContain('+90 chars');
  });
});
