import { describe, expect, test } from 'vitest';

import { parsePipelineYaml } from '../../src/amber/pipeline.js';
import type { PipelineDefinition } from '../../src/amber/amber-types.js';

// ============================================================================
// A-2 收尾：YAML 边界用例集
//
// 这些用例在自研逐行解析器时代无法通过（块标量、引号转义、行内 flow、注释、
// 空值 key）。A-2 改用成熟 `yaml` 包并移除 unwrap workaround 后，作为回归门。
// ============================================================================

function firstPhase(p: PipelineDefinition) {
    return p.phases[0];
}

describe('parsePipelineYaml — YAML 边界构造', () => {
    test('块标量 |- 保留换行且不附加尾随换行', () => {
        const yamlText = [
            'version: "1.0"',
            'name: block-scalar',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: |-',
            '      line1',
            '      line2: with colon',
            '      - looks like list',
            '    skills: []',
            '    dependsOn: []',
            '',
        ].join('\n');

        const phase = firstPhase(parsePipelineYaml(yamlText));
        expect(phase.id).toBe('p1');
        expect(phase.goal).toBe('line1\nline2: with colon\n- looks like list');
    });

    test('块标量 | 保留尾随换行', () => {
        const yamlText = [
            'version: "1.0"',
            'name: block-scalar-keep',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: |',
            '      first',
            '      second',
            '    skills: []',
            '    dependsOn: []',
            '',
        ].join('\n');

        const phase = firstPhase(parsePipelineYaml(yamlText));
        expect(phase.goal).toBe('first\nsecond\n');
    });

    test('块标量 > 折叠为单行并保留尾随换行', () => {
        const yamlText = [
            'version: "1.0"',
            'name: folded',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: >',
            '      first line',
            '      second line',
            '    skills: []',
            '    dependsOn: []',
            '',
        ].join('\n');

        const phase = firstPhase(parsePipelineYaml(yamlText));
        expect(phase.goal).toBe('first line second line\n');
    });

    test('双引号内的转义（引号 / 反斜杠 / 冒号）被还原', () => {
        const yamlText = [
            'version: "1.0"',
            'name: "quoted: \\"weird\\" name"',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: "He said \\"hi\\" and used C:\\\\path"',
            '    skills: []',
            '    dependsOn: []',
            '',
        ].join('\n');

        const p = parsePipelineYaml(yamlText);
        expect(p.name).toBe('quoted: "weird" name');
        expect(firstPhase(p).goal).toBe('He said "hi" and used C:\\path');
    });

    test('单引号字符串内的双单引号转义为单个单引号', () => {
        const yamlText = [
            "version: '1.0'",
            "name: 'it''s fine'",
            'phases:',
            '  - id: p1',
            '    name: P1',
            "    goal: 'single quoted'",
            '    skills: []',
            '    dependsOn: []',
            '',
        ].join('\n');

        const p = parsePipelineYaml(yamlText);
        expect(p.name).toBe("it's fine");
        expect(firstPhase(p).goal).toBe('single quoted');
    });

    test('行内 flow 列表（skills / dependsOn）被解析为数组', () => {
        const yamlText = [
            'version: "1.0"',
            'name: flow-list',
            'phases:',
            '  - id: phase-a',
            '    name: A',
            '    goal: a',
            '    skills: []',
            '    dependsOn: []',
            '  - id: phase-b',
            '    name: B',
            '    goal: b',
            '    skills: [analysis, code-generation]',
            '    artifactTemplates: [task-stream-a, task-stream-b]',
            '    dependsOn: [phase-a]',
            '',
        ].join('\n');

        const phases = parsePipelineYaml(yamlText).phases;
        expect(phases[1].skills).toEqual(['analysis', 'code-generation']);
        expect(phases[1].artifactTemplates).toEqual(['task-stream-a', 'task-stream-b']);
        expect(phases[1].dependsOn).toEqual(['phase-a']);
    });

    test('行内 flow 映射（output）被解析为对象', () => {
        const yamlText = [
            'version: "1.0"',
            'name: flow-map',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: g',
            '    skills: []',
            '    dependsOn: []',
            '    output: { type: file, path: .amber/tasks/20260925-120000-amber-init-sample/out.json }',
            '',
        ].join('\n');

        expect(firstPhase(parsePipelineYaml(yamlText)).output).toEqual({
            type: 'file',
            path: '.amber/tasks/20260925-120000-amber-init-sample/out.json',
        });
    });

    test('行内与整行注释被忽略且不污染标量', () => {
        const yamlText = [
            '# 顶层注释',
            'version: "1.0" # 版本',
            'name: commented',
            'phases:',
            '  - id: p1 # phase id',
            '    name: P1',
            '    goal: plain goal # trailing comment',
            '    skills: [] # no skills',
            '    dependsOn: []',
            '',
        ].join('\n');

        const phase = firstPhase(parsePipelineYaml(yamlText));
        expect(phase.id).toBe('p1');
        expect(phase.goal).toBe('plain goal');
    });

    test('空值 key（null）规范化为空数组 / undefined', () => {
        const yamlText = [
            'version: "1.0"',
            'name: null-keys',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: g',
            '    skills:',
            '    artifactTemplates:',
            '    dependsOn:',
            '    output:',
            '',
        ].join('\n');

        const phase = firstPhase(parsePipelineYaml(yamlText));
        expect(phase.skills).toEqual([]);
        expect(phase.artifactTemplates).toEqual([]);
        expect(phase.dependsOn).toEqual([]);
        expect(phase.output).toBeUndefined();
    });

    test('input.files 支持块标量列表 / flow / 空值三种写法', () => {
        const yamlText = [
            'version: "1.0"',
            'name: input-files',
            'phases:',
            '  - id: p1',
            '    name: P1',
            '    goal: g',
            '    input:',
            '      files:',
            '        - .amber/tasks/20260925-120000-amber-init-sample/a.md',
            '        - .amber/tasks/20260925-120000-amber-init-sample/b.md',
            '    skills: []',
            '    dependsOn: []',
            '  - id: p2',
            '    name: P2',
            '    goal: g',
            '    input: { files: [.amber/tasks/20260925-120000-amber-init-sample/c.md] }',
            '    skills: []',
            '    dependsOn: []',
            '  - id: p3',
            '    name: P3',
            '    goal: g',
            '    input:',
            '    skills: []',
            '    dependsOn: []',
            '',
        ].join('\n');

        const phases = parsePipelineYaml(yamlText).phases;
        expect(phases[0].input?.files).toEqual(['.amber/tasks/20260925-120000-amber-init-sample/a.md', '.amber/tasks/20260925-120000-amber-init-sample/b.md']);
        expect(phases[1].input?.files).toEqual(['.amber/tasks/20260925-120000-amber-init-sample/c.md']);
        expect(phases[2].input).toBeUndefined();
    });

    test('pipeline: 包装键仍被解包', () => {
        const yamlText = [
            'pipeline:',
            '  version: "1.0"',
            '  name: wrapped',
            '  phases:',
            '    - id: p1',
            '      name: P1',
            '      goal: g',
            '      skills: []',
            '      dependsOn: []',
            '',
        ].join('\n');

        const p = parsePipelineYaml(yamlText);
        expect(p.name).toBe('wrapped');
        expect(p.phases).toHaveLength(1);
    });

    test('顶层非映射对象时抛出明确错误', () => {
        expect(() => parsePipelineYaml('- just\n- a\n- list\n')).toThrow(
            /YAML/,
        );
    });
});
