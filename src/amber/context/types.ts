// ============================================================================
// amber/context/types.ts — Amber 上下文契约类型
// ============================================================================

import type {
    RunContext,
    PipelineDefinition,
    ParsedMd,
    ParsedSkill,
    ParsedArtifactTemplate,
} from '../amber-types.js';

/** createRunContext 入参。 */
export interface CreateRunContextParams {
    runId: string;
    sessionId: string;
    repoPath: string;
    puebloPath: string;
    /** 任务工作目录（绝对路径）：任务过程文件读/写基准。 */
    taskDir: string;
    skillPath: string;
    agentTemplate: string;
    additionalPrompts?: string[];
    model?: { provider: string; name: string };
}

/** createAmberContext 入参。 */
export interface CreateAmberContextParams {
    runContext: RunContext;
    parsedAgent: ParsedMd;
    pipeline: PipelineDefinition;
    skills?: Map<string, ParsedSkill>;
    artifactTemplates?: Map<string, ParsedArtifactTemplate>;
}

/**
 * ResolvedAmberContext — 从文件系统解析并组装的完整 Amber 上下文。
 */
export interface ResolvedAmberContext {
    runContext: RunContext;
    agentTemplate: ParsedMd;
    pipeline: PipelineDefinition;
    skills: Map<string, ParsedSkill>;
    artifactTemplates: Map<string, ParsedArtifactTemplate>;
}
