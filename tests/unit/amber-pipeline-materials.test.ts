import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parsePipelineYaml } from '../../src/amber/pipeline.js';
import { buildPhaseInputFromResolvedContext } from '../../src/amber/amber-context.js';
import type { ResolvedAmberContext } from '../../src/amber/amber-context.js';
import {
    phaseMaterialSegment,
    materialSegment,
    resolvePhaseMaterials,
} from '../../src/amber/material-resolver.js';
import { toPipelineDefinition } from '../../src/amber/meta-pipeline.js';
import type { Phase, PipelineConfig } from '../../src/amber/amber-types.js';

// ---------------------------------------------------------------------------
// A-3：input.materials[] 声明式数据流 + 失败语义
// ---------------------------------------------------------------------------

const MATERIALS_YAML = `version: "1.0"
name: materials-demo
phases:
  - id: build
    name: "Build"
    goal: "build goal"
    skills: []
    artifactTemplates: []
    dependsOn: []
    input:
      materials:
        - id: req
          kind: requirement-spec
          path: .amber/tasks/20260925-120000-amber-init-sample/materials/requirement.md
          required: true
        - id: ui
          kind: uiue-spec
          path: .amber/tasks/20260925-120000-amber-init-sample/materials/uiue.md
        - id: arch
          kind: architecture
          path: .amber/tasks/20260925-120000-amber-init-sample/materials/architecture.md
      sources:
        - phase: analyze
          type: text
`;

function makeContext(puebloPath: string, phases: Phase[]): ResolvedAmberContext {
    return {
        runContext: {
            runId: 'materials-test',
            sessionId: 'materials-test',
            repoPath: puebloPath,
            puebloPath,
            // 任务过程文件（materials/artifacts）读/写基准 —— 测试数据落在 puebloPath 下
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
    };
}

describe('A-3 parsePhases 回读 input.materials / input.sources', () => {
    it('回读多个 kind 物料（含 required）与 sources', () => {
        const def = parsePipelineYaml(MATERIALS_YAML);
        const phase = def.phases[0];
        expect(phase.input?.materials).toHaveLength(3);
        expect(phase.input?.materials?.[0]).toMatchObject({
            id: 'req',
            kind: 'requirement-spec',
            path: '.amber/tasks/20260925-120000-amber-init-sample/materials/requirement.md',
            required: true,
        });
        expect(phase.input?.materials?.[1].id).toBe('ui');
        expect(phase.input?.sources).toEqual([{ phase: 'analyze', type: 'text' }]);
    });

    it('非法 material（kind 越界）抛错并指认 phase + 下标', () => {
        const bad = `version: "1.0"
name: bad
phases:
  - id: p1
    name: "P1"
    goal: g
    skills: []
    artifactTemplates: []
    dependsOn: []
    input:
      materials:
        - id: x
          kind: not-a-kind
          path: some.md
`;
        expect(() => parsePipelineYaml(bad)).toThrow(/input\.materials\[0\]/);
    });
});

describe('A-3 kind → 注入段映射（§6.2）', () => {
    it('默认映射：requirement/uiue→goal-acceptance, design→design-constraint, code/arch→implementation', () => {
        expect(phaseMaterialSegment('requirement-spec')).toBe('goal-acceptance');
        expect(phaseMaterialSegment('uiue-spec')).toBe('goal-acceptance');
        expect(phaseMaterialSegment('design-spec')).toBe('design-constraint');
        expect(phaseMaterialSegment('code-standard')).toBe('implementation-standard');
        expect(phaseMaterialSegment('architecture')).toBe('implementation-standard');
        expect(phaseMaterialSegment('image')).toBe('none');
    });

    it('显式 inject 覆盖 kind 派生值', () => {
        expect(
            materialSegment({ id: 'a', kind: 'requirement-spec', path: 'a.md', inject: 'none' }),
        ).toBe('none');
    });
});

describe('A-3 resolvePhaseMaterials（IO/语义分离）', () => {
    it('区分 present 与 missing（缺失不抛错，交由调用方判定）', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-mat-'));
        try {
            fs.writeFileSync(path.join(tmp, 'req.md'), 'REQ_BODY');
            const { resolved, missing } = resolvePhaseMaterials(
                [
                    { id: 'req', kind: 'requirement-spec', path: 'req.md', required: true },
                    { id: 'opt', kind: 'design-spec', path: 'opt.md' },
                ],
                tmp,
            );
            expect(resolved.map(r => r.content)).toEqual(['REQ_BODY']);
            expect(resolved[0].segment).toBe('goal-acceptance');
            expect(missing).toHaveLength(1);
            expect(missing[0].material.id).toBe('opt');
            expect(missing[0].reason).toBe('missing');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe('A-3 buildPhaseAgentInput 注入与失败语义', () => {
    it('物料按段注入 roleDirectives，且标注 material id', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-mat-inj-'));
        try {
            fs.mkdirSync(path.join(tmp, 'materials'), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'materials/req.md'), 'REQUIREMENT_BODY_MARKER');
            fs.writeFileSync(path.join(tmp, 'materials/arch.md'), 'ARCHITECTURE_BODY_MARKER');

            const phase: Phase = {
                id: 'build',
                name: 'Build',
                goal: 'g',
                skills: [],
                artifactTemplates: [],
                dependsOn: [],
                input: {
                    materials: [
                        { id: 'req', kind: 'requirement-spec', path: 'materials/req.md', required: true },
                        { id: 'arch', kind: 'architecture', path: 'materials/arch.md' },
                    ],
                },
            };

            const input = buildPhaseInputFromResolvedContext(phase, makeContext(tmp, [phase]));
            const joined = input.roleDirectives.join('\n');
            expect(joined).toContain('## Materials');
            expect(joined).toContain('### goal-acceptance');
            expect(joined).toContain('### implementation-standard');
            expect(joined).toContain('REQUIREMENT_BODY_MARKER');
            expect(joined).toContain('ARCHITECTURE_BODY_MARKER');
            expect(joined).toContain('<!-- material: req -->');
            // 段内物料不得落到 files 通道
            expect(joined).not.toContain('##InputFiles');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('required 物料缺失 → 抛错并指认 id', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-mat-req-'));
        try {
            const phase: Phase = {
                id: 'build',
                name: 'Build',
                goal: 'g',
                skills: [],
                artifactTemplates: [],
                dependsOn: [],
                input: {
                    materials: [
                        { id: 'req', kind: 'requirement-spec', path: 'missing-req.md', required: true },
                    ],
                },
            };
            expect(() =>
                buildPhaseInputFromResolvedContext(phase, makeContext(tmp, [phase])),
            ).toThrow(/缺失必需物料.*req/);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('可选物料缺失 → 不抛错，run 继续', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-mat-opt-'));
        try {
            const phase: Phase = {
                id: 'build',
                name: 'Build',
                goal: 'g',
                skills: [],
                artifactTemplates: [],
                dependsOn: [],
                input: {
                    materials: [{ id: 'opt', kind: 'design-spec', path: 'missing-opt.md' }],
                },
            };
            expect(() =>
                buildPhaseInputFromResolvedContext(phase, makeContext(tmp, [phase])),
            ).not.toThrow();
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe('A-3 toPipelineDefinition 透传 input.materials（path 平移）', () => {
    it('materials.path 随 outputDir/workDir 平移', () => {
        const config = {
            pipeline: { name: 'm', version: '1.0', outputDir: '.amber/tasks/20260925-120000-amber-init-sample' },
            phases: {
                analyze: {
                    prompt: 'p',
                    input: {
                        materials: [
                            {
                                id: 'req',
                                kind: 'requirement-spec',
                                path: '.amber/tasks/20260925-120000-amber-init-sample/materials/req.md',
                                required: true,
                            },
                        ],
                    },
                },
            },
        } as unknown as PipelineConfig;

        const def = toPipelineDefinition(config, { workDir: '.amber/alt' });
        expect(def.phases[0].input?.materials?.[0]).toMatchObject({
            id: 'req',
            kind: 'requirement-spec',
            required: true,
            path: '.amber/alt/materials/req.md',
        });
    });
});
