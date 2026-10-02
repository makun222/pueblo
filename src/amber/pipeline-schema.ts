// ============================================================================
// pipeline-schema.ts — Pipeline manifest 的唯一契约源（zod）
// ============================================================================
//
// 背景（A-1）：此前 `PipelineConfig` 家族只有 TS 接口、没有运行期校验，
// `meta-pipeline.ts` 的清单、用户手写的 manifest、generate 阶段 LLM 产出的
// `pipeline.yaml` 三者共用一套"事实契约"却无处校验，导致字段漂移（B 类）
// 无法在进入执行前被发现。
//
// 本文件把契约收敛到一处：**zod schema 是唯一来源，TS 类型由 `z.infer` 派生**。
// 任何契约变更改这里，`amber-types.ts` 只做 re-export，禁止重复定义。
//
// 约定：`z.object` 默认剥离未知字段（strip），即运行期产出的是"规范化后的契约
// 子集"，不会把 LLM 额外生成的字段透传进后续流程。

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Phase 级契约
// ---------------------------------------------------------------------------

/** Phase 输入源（来自上游 phase 的产物） */
export const PhaseInputSourceSchema = z.object({
    /** 上游 phase id */
    phase: z.string().min(1),
    /** 期望的产物类型 */
    type: z.enum(['diagram', 'code', 'specification', 'text']).optional(),
});

/**
 * 物料种类（A-3，§6.1）。
 * `image` 走既有 vision 通道，本数据流只声明、不注入 roleDirectives。
 */
export const MaterialKindSchema = z.enum([
    'requirement-spec',
    'uiue-spec',
    'design-spec',
    'code-standard',
    'architecture',
    'image',
]);

/** 物料注入目标段（缺省由 kind 派生；`none` = 只解析不注入） */
export const MaterialInjectSchema = z.enum([
    'goal-acceptance',
    'design-constraint',
    'implementation-standard',
    'none',
]);

/**
 * 声明式文本物料项（A-3，§6.1）。
 * `path` 基准与 `input.files` 一致 → 相对 `runContext.puebloPath`。
 */
export const MaterialSchema = z.object({
    /** 物料唯一标识（用于可追溯与失败信息定位） */
    id: z.string().min(1),
    /** 物料种类 */
    kind: MaterialKindSchema,
    /** 物料文件路径 */
    path: z.string().min(1),
    /** 必填物料：缺失 → 失败；缺省/ false → 可选 */
    required: z.boolean().optional(),
    /** 注入目标段覆盖；缺省由 kind 派生 */
    inject: MaterialInjectSchema.optional(),
});

/** Phase 输入配置 */
export const PhaseInputConfigSchema = z.object({
    /** 来自上游 phase 的产物引用 */
    sources: z.array(PhaseInputSourceSchema).optional(),
    /** 内联文本输入 */
    text: z.string().optional(),
    /** 文件路径输入（相对仓库根） */
    files: z.array(z.string()).optional(),
    /** 声明式文本物料（A-3） */
    materials: z.array(MaterialSchema).optional(),
});

/** Phase 输出配置 */
export const PhaseOutputConfigSchema = z.object({
    type: z.enum(['file', 'variable']).optional(),
    /** type=file 时的输出路径（相对仓库根） */
    path: z.string().optional(),
    /** type=variable 时的变量名 */
    name: z.string().optional(),
});

/** 单个 Phase 的 manifest 配置 */
export const PhaseConfigSchema = z.object({
    description: z.string().optional(),
    /** 该 Phase 使用的 agent.md 模板名 */
    agentTemplate: z.string().optional(),
    /** 该 Phase 使用的 skill 模板名 */
    skillTemplate: z.string().optional(),
    input: PhaseInputConfigSchema.optional(),
    output: PhaseOutputConfigSchema.optional(),
    /** Phase 提示词（可多行） */
    prompt: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Pipeline 顶层契约
// ---------------------------------------------------------------------------

/** pipeline manifest 头部 */
export const PipelineManifestSchema = z.object({
    /** Pipeline 名称（用于标识与日志） */
    name: z.string().min(1),
    /** 版本号（默认由消费方补 '1.0.0'） */
    version: z.string().optional(),
    description: z.string().optional(),
    /** 默认 agent.md 模板名 */
    agentTemplate: z.string().optional(),
    /** 契约路径基准目录（默认 AMBER_WORK_DIR） */
    outputDir: z.string().optional(),
});

/**
 * Pipeline manifest 配置（提示词驱动，区别于 PipelineDefinition）。
 *
 * 这是 `META_PIPELINE`、`toPipelineDefinition`、以及 generate 阶段产物的共同契约。
 */
export const PipelineConfigSchema = z.object({
    pipeline: PipelineManifestSchema,
    /** phase id → phase 配置 */
    phases: z.record(z.string(), PhaseConfigSchema),
    /** phase id → 依赖的 phase id 列表 */
    dependencies: z.record(z.string(), z.array(z.string())).optional(),
});

// ---------------------------------------------------------------------------
// 派生类型（唯一来源；amber-types.ts 仅 re-export）
// ---------------------------------------------------------------------------

export type PipelineConfig = z.infer<typeof PipelineConfigSchema>;
export type PhaseConfig = z.infer<typeof PhaseConfigSchema>;
export type PhaseInputConfig = z.infer<typeof PhaseInputConfigSchema>;
export type PhaseInputSource = z.infer<typeof PhaseInputSourceSchema>;
export type PhaseOutputConfig = z.infer<typeof PhaseOutputConfigSchema>;
export type Material = z.infer<typeof MaterialSchema>;
export type MaterialKind = z.infer<typeof MaterialKindSchema>;
export type MaterialInject = z.infer<typeof MaterialInjectSchema>;

// ---------------------------------------------------------------------------
// 校验入口
// ---------------------------------------------------------------------------

/** 校验并规范化 PipelineConfig；失败抛 ZodError（含字段路径） */
export function parsePipelineConfig(input: unknown): PipelineConfig {
    return PipelineConfigSchema.parse(input);
}
