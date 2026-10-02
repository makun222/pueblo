// ============================================================================
// meta-material-planner.ts — §6.3 Meta-Pipeline 的物料衔接
// ============================================================================
//
// 职责（纯函数，无副作用，便于单测）：
//   1. analyze 侧：把「用户声明的物料清单」→「物料盘点 + 冲突/缺口」，
//      供 analyze 写入 analysis.json（§6.3）。
//   2. generate 侧：校验 generate 写入各 Phase `input.materials[]` 的物料
//      能否回溯源清单（可追溯性，§6.4）。
//
// 说明：这里只做"声明层"规划（id/kind/path 的存在性与一致性），
// 内容读取与注入由 A-3 的 material-resolver / amber-context 负责。

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Material, MaterialKind, MaterialInject } from './amber-types.js';
import { materialSegment } from './material-resolver.js';

// ---------------------------------------------------------------------------
// 物料盘点（analyze 侧）
// ---------------------------------------------------------------------------

/** 单个物料在盘点时的可用状态 */
export type MaterialStatus = 'present' | 'missing' | 'unreadable';

export type MaterialConflictSeverity = 'error' | 'warn';

export type MaterialConflictCode =
    /** 同一 id 声明多次 → 无法定位（error） */
    | 'duplicate-id'
    /** required 物料文件缺失 → run 应失败（error） */
    | 'required-missing'
    /** 可选物料缺失 → run 继续 + WARN */
    | 'optional-missing'
    /** 文件存在但不可读（权限/编码）→ WARN */
    | 'unreadable'
    /** image 走既有 vision 通道，本数据流不注入 roleDirectives（WARN） */
    | 'image-deferred-to-vision'
    /** 完全未声明任何物料（WARN，不阻断） */
    | 'no-materials';

export interface MaterialConflict {
    code: MaterialConflictCode;
    severity: MaterialConflictSeverity;
    /** 关联物料 id；`no-materials` 无关联 */
    materialId?: string;
    message: string;
}

export interface MaterialInventoryItem {
    id: string;
    kind: MaterialKind;
    /** 声明的原始路径（保持相对形式，便于回写 analysis.json） */
    path: string;
    required: boolean;
    inject: MaterialInject;
    status: MaterialStatus;
}

export interface MaterialInventory {
    items: MaterialInventoryItem[];
    conflicts: MaterialConflict[];
    /** 是否含 error 级冲突（required 缺失 / id 重复）→ 调用方可据此中止 */
    hasErrors: boolean;
}

export interface BuildMaterialInventoryOptions {
    /** 路径基准（与 `input.files` / A-3 一致 → `runContext.puebloPath`） */
    baseDir?: string;
    /** 可注入的存在性检查（默认 `fs.existsSync`）；单测可替换以避免真实 IO */
    exists?: (absPath: string) => boolean;
    /** 可注入的可读性检查（默认尝试打开读取）；单测可替换 */
    readable?: (absPath: string) => boolean;
}

/**
 * 盘点声明式物料：产出「清单 + 冲突/缺口」。
 *
 * 只做存在性/一致性检查，不读取内容；缺失语义与 A-3 的
 * `resolvePhaseMaterials` 对齐（required 缺失 → error，可选 → warn）。
 */
export function buildMaterialInventory(
    materials: Material[] | undefined,
    options: BuildMaterialInventoryOptions = {},
): MaterialInventory {
    const baseDir = options.baseDir ?? process.cwd();
    const exists = options.exists ?? ((p: string) => fs.existsSync(p));
    const readable =
        options.readable ??
        ((p: string) => {
            try {
                fs.accessSync(p, fs.constants.R_OK);
                return true;
            } catch {
                return false;
            }
        });

    const items: MaterialInventoryItem[] = [];
    const conflicts: MaterialConflict[] = [];
    const seenIds = new Set<string>();

    const list = materials ?? [];
    if (list.length === 0) {
        conflicts.push({
            code: 'no-materials',
            severity: 'warn',
            message: '未声明任何物料：pipeline 将仅依据需求文本推进',
        });
    }

    for (const material of list) {
        const absPath = path.isAbsolute(material.path)
            ? material.path
            : path.resolve(baseDir, material.path);

        let status: MaterialStatus;
        if (!exists(absPath)) {
            status = 'missing';
        } else if (!readable(absPath)) {
            status = 'unreadable';
        } else {
            status = 'present';
        }

        const required = material.required === true;
        items.push({
            id: material.id,
            kind: material.kind,
            path: material.path,
            required,
            inject: materialSegment(material),
            status,
        });

        // 冲突/缺口（按严重度从高到低排列在测试中稳定断言）
        if (seenIds.has(material.id)) {
            conflicts.push({
                code: 'duplicate-id',
                severity: 'error',
                materialId: material.id,
                message: `物料 id "${material.id}" 重复声明，无法唯一定位`,
            });
        } else {
            seenIds.add(material.id);
        }

        if (status === 'missing') {
            conflicts.push({
                code: required ? 'required-missing' : 'optional-missing',
                severity: required ? 'error' : 'warn',
                materialId: material.id,
                message: required
                    ? `必需物料 "${material.id}" 缺失: ${material.path}`
                    : `可选物料 "${material.id}" 缺失: ${material.path}`,
            });
        } else if (status === 'unreadable') {
            conflicts.push({
                code: 'unreadable',
                severity: 'warn',
                materialId: material.id,
                message: `物料 "${material.id}" 存在但不可读: ${material.path}`,
            });
        }

        if (material.kind === 'image') {
            conflicts.push({
                code: 'image-deferred-to-vision',
                severity: 'warn',
                materialId: material.id,
                message: `物料 "${material.id}" 为 image，走 vision 通道，不注入 roleDirectives`,
            });
        }
    }

    return {
        items,
        conflicts,
        hasErrors: conflicts.some((c) => c.severity === 'error'),
    };
}

// ---------------------------------------------------------------------------
// 物料分配校验（generate 侧）
// ---------------------------------------------------------------------------

/** 参与分配的 Phase 形状（generate 的产物子集） */
export interface MaterialAssignablePhase {
    id: string;
    input?: { materials?: Array<{ id: string }> };
}

export interface PhaseMaterialAssignment {
    phaseId: string;
    materialIds: string[];
}

export interface MaterialAssignmentReport {
    /** 每个 Phase 实际引用的物料 id（原序，含重复） */
    assignments: PhaseMaterialAssignment[];
    /** 引用了源清单中不存在的物料 id（不可追溯） */
    unknown: Array<{ phaseId: string; materialId: string }>;
}

/**
 * 收集并校验各 Phase `input.materials[]` 对源清单 id 的引用。
 *
 * `catalogIds` 为 analyze 产出的物料清单 id 集合（analysis.json.materials[].id）。
 * 返回 undefined-安全：Phase 无 input/materials 视为空。
 */
export function collectMaterialAssignments(
    phases: MaterialAssignablePhase[],
    catalogIds: Iterable<string>,
): MaterialAssignmentReport {
    const known = new Set(catalogIds);
    const assignments: PhaseMaterialAssignment[] = [];
    const unknown: Array<{ phaseId: string; materialId: string }> = [];

    for (const phase of phases) {
        const refs = phase.input?.materials ?? [];
        const materialIds = refs.map((r) => r.id);
        assignments.push({ phaseId: phase.id, materialIds });
        for (const id of materialIds) {
            if (!known.has(id)) {
                unknown.push({ phaseId: phase.id, materialId: id });
            }
        }
    }

    return { assignments, unknown };
}
