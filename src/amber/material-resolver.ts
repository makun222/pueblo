// ============================================================================
// material-resolver.ts — A-3 物料数据流的"输入侧"统一解析
// ============================================================================
//
// 职责：把 phase 级声明式 `input.materials[]` 解析为「可注入内容」或「缺失项」，
// 不做副作用、不抛错 —— 失败语义由调用方（buildPhaseAgentInput）判定：
//   - required 物料缺失 → 抛错（run 失败，非零退出码）
//   - 可选物料缺失      → WARN（run 继续）
// 如此，语义与 IO 分离，便于单测。

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Material, MaterialKind, MaterialInject } from './amber-types.js';

/** kind → 默认注入段（§6.2） */
const KIND_SEGMENT: Record<MaterialKind, MaterialInject> = {
    'requirement-spec': 'goal-acceptance',
    'uiue-spec': 'goal-acceptance',
    'design-spec': 'design-constraint',
    'code-standard': 'implementation-standard',
    'architecture': 'implementation-standard',
    'image': 'none',
};

/** 由 kind 派生的默认注入段 */
export function phaseMaterialSegment(kind: MaterialKind): MaterialInject {
    return KIND_SEGMENT[kind];
}

/** 实际注入段：显式 `inject` 覆盖优先，否则取 kind 派生值 */
export function materialSegment(material: Material): MaterialInject {
    return material.inject ?? phaseMaterialSegment(material.kind);
}

export interface ResolvedMaterial {
    material: Material;
    segment: MaterialInject;
    absPath: string;
    content: string;
}

export interface MissingMaterial {
    material: Material;
    absPath: string;
    /** missing = 文件不存在；unreadable = 存在但读取失败（权限/编码等） */
    reason: 'missing' | 'unreadable';
}

export interface MaterialResolution {
    resolved: ResolvedMaterial[];
    missing: MissingMaterial[];
}

/**
 * 解析某 phase 的全部物料。`baseDir` 为路径基准（与 `input.files` 一致 →
 * `runContext.puebloPath`）。
 */
export function resolvePhaseMaterials(
    materials: Material[] | undefined,
    baseDir: string,
): MaterialResolution {
    const resolved: ResolvedMaterial[] = [];
    const missing: MissingMaterial[] = [];

    for (const material of materials ?? []) {
        const absPath = path.isAbsolute(material.path)
            ? material.path
            : path.resolve(baseDir, material.path);
        try {
            const content = fs.readFileSync(absPath, 'utf-8');
            resolved.push({ material, segment: materialSegment(material), absPath, content });
        } catch (err) {
            const reason = (err as NodeJS.ErrnoException)?.code === 'ENOENT'
                ? 'missing'
                : 'unreadable';
            missing.push({ material, absPath, reason });
        }
    }

    return { resolved, missing };
}
