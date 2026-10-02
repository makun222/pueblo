import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parsePipelineYaml } from '../../src/amber/pipeline.js';
import { buildPhaseInputFromResolvedContext } from '../../src/amber/amber-context.js';
import type { ResolvedAmberContext } from '../../src/amber/amber-context.js';
import type { Phase } from '../../src/amber/amber-types.js';

// meta-pipeline 实际生成的形态：空值 key + 内联空数组 + 嵌套 input.files
const META_LIKE_YAML = `version: "1.0"
name: meta
phases:
  - id: analyze
    name: "Analyze"
    goal: "analyze goal"
    skills: []
    artifactTemplates: []
    dependsOn: []
    input:
      files:
        - .amber/tasks/20260925-120000-amber-init-sample/requirement.md
    output:
      type: file
      path: .amber/tasks/20260925-120000-amber-init-sample/analysis.json
  - id: generate
    name: "Generate"
    goal: "generate goal"
    skills: []
    artifactTemplates: []
    dependsOn:
      - analyze
    input:
      files:
        - .amber/tasks/20260925-120000-amber-init-sample/analysis.json
    output:
      type: file
      path: .amber/tasks/20260925-120000-amber-init-sample/pipeline.yaml
`;

describe('pipeline input 解析', () => {
  it('不再因连续 `key: []` + 嵌套 input 崩溃，且 phase 结构完整', () => {
    const def = parsePipelineYaml(META_LIKE_YAML);
    expect(def.phases).toHaveLength(2);
    expect(def.phases.map((p) => p.id)).toEqual(['analyze', 'generate']);
    // 父对象未被误弹：name/goal 归属正确的 phase
    expect(def.phases[0].name).toBe('Analyze');
    expect(def.phases[1].name).toBe('Generate');
  });

  it('回读 phase.input.files 与 output.path', () => {
    const def = parsePipelineYaml(META_LIKE_YAML);
    expect(def.phases[0].input).toEqual({ files: ['.amber/tasks/20260925-120000-amber-init-sample/requirement.md'] });
    expect(def.phases[0].output).toEqual({ type: 'file', path: '.amber/tasks/20260925-120000-amber-init-sample/analysis.json' });
    expect(def.phases[1].input).toEqual({ files: ['.amber/tasks/20260925-120000-amber-init-sample/analysis.json'] });
  });
});

describe('input → buildPhaseAgentInput 注入链路', () => {
  const makeContext = (puebloPath: string, phases: Phase[]): ResolvedAmberContext => ({
    runContext: {
      runId: 'input-link-test',
      sessionId: 'input-link-test',
      repoPath: puebloPath,
      puebloPath,
      // 任务过程文件读/写基准 —— 测试数据落在 puebloPath 下
      taskDir: puebloPath,
      skillPath: path.join(puebloPath, 'skills'),
      agentTemplate: 'test-agent',
      additionalPrompts: [],
      model: { provider: 'test', name: 'test-model' },
      completedPhases: new Map(),
    },
    agentTemplate: {
      directives: { role: [], goal: [], constraint: [], style: [] },
      systemPrompt: '',
      model: { provider: 'test', name: 'test-model' },
    },
    pipeline: { version: '1.0', name: 'test', phases },
    skills: new Map(),
    artifactTemplates: new Map(),
  });

  it('把 input.files 内容注入 roleDirectives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-input-'));
    try {
      const rel = '.amber/tasks/20260925-120000-amber-init-sample/requirement.md';
      const abs = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'REQUIREMENT_BODY_MARKER', 'utf-8');

      const phase: Phase = {
        id: 'analyze',
        name: 'Analyze',
        goal: 'g',
        skills: [],
        artifactTemplates: [],
        dependsOn: [],
        input: { files: [rel] },
      };

      const input = buildPhaseInputFromResolvedContext(phase, makeContext(tmp, [phase]));
      expect(input.roleDirectives).toContain('##InputFiles');
      expect(input.roleDirectives.join('\n')).toContain('REQUIREMENT_BODY_MARKER');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('文件缺失时降级为 (could not read)，不抛出', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-input-'));
    try {
      const phase: Phase = {
        id: 'analyze',
        name: 'Analyze',
        goal: 'g',
        skills: [],
        artifactTemplates: [],
        dependsOn: [],
        input: { files: ['.amber/tasks/20260925-120000-amber-init-sample/missing.md'] },
      };

      expect(() =>
        buildPhaseInputFromResolvedContext(phase, makeContext(tmp, [phase])),
      ).not.toThrow();
      const input = buildPhaseInputFromResolvedContext(phase, makeContext(tmp, [phase]));
      expect(input.roleDirectives.join('\n')).toContain('(could not read)');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
