// ============================================================================
// template-precheck.ts — 启动期模板存在性预检
// ----------------------------------------------------------------------------
// 背景：phase.agentTemplate / phase.skillTemplate 此前只在对应 Phase 真正
// 执行时才被解析（phase-input.ts），名错则在运行中途 fail-fast：
//   - agentTemplate 名错 → parseAgentMdFile ENOENT
//   - skillTemplate  名错 → phase-input.ts 显式 throw
// 本模块把这类"配置期即可发现的错误"提前到 amber run 启动期统一报告，
// 并在错误信息中附带**候选清单**，避免用户盲猜可用名。
//
// 语义（须与运行期解析保持一致）：
//   - agentTemplate：定位于 <puebloPath>/.amber/agent-template/<name>/agent.md
//   - skillTemplate：按名在 skills Map 中查找（key 或 skill.name 命中）
// ============================================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Phase, ParsedSkill } from './amber-types.js';
import { resolveSkillByName } from './template-resolver.js';

// ---------------------------------------------------------------------------
// 候选清单
// ---------------------------------------------------------------------------

/** 列出 .amber/agent-template/ 下所有含 agent.md 的模板目录名（升序）。 */
export function listAgentTemplateNames(puebloPath: string): string[] {
    const agentTemplateDir = path.join(puebloPath, '.amber', 'agent-template');
    if (!fs.existsSync(agentTemplateDir)) return [];

    const names: string[] = [];
    for (const entry of fs.readdirSync(agentTemplateDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (fs.existsSync(path.join(agentTemplateDir, entry.name, 'agent.md'))) {
            names.push(entry.name);
        }
    }
    return names.sort();
}

/** 列出已加载 skills 的所有可用名（Map key 与 skill.name 去重合并，升序）。 */
export function listSkillNames(skills: Map<string, ParsedSkill>): string[] {
    const names = new Set<string>();
    for (const [key, skill] of skills) {
        names.add(key);
        if (skill.name) names.add(skill.name);
    }
    return [...names].sort();
}

// ---------------------------------------------------------------------------
// 预检
// ---------------------------------------------------------------------------

export interface PrecheckPhaseTemplatesParams {
    /** Pueblo 框架根目录（agent-template 定位基准） */
    puebloPath: string;
    /** 待检 Phase 列表 */
    phases: Phase[];
    /** 已加载 skills（key = SKILL.md 标题） */
    skills: Map<string, ParsedSkill>;
}

/**
 * 校验每个 Phase 的 agentTemplate / skillTemplate 是否可解析。
 *
 * 收集**全部**缺失项后一次性抛出（而非遇到第一个就中断），错误信息带候选清单。
 * 无缺失时无副作用、无返回值。
 */
export function precheckPhaseTemplates(params: PrecheckPhaseTemplatesParams): void {
    const { puebloPath, phases, skills } = params;
    const issues: string[] = [];

    const agentTemplateDir = path.join(puebloPath, '.amber', 'agent-template');
    const agentTemplateNames = listAgentTemplateNames(puebloPath);
    const skillNames = listSkillNames(skills);

    for (const phase of phases) {
        if (phase.agentTemplate) {
            const agentMdPath = path.join(
                agentTemplateDir,
                phase.agentTemplate,
                'agent.md',
            );
            if (!fs.existsSync(agentMdPath)) {
                issues.push(
                    `  - phase '${phase.id}': agentTemplate '${phase.agentTemplate}' not found` +
                        ` (expected ${agentMdPath}). Available: ${agentTemplateNames.join(', ') || '<none>'}`,
                );
            }
        }

        if (phase.skillTemplate) {
            const resolved = resolveSkillByName(phase.skillTemplate, skills);
            if (!resolved) {
                issues.push(
                    `  - phase '${phase.id}': skillTemplate '${phase.skillTemplate}' not found.` +
                        ` Available: ${skillNames.join(', ') || '<none>'}`,
                );
            }
        }
    }

    if (issues.length > 0) {
        throw new Error(
            `[amber] Pipeline template precheck failed (${issues.length} issue(s)):\n${issues.join('\n')}`,
        );
    }
}
