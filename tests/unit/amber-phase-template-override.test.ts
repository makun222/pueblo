import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildPhaseInputFromResolvedContext } from '../../src/amber/amber-context.js';
import type { ResolvedAmberContext } from '../../src/amber/amber-context.js';
import type { Phase, ParsedSkill } from '../../src/amber/amber-types.js';

// ---------------------------------------------------------------------------
// 测试夹具：真实落盘 .amber/agent-template/<name>/agent.md
// ---------------------------------------------------------------------------

const DEFAULT_MD = `## Role Directives
- DEFAULT_ROLE_MARKER
`;

const ALT_MD = `## Role Directives
- ALT_ROLE_MARKER
`;

const OVERRIDE_MD = `## Role Directives
- OVERRIDE_ROLE_MARKER
`;

function writeAgentMd(puebloPath: string, name: string, body: string): void {
  const dir = path.join(puebloPath, '.amber', 'agent-template', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.md'), body, 'utf-8');
}

function skill(name: string, summary: string): ParsedSkill {
  return { name, summary } as unknown as ParsedSkill;
}

function makeContext(
  puebloPath: string,
  phases: Phase[],
  skills: Map<string, ParsedSkill> = new Map(),
): ResolvedAmberContext {
  return {
    runContext: {
      sessionId: 'phase-template-override-test',
      repoPath: puebloPath,
      puebloPath,
      skillPath: path.join(puebloPath, 'skills'),
      completedPhases: new Map(),
      additionalPrompts: [],
    },
    agentTemplate: {
      directives: { role: ['DEFAULT_AGENT_MARKER'], goal: [], constraint: [], style: [] },
      systemPrompt: '',
      model: { provider: 'test', name: 'test-model' },
    },
    pipeline: { version: '1.0', name: 'test', phases },
    skills,
    artifactTemplates: new Map(),
  } as unknown as ResolvedAmberContext;
}

function phase(overrides: Partial<Phase>): Phase {
  return {
    id: 'p1',
    name: 'P1',
    goal: 'g',
    skills: [],
    artifactTemplates: [],
    dependsOn: [],
    ...overrides,
  };
}

function withTmp(fn: (tmp: string) => void): void {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-phase-template-'));
  try {
    fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const joined = (ctx: ResolvedAmberContext, p: Phase): string =>
  buildPhaseInputFromResolvedContext(p, ctx).roleDirectives.join('\n');

// ---------------------------------------------------------------------------

describe('phase.agentTemplate / skillTemplate 执行期消费（C-3）', () => {
  it('agentTemplate 覆盖默认模板的 directives', () => {
    withTmp((tmp) => {
      writeAgentMd(tmp, 'alt', ALT_MD);
      const p = phase({ agentTemplate: 'alt' });
      const text = joined(makeContext(tmp, [p]), p);
      expect(text).toContain('ALT_ROLE_MARKER');
      expect(text).not.toContain('DEFAULT_AGENT_MARKER');
    });
  });

  it('优先级：overrideTemplate 路径 > agentTemplate 模板名 > 默认模板', () => {
    withTmp((tmp) => {
      writeAgentMd(tmp, 'alt', ALT_MD);
      const overrideRel = 'custom/override.md';
      const overrideAbs = path.join(tmp, overrideRel);
      fs.mkdirSync(path.dirname(overrideAbs), { recursive: true });
      fs.writeFileSync(overrideAbs, OVERRIDE_MD, 'utf-8');

      // 仅 agentTemplate：用 alt
      const p1 = phase({ agentTemplate: 'alt' });
      expect(joined(makeContext(tmp, [p1]), p1)).toContain('ALT_ROLE_MARKER');

      // 两者共存：overrideTemplate 胜出
      const p2 = phase({ agentTemplate: 'alt', overrideTemplate: overrideRel });
      const text = joined(makeContext(tmp, [p2]), p2);
      expect(text).toContain('OVERRIDE_ROLE_MARKER');
      expect(text).not.toContain('ALT_ROLE_MARKER');

      // 都未设置：回退默认模板
      const p3 = phase({});
      expect(joined(makeContext(tmp, [p3]), p3)).toContain('DEFAULT_AGENT_MARKER');
    });
  });

  it('skillTemplate 主 skill 并入 phase.skills（去重、置前）', () => {
    withTmp((tmp) => {
      const skills = new Map<string, ParsedSkill>([
        ['core-skill', skill('core-skill', 'CORE_SUMMARY')],
        ['extra-skill', skill('extra-skill', 'EXTRA_SUMMARY')],
      ]);
      const p = phase({ skills: ['extra-skill'], skillTemplate: 'core-skill' });
      const text = joined(makeContext(tmp, [p], skills), p);

      expect(text).toContain('- core-skill: CORE_SUMMARY');
      expect(text).toContain('- extra-skill: EXTRA_SUMMARY');
      // 主 skill 置前
      expect(text.indexOf('core-skill')).toBeLessThan(text.indexOf('extra-skill'));

      // 去重：phase.skills 已含同一主 skill 时不重复出现
      const p2 = phase({ skills: ['core-skill'], skillTemplate: 'core-skill' });
      const text2 = joined(makeContext(tmp, [p2], skills), p2);
      expect(text2.split('core-skill').length - 1).toBe(1);
    });
  });

  it('skillTemplate 未命中已解析 skill 时 fail-fast 抛错', () => {
    withTmp((tmp) => {
      const p = phase({ skillTemplate: 'missing-skill' });
      expect(() => buildPhaseInputFromResolvedContext(p, makeContext(tmp, [p]))).toThrow(
        /skillTemplate 'missing-skill' not found/,
      );
    });
  });

  it('回归：未设置 agentTemplate/skillTemplate 时行为与基线一致', () => {
    withTmp((tmp) => {
      const skills = new Map<string, ParsedSkill>([['s1', skill('s1', 'S1_SUMMARY')]]);
      const p = phase({ skills: ['s1'] });
      const text = joined(makeContext(tmp, [p], skills), p);
      expect(text).toContain('DEFAULT_AGENT_MARKER');
      expect(text).toContain('- s1: S1_SUMMARY');
    });
  });
});
