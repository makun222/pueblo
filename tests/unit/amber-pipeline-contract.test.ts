import { describe, expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { META_PIPELINE, toPipelineDefinition } from '../../src/amber/meta-pipeline.js';
import {
    PipelineConfigSchema,
    parsePipelineConfig,
} from '../../src/amber/pipeline-schema.js';
import { toYaml } from '../../src/amber/pipeline-generator.js';
import { parsePipelineYaml } from '../../src/amber/pipeline.js';
// 契约类型从 barrel 导入：A-1 按 B-1 把它们纳入公开面，这里同时验证导出可达。
import type {
    PipelineConfig,
    PipelineDefinition,
} from '../../src/amber/index.js';

// ============================================================================
// A-1：PipelineConfig 契约 schema 化 + toYaml 无损 round-trip
// ============================================================================

describe('A-1 · PipelineConfig zod 契约', () => {
    test('内置 META_PIPELINE 必须符合契约', () => {
        const result = PipelineConfigSchema.safeParse(META_PIPELINE);
        if (!result.success) {
            throw new Error(
                `META_PIPELINE 违反契约: ${JSON.stringify(result.error.issues, null, 2)}`,
            );
        }
        expect(result.success).toBe(true);
    });

    test('缺失 phases 的 manifest 被拒绝', () => {
        const bad = { pipeline: { name: 'x' } };
        expect(PipelineConfigSchema.safeParse(bad).success).toBe(false);
    });

    test('pipeline.name 为空字符串被拒绝', () => {
        const bad = { pipeline: { name: '' }, phases: {} };
        expect(PipelineConfigSchema.safeParse(bad).success).toBe(false);
    });

    test('未知字段被剥离（产出规范化契约子集）', () => {
        const normalized = parsePipelineConfig({
            pipeline: { name: 'x', bogus: 1 },
            phases: { a: { prompt: 'p', bogus: true } },
            extra: 1,
        });
        expect(normalized).toEqual({ pipeline: { name: 'x' }, phases: { a: { prompt: 'p' } } });
    });

    test('合法最小 manifest 可通过并保持形状', () => {
        const cfg: PipelineConfig = { pipeline: { name: 'x' }, phases: {} };
        expect(parsePipelineConfig(cfg)).toEqual(cfg);
    });
});

describe('A-1 · toYaml 无损 round-trip', () => {
    test('META_PIPELINE 转 definition 后 yaml round-trip 深层等值', () => {
        const def: PipelineDefinition = toPipelineDefinition(META_PIPELINE);
        expect(parseYaml(toYaml(def))).toEqual(def);
    });

    test('多行 goal（含冒号/代码块/引号）逐字保真', () => {
        const def: PipelineDefinition = toPipelineDefinition(META_PIPELINE);
        const parsed = parseYaml(toYaml(def)) as PipelineDefinition;

        const srcGoal = def.phases.find((p) => p.id === 'analyze')!.goal;
        const outGoal = parsed.phases.find((p) => p.id === 'analyze')!.goal;

        expect(srcGoal).toContain('\n'); // 前置条件：确实是多行
        expect(outGoal).toBe(srcGoal);
    });

    test('input.files / output.path 不丢失（原手写 toYaml 的断链回归）', () => {
        const def: PipelineDefinition = toPipelineDefinition(META_PIPELINE);
        const parsed = parseYaml(toYaml(def)) as PipelineDefinition;
        const analyze = parsed.phases.find((p) => p.id === 'analyze')!;

        expect(analyze.input?.files).toEqual(['.amber/tasks/requirement.md']);
        expect(analyze.output?.path).toBe('.amber/tasks/analysis.json');
    });

    test('name 含特殊字符、goal 含 YAML 敏感序列时仍无损', () => {
        const tricky: PipelineDefinition = {
            version: '1.0',
            name: 'weird:name #1',
            phases: [
                {
                    id: 'p1',
                    name: 'P1',
                    goal: 'line1\nline2: "quoted" & more\n  - looks like a list item',
                    skills: [],
                    artifactTemplates: [],
                    dependsOn: [],
                },
            ],
        };
        expect(parseYaml(toYaml(tricky))).toEqual(tricky);
    });
});

// ============================================================================
// C-3：phase 级 description / agentTemplate / skillTemplate / input.text
// 生成（toPipelineDefinition）与解析（parsePipelineYaml）两侧闭环
// ============================================================================

describe('C-3 · phase 字段补全（生成 + 解析闭环）', () => {
    const config: PipelineConfig = {
        pipeline: { name: 'c3', version: '1.0' },
        phases: {
            build: {
                description: '构建阶段：编译并产出制品',
                agentTemplate: 'code-master',
                skillTemplate: 'builder',
                prompt: 'run build',
                input: { text: 'inline body', files: ['.amber/tasks/20260925-120000-amber-init-sample/analysis.json'] },
            },
            bare: { prompt: 'nothing extra' },
        },
    };

    test('toPipelineDefinition 透传三字段与 input.text；未声明的 phase 不产生空字段', () => {
        const def = toPipelineDefinition(config);
        const build = def.phases.find((p) => p.id === 'build')!;
        expect(build.description).toBe('构建阶段：编译并产出制品');
        expect(build.agentTemplate).toBe('code-master');
        expect(build.skillTemplate).toBe('builder');
        expect(build.input?.text).toBe('inline body');

        const bare = def.phases.find((p) => p.id === 'bare')!;
        expect(bare.description).toBeUndefined();
        expect(bare.agentTemplate).toBeUndefined();
        expect(bare.skillTemplate).toBeUndefined();
        expect(bare.input).toBeUndefined();
    });

    test('经 toYaml → parsePipelineYaml 回读后四字段无损（原字段漂移回归）', () => {
        const reparsed = parsePipelineYaml(toYaml(toPipelineDefinition(config)));
        const build = reparsed.phases.find((p) => p.id === 'build')!;
        expect(build.description).toBe('构建阶段：编译并产出制品');
        expect(build.agentTemplate).toBe('code-master');
        expect(build.skillTemplate).toBe('builder');
        expect(build.input?.text).toBe('inline body');
        // 既有 input.files 不应因新增 text 分支而丢链
        expect(build.input?.files).toEqual(['.amber/tasks/20260925-120000-amber-init-sample/analysis.json']);
    });

    test('仅含 input.text 的 phase 也满足 input 门控（不被当作空 input 丢弃）', () => {
        const reparsed = parsePipelineYaml(
            toYaml(toPipelineDefinition({ pipeline: { name: 't' }, phases: { p: { input: { text: 'x' } } } })),
        );
        expect(reparsed.phases[0].input?.text).toBe('x');
    });
});
