import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import type { Material, PipelineDefinition } from './amber-types.js';
import {
    buildMetaPipeline,
    resolveWorkPaths,
    toPipelineDefinition,
    toPosixPath,
} from './meta-pipeline.js';
import { AMBER_TASKS_DIR, generateTaskId } from './task-workspace.js';

// ---------------------------------------------------------------------------
// 公共接口
// ---------------------------------------------------------------------------

/** generatePipeline() 的入参 */
export interface GeneratePipelineOptions {
    /** 用户需求文本（一句话或说明全文） */
    requirement: string;
    /** 明确的任务编号（D2）。缺省时由 requirement 派生，用于每任务独立目录 `.amber/tasks/<taskId>` */
    taskId?: string;
    /** 输出目录（相对 repoPath）。缺省时落到每任务目录 `AMBER_TASKS_DIR/<taskId>` */
    outputDir?: string;
    /** 仓库根目录，作为 outputDir 与契约路径的基准。默认 process.cwd() */
    repoPath?: string;
    /** 生成后是否立即执行 amber run */
    run?: boolean;
    /**
     * 用户声明的物料（§6.3）。非空时挂到 Meta-Pipeline 的 analyze/generate
     * 两个 Phase 的 `input.materials[]`，使两阶段结合物料制定推进方案。
     */
    materials?: Material[];
}

/** generatePipeline() 的返回值 */
export interface GeneratePipelineResult {
    /** 生成的 pipeline.yaml 路径（meta-pipeline 运行后产物，当前尚不存在） */
    pipelinePath: string;
    /** meta-pipeline.yaml 路径（立即存在，需先执行它以生成 pipeline.yaml） */
    metaPipelinePath: string;
    /** analysis.json 路径（若 meta-pipeline 生成） */
    analysisPath?: string;
    /** 需求文件路径（用于调试/审计） */
    requirementPath: string;
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/**
 * 将 PipelineDefinition 序列化为 YAML 字符串。
 *
 * A-1：改用成熟 `yaml` 包的 `stringify`，替代原先的手写拼接。
 *
 * 手写版只做 `"${...}"` 插值，遇到多行 `goal`（meta-pipeline 的 prompt 含
 * 换行 / 冒号 / 代码块 / 引号）会产出**非法 YAML**，也丢失了 `name` 里带
 * 特殊字符时的转义；`stringify` 会按标量内容自动选择引号或块标量，
 * 保证 `yaml.parse(toYaml(def))` 与原对象深层等值（无损 round-trip）。
 *
 * - `lineWidth: 0`：关闭自动折行，长字符串不被折断（契约逐字保真）；
 * - `aliasDuplicateObjects: false`：禁止生成锚点/别名，对外契约保持自包含。
 *
 * 导出供 A-1 round-trip 单测直接使用（非 barrel 承诺面）。
 */
export function toYaml(def: PipelineDefinition): string {
    return stringifyYaml(def, { lineWidth: 0, aliasDuplicateObjects: false });
}

// ---------------------------------------------------------------------------
// 核心函数
// ---------------------------------------------------------------------------

/**
 * 通过 Amber Meta-Pipeline 从用户需求生成 pipeline.yaml。
 *
 * 工作流：
 * 1. 写入需求文件到 outputDir/requirement.md
 * 2. 将 meta-pipeline 转换为 PipelineDefinition 并保存为 YAML
 * 3. 返回预期产物路径（实际 AI 执行由外部 Agent 驱动或 --run 触发）
 */
export async function generatePipeline(
    options: GeneratePipelineOptions,
): Promise<GeneratePipelineResult> {
    const repoRoot = path.resolve(options.repoPath ?? process.cwd());

    // D1/D2/D4：缺省输出目录落到每任务独立目录 `.amber/tasks/<taskId>`，
    // 避免第二次任务覆写第一次的过程文件；显式 outputDir 时以其为准。
    const taskId = options.taskId ?? generateTaskId(options.requirement);
    const outputDir = path.resolve(
        repoRoot,
        options.outputDir ?? toPosixPath(path.join(AMBER_TASKS_DIR, taskId)),
    );

    // 实际工作根（相对仓库根），用于把 meta-pipeline 的 input/output 契约
    // 从基础基准 AMBER_WORK_DIR 平移到真实 outputDir，避免两套路径基准。
    const workDirRel = toPosixPath(path.relative(repoRoot, outputDir)) || '.';
    // 生成期的文件落点与契约路径同源推导，防止两边命名漂移。
    const contract = resolveWorkPaths(workDirRel);

    // 确保输出目录存在
    fs.mkdirSync(outputDir, { recursive: true });

    // 写入需求文件
    const requirementPath = path.resolve(repoRoot, contract.requirement);
    fs.writeFileSync(requirementPath, options.requirement, 'utf-8');

    // 保存 meta-pipeline 定义（转换为 PipelineDefinition，序列化为 YAML）
    const pipelineDef = toPipelineDefinition(buildMetaPipeline(options.materials), {
        workDir: workDirRel,
    });
    const metaPipelinePath = path.resolve(repoRoot, contract.metaPipeline);
    fs.writeFileSync(metaPipelinePath, toYaml(pipelineDef), 'utf-8');

    // 生成骨架 pipeline.yaml —— meta-pipeline 成功时会覆盖它，失败时作为兜底
    const pipelinePath = path.resolve(repoRoot, contract.pipeline);
    const skeletonPipelineDef: PipelineDefinition = {
        name: 'Skeleton Pipeline',
        version: '1.0',
        phases: [
            {
                id: 'default',
                name: 'Default Pipeline',
                goal: 'Execute the default pipeline generated from the requirement',
                skills: [],
                artifactTemplates: [],
                dependsOn: [],
            },
        ],
    };
    fs.writeFileSync(pipelinePath, toYaml(skeletonPipelineDef), 'utf-8');

    const analysisPath = path.resolve(repoRoot, contract.analysis);

    // run 标志由调用方（CLI）处理，此处仅做记录
    return {
        pipelinePath,
        metaPipelinePath,
        analysisPath: fs.existsSync(analysisPath) ? analysisPath : undefined,
        requirementPath,
    };
}
