// ============================================================================
// amber/context/run-context.ts — RunContext 工厂
// ============================================================================

import type { RunContext, PhaseResult } from '../amber-types.js';
import { getDefaultModelIdentifier } from '../../shared/config.js';
import type { CreateRunContextParams } from './types.js';

/**
 * 创建 RunContext 实例。
 */
export function createRunContext(params: CreateRunContextParams): RunContext {
    return {
        runId: params.runId,
        sessionId: params.sessionId,
        repoPath: params.repoPath,
        puebloPath: params.puebloPath,
        taskDir: params.taskDir,
        skillPath: params.skillPath,
        agentTemplate: params.agentTemplate,
        additionalPrompts: params.additionalPrompts ?? [],
        model: params.model ?? getDefaultModelIdentifier(params.puebloPath),
        completedPhases: new Map<string, PhaseResult>(),
    };
}
