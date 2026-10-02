import { describe, expect, test, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generatePipeline } from '../../src/amber/pipeline-generator.js';
import { parsePipelineYamlFile } from '../../src/amber/pipeline.js';
import { AMBER_WORK_DIR, toPosixPath } from '../../src/amber/meta-pipeline.js';

// 往返测试：generatePipeline 写出的 meta-pipeline.yaml 必须能被运行时解析器
// (parsePipelineYamlFile) 无损读回，否则 meta-pipeline 的两阶段管道无法成立。
describe('meta-pipeline round-trip', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-gen-test-'));

    afterAll(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('meta-pipeline.yaml 可被运行时解析器无损读回（含 output）', async () => {
        const result = await generatePipeline({
            requirement: '重构 src/foo 的解析逻辑并补充测试',
            repoPath: tmpRoot,
            outputDir: 'case-1',
        });

        // 需求文件与 meta-pipeline 文件应落盘
        expect(fs.existsSync(result.requirementPath)).toBe(true);
        expect(fs.existsSync(result.metaPipelinePath)).toBe(true);

        const parsed = parsePipelineYamlFile(result.metaPipelinePath);
        expect(parsed.phases.length).toBe(2);

        const analyze = parsed.phases.find((p) => p.id === 'analyze');
        const generate = parsed.phases.find((p) => p.id === 'generate');
        expect(analyze).toBeTruthy();
        expect(generate).toBeTruthy();

        // goal(多行 prompt) 必须完整读回
        expect(analyze!.goal).toContain('Pipeline Designer');
        expect(generate!.goal).toContain('Pipeline Generator');

        // Phase 间依赖必须保留
        expect(generate!.dependsOn).toContain('analyze');

        // output 必须保留（meta-pipeline 管路的产物契约），基准平移到实际 outputDir
        expect(analyze!.output?.path).toBe('case-1/analysis.json');
        expect(generate!.output?.path).toBe('case-1/pipeline.yaml');
        // input.files 未被运行期解析器读回，直接校验落盘 YAML 的契约文本
        const yamlText = fs.readFileSync(result.metaPipelinePath, 'utf-8');
        expect(yamlText).toContain('case-1/requirement.md');
        expect(yamlText).toContain('case-1/analysis.json');
        expect(yamlText).not.toContain('.amber/init/');

        // 契约路径与真实落盘位置必须一致（契约统一使用 POSIX 风格）
        expect(toPosixPath(path.relative(tmpRoot, result.requirementPath))).toBe('case-1/requirement.md');
        expect(toPosixPath(path.relative(tmpRoot, result.metaPipelinePath))).toBe('case-1/meta-pipeline.yaml');
        expect(toPosixPath(path.relative(tmpRoot, result.pipelinePath))).toBe('case-1/pipeline.yaml');
    });

    test('声明物料 → analyze/generate 的 input.materials 落盘并可读回（§6.3）', async () => {
        const result = await generatePipeline({
            requirement: '按规范重构解析器',
            repoPath: tmpRoot,
            outputDir: 'case-materials',
            materials: [
                { id: 'req', kind: 'requirement-spec', path: 'docs/req.md', required: true },
                { id: 'std', kind: 'code-standard', path: 'docs/std.md' },
            ],
        });

        const yamlText = fs.readFileSync(result.metaPipelinePath, 'utf-8');
        expect(yamlText).toContain('req');
        expect(yamlText).toContain('requirement-spec');
        expect(yamlText).toContain('docs/std.md');
    });

    test('缺省工作根落到每任务目录 AMBER_WORK_DIR/<taskId>（两个 CLI 入口共用）', async () => {
        const result = await generatePipeline({
            requirement: '默认目录用例',
            repoPath: tmpRoot,
        });

        // D1/D2/D4：缺省不再是扁平 .amber/tasks，而是 .amber/tasks/<taskId>/...
        const relReq = toPosixPath(path.relative(tmpRoot, result.requirementPath));
        expect(relReq).toMatch(
            new RegExp(`^${AMBER_WORK_DIR.replace(/\./g, '\\.')}/[^/]+/requirement\\.md$`),
        );

        // taskDirRel 即 `.amber/tasks/<taskId>`，缺省输出根
        const taskDirRel = toPosixPath(path.dirname(relReq));
        expect(taskDirRel).toBe(`${AMBER_WORK_DIR}/` + relReq.split('/')[2]);
        expect(toPosixPath(path.relative(tmpRoot, result.pipelinePath))).toBe(
            `${taskDirRel}/pipeline.yaml`,
        );

        const parsed = parsePipelineYamlFile(result.metaPipelinePath);
        const analyze = parsed.phases.find((p) => p.id === 'analyze');
        const generate = parsed.phases.find((p) => p.id === 'generate');
        expect(analyze!.output?.path).toBe(`${taskDirRel}/analysis.json`);
        expect(generate!.output?.path).toBe(`${taskDirRel}/pipeline.yaml`);
    });
});