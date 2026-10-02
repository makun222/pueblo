// ============================================================================
// amber/context/phase-input.ts — Phase → CamelAgentInput 组装
// ============================================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CamelAgentInput } from '../../agent/camel/camel-types.js';
import type {
    Phase,
    PipelineDefinition,
    ParsedArtifactTemplate,
    ParsedMd,
    ParsedSkill,
    RunContext,
} from '../amber-types.js';
import { parseAgentMdFile } from '../parsers/agent-template-parser.js';
import { getDefaultModelIdentifier, loadAppConfig } from '../../shared/config.js';
import type { ResolvedAmberContext } from './types.js';
import { injectMaterialDirectives } from './material-injection.js';
import { resolveSkillByName } from '../template-resolver.js';

// ---------------------------------------------------------------------------
// Skill 辅助
// ---------------------------------------------------------------------------

/**
 * 根据 phase.skills 名称数组过滤全量 skill Map，返回 ParsedSkill[]。
 * 名称匹配使用技能 Map 的 key（skill 标识符）。
 */
function resolvePhaseSkills(
    skillNames: string[],
    allSkills: Map<string, ParsedSkill>,
): ParsedSkill[] {
    const result: ParsedSkill[] = [];
    for (const name of skillNames) {
        const skill = allSkills.get(name);
        if (skill) {
            result.push(skill);
        }
    }
    return result;
}

/**
 * buildPhaseAgentInput 入参（显式 options 对象，替代历史上的 3 个重载）。
 */
export interface BuildPhaseAgentInputParams {
    runContext: RunContext;
    /** 已解析的 agent 模板。 */
    parsedAgent: ParsedMd;
    pipeline: PipelineDefinition;
    skills: Map<string, ParsedSkill>;
    /** 要构建输入的目标 Phase id。 */
    phaseId: string;
    /** Artifact 模板；可选，默认空 Map。 */
    artifactTemplates?: Map<string, ParsedArtifactTemplate>;
}

/**
 * 将 RunContext + agent 模板 + Pipeline + Phase 组装为 CamelAgentInput。
 *
 * 映射规则：
 * - goal                  → phase.goal (回退至 parsedAgent 推断)
 * - sessionId             → runContext.sessionId
 * - providerId            → phase.model?.provider ?? parsedAgent.model.provider
 * - modelId               → phase.model?.name ?? parsedAgent.model.name
 * - roleDirectives        → agent 模板 directives + Skill 摘要 + Artifact 锚点 + 上游产物
 * - targetDirectory       → runContext.repoPath
 * - puebloPath            → runContext.puebloPath
 * - skillPath             → runContext.skillPath
 * - additionalPrompts     → 来自 CLI --extra-prompt 参数及 pipeline 配置
 * - callbacks / signal    → 由上层运行时注入
 * - maxSteps / budgetStrategy / budgetLimit → 默认值
 *
 * Gap 4: Phase 级别字段覆盖 (model/provider/goal/overrideTemplate/skills)
 * C-3: phase.agentTemplate（模板名）/ phase.skillTemplate（主 skill 名）执行期消费
 * Gap 1: Skill 摘要从 additionalPrompts 移入 roleDirectives
 * Gap 3: Artifact 模板锚点注入 roleDirectives
 * Gap 5: 已完成 Phase 的产物路径注入 roleDirectives
 */
export function buildPhaseAgentInput(params: BuildPhaseAgentInputParams): CamelAgentInput {
    const { runContext, parsedAgent, pipeline, skills, phaseId } = params;
    const artifactTemplates = params.artifactTemplates ?? new Map<string, ParsedArtifactTemplate>();
    const phase = pipeline.phases.find((p) => p.id === phaseId);
    if (!phase) {
        throw new Error(`Phase not found in pipeline: ${phaseId}`);
    }

    // Gap 4: overrideTemplate 处理 — 如果 phase 指定了覆盖模板，重新解析
    let directives = parsedAgent.directives;

    // C-3: phase.agentTemplate — 按模板名解析 .amber/agent-template/<name>/agent.md
    if (phase.agentTemplate) {
        const agentMdPath = path.join(
            runContext.puebloPath,
            '.amber',
            'agent-template',
            phase.agentTemplate,
            'agent.md',
        );
        directives = parseAgentMdFile(agentMdPath).directives;
    }

    // 优先级：overrideTemplate（显式路径）> agentTemplate（模板名）> 默认模板
    if (phase.overrideTemplate) {
        const overrideParsed = parseAgentMdFile(
            path.resolve(runContext.puebloPath, phase.overrideTemplate),
        );
        directives = overrideParsed.directives;
    }

    // Gap 4: phase.model 覆盖 providerId / modelId
    let providerId = phase.model?.provider ?? parsedAgent.model.provider;
    let modelId = phase.model?.name ?? parsedAgent.model.name;

    // Validate providerId against registered providers in AppConfig.
    // If the resolved providerId is not registered, fall back to defaults.
    const appConfig = loadAppConfig({ cwd: runContext.puebloPath });
    if (appConfig.providers && appConfig.providers.length > 0) {
        const isProviderRegistered = appConfig.providers.some(p => p.providerId === providerId);
        if (!isProviderRegistered) {
            const defaultModel = getDefaultModelIdentifier(runContext.puebloPath);
            const defaultProvider = defaultModel.provider;
            if (appConfig.providers.some(p => p.providerId === defaultProvider)) {
                providerId = defaultProvider;
                modelId = defaultModel.name;
            } else {
                // Last resort: fall back to the first registered provider
                providerId = appConfig.providers[0].providerId;
                modelId = appConfig.providers[0].defaultModelId ?? modelId;
            }
        }
    }

    // Gap 4: goal 覆盖 — phase.goal 优先，否则回退到模板 directives.goal
    const goal = phase.goal ?? directives.goal.join('\n');

    // Gap 4: resolvePhaseSkills — 按 phase.skills 名称数组过滤全量 skill Map
    let resolvedSkills = resolvePhaseSkills(phase.skills, skills);

    // C-3: phase.skillTemplate — 该 Phase 的主 skill，按名解析后并入 phase.skills
    // 方案 A：并入（去重、主 skill 置前）；未命中即抛错（fail-fast）。
    if (phase.skillTemplate) {
        const primary = resolveSkillByName(phase.skillTemplate, skills);
        if (!primary) {
            throw new Error(
                `Phase '${phase.id}' skillTemplate '${phase.skillTemplate}' not found in resolved skills`,
            );
        }
        resolvedSkills = [
            primary,
            ...resolvedSkills.filter((s) => s !== primary && s.name !== primary.name),
        ];
    }

    // 构建 roleDirectives：基础指令 + 注入段
    const roleDirectives: string[] = [
        ...directives.role,
        `## Phase\n${phase.name}`,
        ...directives.goal,
        ...directives.constraint,
        ...directives.style,
    ];

    // Gap 0: 注入 phase.input?.files 物料内容
    if (phase.input?.files) {
        roleDirectives.push('##InputFiles');
        for (const filePath of phase.input.files) {
            const resolvedPath = path.isAbsolute(filePath)
                ? filePath
                : path.resolve(runContext.puebloPath, filePath);
            try {
                const fileContent = fs.readFileSync(resolvedPath, 'utf-8');
                roleDirectives.push(`###${filePath}`);
                roleDirectives.push(fileContent);
            } catch {
                roleDirectives.push(`###${filePath}(could not read)`);
            }
        }
    }

    // A-3: 声明式物料注入（§6.2）+ 失败语义（§8）。
    injectMaterialDirectives(phase, runContext, roleDirectives);

    // Gap 1: Skill 摘要移入 roleDirectives 的 ## Skills 段
    if (resolvedSkills.length > 0) {
        roleDirectives.push('## Skills');
        for (const skill of resolvedSkills) {
            roleDirectives.push(`- ${skill.name}: ${skill.summary}`);
        }
    }

    // Gap 3: Artifact 模板锚点注入 roleDirectives 的 ## Artifact Templates 段
    if (artifactTemplates.size > 0) {
        roleDirectives.push('## Artifact Templates');
        for (const [templateName, template] of artifactTemplates) {
            roleDirectives.push(`- ${templateName}`);
            for (const section of template.sections) {
                roleDirectives.push(
                    section.replace(/\{\{ANCHOR\}\}/g, `{{${template.anchor}}}`),
                );
            }
        }
    }

    // Gap 5: 阶段间 Artifact 路径传递 — 注入已完成阶段的产物路径
    const upstreamPaths: string[] = [];
    for (const depId of phase.dependsOn) {
        const result = runContext.completedPhases.get(depId);
        if (result) {
            upstreamPaths.push(
                ...result.artifacts.map((a) =>
                    path.relative(runContext.taskDir, a),
                ),
            );
        }
    }
    if (upstreamPaths.length > 0) {
        roleDirectives.push('## Upstream Artifacts');
        for (const p of upstreamPaths) {
            roleDirectives.push(`- ${p}`);
        }
    }

    // additionalPrompts 仅保留用户额外 prompts
    // (prompt:* 前缀块来自 agent 模板解析，暂存至此处供扩展)
    const additionalPrompts: string[] = [...runContext.additionalPrompts];

    return {
        goal,
        sessionId: runContext.sessionId,
        providerId,
        modelId,
        maxSteps: phase.budgetLimit ?? 48,
        budgetStrategy: phase.budgetStrategy ?? 'fixed',
        budgetLimit: phase.budgetLimit ?? 48,
        roleDirectives,
        targetDirectory: runContext.repoPath,
        puebloPath: runContext.puebloPath,
        skillPath: runContext.skillPath,
        additionalPrompts,
    };
}

/**
 * 便捷入口：从 Phase + 已解析的 ResolvedAmberContext 组装 CamelAgentInput。
 * 等价于旧 3-arg 形式 (phase, context, phaseDir)，但不再吞一个未使用的 phaseDir 参数。
 */
export function buildPhaseInputFromResolvedContext(
    phase: Phase,
    context: ResolvedAmberContext,
): CamelAgentInput {
    return buildPhaseAgentInput({
        runContext: context.runContext,
        parsedAgent: context.agentTemplate,
        pipeline: context.pipeline,
        skills: context.skills,
        phaseId: phase.id,
        artifactTemplates: context.artifactTemplates,
    });
}

// Skill 名解析统一走 template-resolver.resolveSkillByName（与启动期预检同源）。
