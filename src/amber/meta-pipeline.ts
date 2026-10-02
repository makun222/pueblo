import type {
    Material,
    Phase,
    PhaseConfig,
    PipelineConfig,
    PipelineDefinition,
} from './amber-types.js';
import { AMBER_TASKS_DIR } from './task-workspace.js';

/**
 * Amber 任务根目录（相对仓库根）—— 单一真源，别名 task-workspace 的 AMBER_TASKS_DIR。
 *
 * META_PIPELINE 的 input/output 契约以它为基础基准；generatePipeline 在缺省
 * outputDir 时把每任务目录落到 `${AMBER_WORK_DIR}/<taskId>`（D1/D2/D4），
 * 避免第二次任务覆写第一次的过程文件，也不再使用历史 `.amber/init` 单例目录。
 */
export const AMBER_WORK_DIR = AMBER_TASKS_DIR;

/** 归一化为 POSIX 风格路径，保证 YAML 契约跨平台一致 */
export function toPosixPath(p: string): string {
    return p.replace(/\\/g, '/');
}

/** 工作根下的路径契约（全部相对仓库根） */
export interface WorkPaths {
    dir: string;
    requirement: string;
    analysis: string;
    pipeline: string;
    metaPipeline: string;
}

/** 由工作根目录推导各契约文件路径 */
export function resolveWorkPaths(workDir: string = AMBER_WORK_DIR): WorkPaths {
    const dir = toPosixPath(workDir).replace(/\/+$/, '') || '.';
    return {
        dir,
        requirement: `${dir}/requirement.md`,
        analysis: `${dir}/analysis.json`,
        pipeline: `${dir}/pipeline.yaml`,
        metaPipeline: `${dir}/meta-pipeline.yaml`,
    };
}

/**
 * 将 fromDir 前缀替换为 toDir（仅匹配完整路径段，避免误伤同前缀目录）。
 * 用于把 Meta-Pipeline 的契约路径从默认工作根平移到实际工作根。
 */
export function rewriteWorkDirPrefix(filePath: string, fromDir: string, toDir: string): string {
    const p = toPosixPath(filePath);
    const from = toPosixPath(fromDir).replace(/\/+$/, '');
    if (p === from) {
        return toDir;
    }
    if (p.startsWith(`${from}/`)) {
        return `${toDir}${p.slice(from.length)}`;
    }
    return p;
}

/** 默认工作根下的契约路径 */
const DEFAULT_WORK_PATHS = resolveWorkPaths();

/**
 * 内置 Meta-Pipeline：2 个 Phase 自举生成新 pipeline。
 *
 * Phase 1 "analyze"  — Agent 理解需求 → 调研代码库 → 输出 analysis JSON
 * Phase 2 "generate" — Agent 读取分析结果 → 生成标准 pipeline.yaml
 */
export const META_PIPELINE: PipelineConfig = {
    pipeline: {
        name: 'amber-init-meta',
        version: '1.0.0',
        description: 'Meta-Pipeline 从用户需求生成 Amber 可执行的 pipeline.yaml',
        outputDir: DEFAULT_WORK_PATHS.dir,
    },
    phases: {
        analyze: {
            description: '分析用户需求和代码库，设计 pipeline 结构',
            prompt: [
                '你是 Amber Pipeline Designer。分析以下需求与已注入的物料（见 ## Materials 段）并输出 JSON：',
                '',
                '{',
                '  "taskType": "code-generation|refactoring|testing",',
                '  "phases": [',
                '    {',
                '      "id": "phase-1",',
                '      "name": "...",',
                '      "goal": "...",',
                '      "skills": ["..."]',
                '    }',
                '  ],',
                '  "materials": [',
                '    { "id": "<material-id>", "kind": "<kind>", "path": "<path>",',
                '      "status": "present|missing|unreadable", "note": "..." }',
                '  ],',
                '  "materialConflicts": [',
                '    { "code": "duplicate-id|required-missing|optional-missing|unreadable|image-deferred-to-vision|no-materials",',
                '      "severity": "error|warn", "materialId": "<id?>", "message": "..." }',
                '  ]',
                '}',
                '',
                '要求：',
                '- materials：逐一登记已注入物料；不得臆造未声明的物料。',
                '- materialConflicts：报告 id 重复、required 物料缺失等冲突/缺口；无冲突则为空数组。',
                '- 若存在 severity=error 的冲突（如 required 物料缺失），在 phases 设计前先显式说明无法推进。',
            ].join('\n'),
            input: {
                files: [DEFAULT_WORK_PATHS.requirement],
            },
            output: {
                type: 'file',
                path: DEFAULT_WORK_PATHS.analysis,
            },
        },
        generate: {
            description: '从 analysis.json 生成标准 pipeline.yaml',
            prompt: [
                '你是 Amber Pipeline Generator。根据 analysis.json（含 materials 清单与 materialConflicts）',
                '生成 pipeline.yaml。除 phase 结构外，还需按 kind 把物料归入各 Phase 的 input.materials[]：',
                '',
                '```yaml',
                'version: "1.0"',
                'name: <pipeline-name>',
                'phases:',
                '  - id: <id>',
                '    name: <name>',
                '    goal: <goal>',
                '    skills:',
                '      - <skill>',
                '    input:',
                '      materials:',
                '        - id: <来自 analysis.materials[].id>',
                '          kind: <requirement-spec|uiue-spec|design-spec|code-standard|architecture|image>',
                '          path: <物料路径>',
                '          required: <true|false>',
                '```',
                '',
                '要求：',
                '- 只分配 analysis.materials 中已登记的物料，禁止臆造；未在某 Phase 使用的物料不要放入。',
                '- 分配依据 kind：requirement-spec/uiue-spec → 目标与验收相关 Phase；design-spec → 设计 Phase；',
                '  code-standard/architecture → 实现 Phase；image 走 vision 通道，可不分配。',
                '- materialConflicts 中 severity=error 的项必须在产出前解决（例如 required 物料缺失则不应继续生成）。',
            ].join('\n'),
            input: {
                files: [DEFAULT_WORK_PATHS.analysis],
            },
            output: {
                type: 'file',
                path: DEFAULT_WORK_PATHS.pipeline,
            },
        },
    },
    dependencies: {
        generate: ['analyze'],
    },
};

/**
 * 构造带用户声明物料的 Meta-Pipeline（§6.3）。
 *
 * 同一份物料声明同时挂到 analyze 与 generate 两个 Phase 的 `input.materials[]`：
 * - analyze：经 A-3 注入 `## Materials` → 产出 `analysis.json` 的物料清单；
 * - generate：可见物料内容，据清单把物料归入各 Phase 的 `input.materials[]`。
 *
 * 传 `undefined` / 空数组时直接返回 `META_PIPELINE` 本体，且**不**写入
 * `materials` 键，保持既有 `meta-pipeline.yaml` 形状与 round-trip 不变。
 */
export function buildMetaPipeline(materials?: Material[]): PipelineConfig {
    if (!materials || materials.length === 0) return META_PIPELINE;

    const attach = (phase: PhaseConfig): PhaseConfig => ({
        ...phase,
        input: { ...phase.input, materials },
    });

    return {
        ...META_PIPELINE,
        phases: {
            ...META_PIPELINE.phases,
            analyze: attach(META_PIPELINE.phases.analyze),
            generate: attach(META_PIPELINE.phases.generate),
        },
    };
}

/**
 * 将 PipelineConfig（清单格式）转换为 PipelineDefinition（YAML 序列化格式）。
 * PipelineDefinition 是 parsePipelineYaml 的输出类型，也是 runPipeline 的输入格式。
 *
 * @param options.workDir 实际工作根目录（相对仓库根）。提供时会把清单中相对
 *   `config.pipeline.outputDir` 的 input/output 契约路径平移到该目录，保证
 *   generatePipeline 使用每任务 outputDir 时 Phase 间的管路不指向默认 AMBER_WORK_DIR。
 */
export function toPipelineDefinition(
    config: PipelineConfig,
    options: { workDir?: string } = {},
): PipelineDefinition {
    const fromDir = config.pipeline.outputDir ?? AMBER_WORK_DIR;
    const toDir = options.workDir ?? fromDir;
    const rewrite = (p: string) => rewriteWorkDirPrefix(p, fromDir, toDir);

    const phases: Phase[] = [];
    for (const [name, phase] of Object.entries(config.phases)) {
        const deps = config.dependencies?.[name] ?? [];
        phases.push({
            id: name,
            name,
            goal: phase.prompt ?? '',
            skills: [],
            dependsOn: deps,
            artifactTemplates: [],
            // C-3：phase 级三字段随生成链路透传（存在才写入，避免空串污染契约）
            ...(phase.description ? { description: phase.description } : {}),
            ...(phase.agentTemplate ? { agentTemplate: phase.agentTemplate } : {}),
            ...(phase.skillTemplate ? { skillTemplate: phase.skillTemplate } : {}),
            ...(phase.input &&
            (phase.input.files || phase.input.materials || phase.input.sources || phase.input.text)
                ? {
                    input: {
                        ...(phase.input.files ? { files: phase.input.files.map(rewrite) } : {}),
                        ...(phase.input.text ? { text: phase.input.text } : {}),
                        ...(phase.input.materials
                            ? {
                                materials: phase.input.materials.map(material => ({
                                    ...material,
                                    path: rewrite(material.path),
                                })),
                            }
                            : {}),
                        ...(phase.input.sources ? { sources: phase.input.sources } : {}),
                    },
                }
                : {}),
            ...(phase.output
                ? {
                    output: {
                        ...phase.output,
                        ...(phase.output.path ? { path: rewrite(phase.output.path) } : {}),
                    },
                }
                : {}),
        });
    }
    return {
        version: config.pipeline.version ?? '1.0.0',
        name: config.pipeline.name,
        phases,
    };
}
