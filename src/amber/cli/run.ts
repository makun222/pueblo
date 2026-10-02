// ============================================================================
// cli/run.ts — Amber 上下文构建 + amber run 子命令 + artifact 写入
// ============================================================================

import * as path from 'node:path';
import * as fs from 'node:fs';
import { CamelAgent } from '../../agent/camel/camel-agent.js';
import type { AmberRunArgs, PhaseResult } from '../amber-types.js';
import { createRunContext } from '../context/run-context.js';
import { createAmberContext } from '../context/context-builder.js';
import { parsePipelineYamlFile } from '../pipeline.js';
import { parseAgentMdFile } from '../parsers/agent-template-parser.js';
import { discoverSkills, discoverArtifactTemplates } from '../template-resolver.js';
import { precheckPhaseTemplates } from '../template-precheck.js';
import type { ExecuteTurnFn } from '../../agent/camel/camel-types.js';
import { amberLogger } from '../../utils/logger.js';
import { amberLog } from '../../utils/perf-logger.js';
import { parseCliArgs, DEFAULT_AGENT_TEMPLATE } from './args.js';
import { taskDirFromPipeline, AMBER_SKILL_TEMPLATE_DIR } from '../task-workspace.js';

const defaultExecuteTurn: ExecuteTurnFn = async () => {
    throw new Error('executeTurn not configured — no LLM provider wired');
};

const DEFAULT_PIPELINE_NAME = 'pipeline.yaml';

// ---------------------------------------------------------------------------
// run 命令上下文构建
// ---------------------------------------------------------------------------

interface AmberRunOptions {
    /** 当前进程工作目录（通常为 Pueblo 根） */
    puebloPath: string;
    /** CLI 解析后的参数 */
    cliArgs: AmberRunArgs;
}

/**
 * 根据 CLI 参数和 Pueblo 路径构建完整的 AmberContext。
 *
 * 执行步骤：
 * 1. 解析 CLI 参数
 * 2. 解析 agent.md 模板
 * 3. 解析 pipeline.yaml
 * 4. 发现并加载 Skills
 * 5. 发现并加载 Artifact 模板
 * 6. 构建 RunContext
 * 7. 返回 AmberContext
 */
export function buildAmberRunContext(options: AmberRunOptions) {
    const { puebloPath, cliArgs } = options;

    const repoPath = path.resolve(puebloPath, cliArgs.repoPath);
    // 解析 agent 模板
    const agentTemplateDir = path.join(
        puebloPath,
        '.amber',
        'agent-template',
        cliArgs.agentTemplate ?? DEFAULT_AGENT_TEMPLATE,
    );
    // D6：skill 唯一扫描源为 .amber/skill-template（不再全树扫描 pueblo）。
    const skillPath = path.join(puebloPath, AMBER_SKILL_TEMPLATE_DIR);
    const agentMdPath = path.join(agentTemplateDir, 'agent.md');
    const parsedAgent = parseAgentMdFile(agentMdPath);

    // 解析 pipeline
    const pipelinePath = cliArgs.pipelinePath
        ? path.resolve(puebloPath, cliArgs.pipelinePath)
        : path.join(puebloPath, DEFAULT_PIPELINE_NAME);
    const pipeline = parsePipelineYamlFile(pipelinePath);

    // taskDir：由 pipeline 所在目录推导 —— 本任务所有过程文件（含 artifacts）的
    // 统一读/写基准，与代码工作根 repoPath 分离。
    const taskDir = taskDirFromPipeline(pipelinePath);

    // 发现 Skills
    const skills = discoverSkills(skillPath);

    // 发现 Artifact 模板
    const artifactTemplateDir = path.join(
        puebloPath,
        '.amber',
        'artifacts',
    );
    const artifactTemplates = discoverArtifactTemplates(artifactTemplateDir);

    // 启动期预检：pipeline 声明的 agentTemplate / skillTemplate 必须可解析，
    // 否则在此一次性抛出（带候选清单），而非等运行到该 Phase 才 fail-fast。
    precheckPhaseTemplates({ puebloPath, phases: pipeline.phases, skills });

    // 构建 RunContext
    const runId = `amber-${Date.now()}`;
    const runContext = createRunContext({
        runId,
        sessionId: runId,
        repoPath,
        puebloPath,
        taskDir,
        skillPath,
        agentTemplate: cliArgs.agentTemplate ?? DEFAULT_AGENT_TEMPLATE,
        additionalPrompts: cliArgs.extraPrompts,
        model: parsedAgent.model,
    });

    // 构建 AmberContext
    const amberContext = createAmberContext({
        runContext,
        parsedAgent,
        pipeline,
        skills,
        artifactTemplates,
    });

    return amberContext;
}

/**
 * amber run 命令入口 —— 按拓扑顺序依次执行 Pipeline 中的每个 Phase。
 */
// ============================================================================
// amber run 子命令 — 执行现有 pipeline.yaml
// ============================================================================

export async function amberRun(rawArgs: string[], executeTurn?: ExecuteTurnFn): Promise<Record<string, PhaseResult>> {
    const cliArgs = parseCliArgs(rawArgs);

    if (!cliArgs.repoPath) {
        throw new Error('Missing required argument: --repo-path');
    }

    const runLog = (msg: string) => { amberLogger.info(msg); amberLog('info', msg); };
    const runLogErr = (msg: string) => { amberLogger.error(msg); amberLog('error', msg); };

    const puebloPath = process.cwd();
    const amberContext = buildAmberRunContext({ puebloPath, cliArgs });

    // 按依赖顺序调度 Phase
    const { schedulePhases } = await import('../pipeline.js');
    const orderedPhases = schedulePhases(amberContext.pipeline.phases);

    runLog(`[amber] Pipeline "${amberContext.pipeline.name}" loaded`);
    runLog(
        `[amber] Phases (order): ${orderedPhases.map((p) => p.id).join(' → ')}`,
    );
    runLog(`[amber] Agent template: ${amberContext.runContext.agentTemplate}`);
    runLog(`[amber] Repo path: ${amberContext.runContext.repoPath}`);
    runLog(`[amber] Skills loaded: ${amberContext.skills.size}`);
    runLog(`[amber] Artifact templates loaded: ${amberContext.artifactTemplates.size}`);

    const results: Record<string, PhaseResult> = {};
    const { runContext } = amberContext;

    for (const phase of orderedPhases) {
        runLog(`[amber:phase] Starting '${phase.id}' ...`);

        // 1. 组装阶段 Agent 输入（含上游产物路径、模型覆盖）
        const agentInput = amberContext.assembleAgentInput(phase.id);

        // 2. 创建 CamelAgent 并执行
        amberLog('info',`amberRun.camelCreate,phaseId:${ phase.id }, goal:${ phase.goal }, sessionId:${ agentInput.sessionId }
            ,agentInput:${ agentInput.sessionId }`
        );
        const camel = new CamelAgent(agentInput, executeTurn ?? defaultExecuteTurn);
        const report = await camel.start();
        amberLog('info',`amberRun.camelReport,phaseId:${ phase.id }, status:${ report.status }, totalSteps:${ report.totalSteps }, resultLength:${ report.result?.length ?? 0 }, resultPreview:${ (report.result ?? '').substring(0, 200) }, error:${ report.error?.message }`);
     

        // 3. 将产物写入磁盘，记录文件路径
        // 基准必须是 taskDir：phase-input.ts 注入上游产物时按 taskDir 计算相对路径，
        // 且 task-workspace.ts 契约要求任务过程文件（含 artifacts）统一写在 taskDir 下。
        let artifactFiles: string[] = [];
        if (report.result) {
            artifactFiles = [writePhaseArtifact(runContext.taskDir, phase.id, report.result)];
        }
        results[phase.id] = {
            phaseId: phase.id,
            status: report.status === 'completed' ? 'completed' : 'failed',
            artifacts: artifactFiles,
            summary: report.error?.message ?? report.result ?? '',
        };

        // 4. 更新 runContext，供下游阶段注入产物路径
        runContext.completedPhases.set(phase.id, results[phase.id]);

        if (report.status !== 'completed') {
            runLogErr(`[amber:error] Phase '${phase.id}' failed: ${report.error?.message}`);
            return results;
        }

        runLog(`[amber:phase] '${phase.id}' completed in ${report.totalSteps} steps.`);
    }

    runLog('[amber:info] All phases completed successfully.');
    return results;
}

// ─────────────────────── artifact 写入 ───────────────────────

/**
 * 将 phase 产出的 markdown 内容写入 <baseDir>/artifacts/<phaseId>.md，返回绝对路径。
 * 若 artifacts/ 目录不存在则自动创建。
 *
 * baseDir 应为任务工作目录 `RunContext.taskDir`（不是 repoPath）——它与
 * phase-input.ts 计算上游产物相对路径所用的基准一致，且符合 task-workspace.ts
 * 「任务过程文件统一以 taskDir 为基准」的契约。
 */
export function writePhaseArtifact(baseDir: string, phaseId: string, result: string): string {
    const artifactsDir = path.join(baseDir, 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    const artifactFile = path.join(artifactsDir, `${phaseId}.md`);
    fs.writeFileSync(artifactFile, result, 'utf-8');
    return artifactFile;
}
