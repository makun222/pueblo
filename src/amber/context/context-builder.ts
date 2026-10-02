// ============================================================================
// amber/context/context-builder.ts — AmberContext 工厂 + 文件系统解析入口
// ============================================================================

import type { CamelAgentInput } from '../../agent/camel/camel-types.js';
import type {
    AmberContext,
    ParsedArtifactTemplate,
    ParsedMd,
    ParsedSkill,
    PipelineDefinition,
    RunContext,
} from '../amber-types.js';
import { parseAgentMdFile } from '../parsers/agent-template-parser.js';
import { parsePipelineYamlFile } from '../pipeline.js';
import { discoverSkills, discoverArtifactTemplates } from '../template-resolver.js';
import { buildPhaseAgentInput } from './phase-input.js';
import type { CreateAmberContextParams, ResolvedAmberContext } from './types.js';

/**
 * 创建 AmberContext 实例。
 * AmberContext 是顶层聚合上下文，持有 RunContext、agent 模板、
 * pipeline 以及所有已加载的 skill/artifact 模板。
 */
export function createAmberContext(params: CreateAmberContextParams): AmberContext {
    const skills = params.skills ?? new Map<string, ParsedSkill>();
    const artifactTemplates =
        params.artifactTemplates ?? new Map<string, ParsedArtifactTemplate>();

    const assembleAgentInput = (phaseId: string): CamelAgentInput => {
        return buildPhaseAgentInput({
            runContext: params.runContext,
            parsedAgent: params.parsedAgent,
            pipeline: params.pipeline,
            skills,
            phaseId,
            artifactTemplates,
        });
    };

    return {
        runContext: params.runContext,
        parsedAgent: params.parsedAgent,
        pipeline: params.pipeline,
        skills,
        artifactTemplates,
        assembleAgentInput,
    };
}

// ==========================================================================
// resolveAmberContext — 从文件系统读取并解析完整的 Amber 上下文
// ==========================================================================

/**
 * 从文件系统读取 pipeline.yaml、agent 模板、skill 文件和 artifact 模板，
 * 组装为完整的 ResolvedAmberContext。
 *
 * 这是配置驱动流程的入口函数：一次读取，多次使用。
 */
export function resolveAmberContext(args: {
    pipelinePath: string;
    agentTemplatePath: string;
    skillsDir: string;
    artifactsDir: string;
    runContext: RunContext;
}): ResolvedAmberContext {
    const pipeline = parsePipelineYamlFile(args.pipelinePath);
    const agentTemplate = parseAgentMdFile(args.agentTemplatePath);
    const skills = discoverSkills(args.skillsDir);
    const artifactTemplates = discoverArtifactTemplates(args.artifactsDir);

    return {
        pipeline,
        agentTemplate,
        skills,
        artifactTemplates,
        runContext: args.runContext,
    };
}
