// ============================================================================
// amber/context/material-injection.ts — 声明式物料解析与 roleDirectives 注入
// ============================================================================

import type { Phase, MaterialInject, RunContext } from '../amber-types.js';
import { resolvePhaseMaterials, type ResolvedMaterial } from '../material-resolver.js';
import { amberLog } from '../../utils/perf-logger.js';

/**
 * A-3: 声明式物料注入（§6.2）+ 失败语义（§8）。
 * required 缺失 → 抛错中止 run；可选缺失 → WARN 后继续。
 *
 * 将已解析的物料内容按 segment 顺序追加到 roleDirectives（原地修改）。
 */
export function injectMaterialDirectives(
    phase: Phase,
    runContext: RunContext,
    roleDirectives: string[],
): void {
    if (!phase.input?.materials || phase.input.materials.length === 0) {
        return;
    }

    // D-A3-4：物料 path 基准 = puebloPath（与 phase.input.files 一致）。
    // 物料是「输入」，相对仓库根解析；taskDir 仅承载任务过程产物（D5 artifacts）。
    const { resolved, missing } = resolvePhaseMaterials(
        phase.input.materials,
        runContext.puebloPath,
    );

    const missingRequired = missing.filter(item => item.material.required);
    if (missingRequired.length > 0) {
        const detail = missingRequired
            .map(item => `${item.material.id} (${item.absPath}, ${item.reason})`)
            .join('; ');
        throw new Error(`phase "${phase.id}" 缺失必需物料: ${detail}`);
    }
    for (const item of missing) {
        amberLog(
            'warn',
            `phase "${phase.id}" 物料 "${item.material.id}" 不可用 (${item.reason}): ${item.absPath}`,
        );
    }

    const bySegment = new Map<MaterialInject, ResolvedMaterial[]>();
    for (const item of resolved) {
        if (item.segment === 'none') continue;
        const list = bySegment.get(item.segment) ?? [];
        list.push(item);
        bySegment.set(item.segment, list);
    }

    if (bySegment.size > 0) {
        const SEGMENT_ORDER: MaterialInject[] = [
            'goal-acceptance',
            'design-constraint',
            'implementation-standard',
        ];
        roleDirectives.push('## Materials');
        for (const segment of SEGMENT_ORDER) {
            const items = bySegment.get(segment);
            if (!items) continue;
            roleDirectives.push(`### ${segment}`);
            for (const item of items) {
                roleDirectives.push(`<!-- material: ${item.material.id} -->`);
                roleDirectives.push(item.content);
            }
        }
    }
}
