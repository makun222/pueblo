// ============================================================================
// Amber — Multi-Phase Agent Pipeline Runner
// ============================================================================

// 核心类型
export type {
    ParsedMd,
    ParsedSkill,
    ParsedArtifactTemplate,
    PhaseResult,
    RunContext,
    Phase,
    PipelineDefinition,
    AmberContext,
    AmberRunArgs,
} from './amber-types.js';

// 契约类型（B-1：A-5 精选公共面，随 A-1 正式导出）
// 单一来源为 ./pipeline-schema.js 的 zod schema（z.infer 派生）
export type {
    PipelineConfig,
    PhaseConfig,
    PhaseInputConfig,
    PhaseInputSource,
    PhaseOutputConfig,
    Material,
    MaterialKind,
    MaterialInject,
} from './amber-types.js';

// Meta-Pipeline（§6.3：物料衔接）
export { buildMetaPipeline } from './meta-pipeline.js';
export {
    buildMaterialInventory,
    collectMaterialAssignments,
} from './meta-material-planner.js';
export type {
    MaterialStatus,
    MaterialConflict,
    MaterialConflictCode,
    MaterialConflictSeverity,
    MaterialInventory,
    MaterialInventoryItem,
    BuildMaterialInventoryOptions,
    MaterialAssignablePhase,
    PhaseMaterialAssignment,
    MaterialAssignmentReport,
} from './meta-material-planner.js';

// 上下文
export {
    createRunContext,
    createAmberContext,
    buildPhaseAgentInput,
    buildPhaseInputFromResolvedContext,
    resolveAmberContext,
    type BuildPhaseAgentInputParams,
} from './amber-context.js';

// Pipeline
export {
    parsePipelineYaml,
    parsePipelineYamlFile,
    schedulePhases,
    collectUpstreamArtifacts,
} from './pipeline.js';

// 解析器
export { parseAgentMd, parseAgentMdFile } from './parsers/agent-template-parser.js';
export { parseSkillMd, parseSkillMdFile } from './parsers/skill-parser.js';
export {
    parseArtifactTemplate,
    parseArtifactTemplateFile,
} from './parsers/artifact-template-parser.js';

// 模板发现
export {
    discoverSkills,
    discoverArtifactTemplates,
    resolveArtifactTemplate,
    resolveSkillByName,
} from './template-resolver.js';

// 启动期模板预检
export {
    precheckPhaseTemplates,
    listAgentTemplateNames,
    listSkillNames,
} from './template-precheck.js';
export type { PrecheckPhaseTemplatesParams } from './template-precheck.js';

// CLI
export { parseCliArgs, buildAmberRunContext, amberRun, amberInit } from './cli.js';
export { generatePipeline } from './pipeline-generator.js';
export type {
    GeneratePipelineOptions,
    GeneratePipelineResult,
} from './pipeline-generator.js';
