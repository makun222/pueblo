import { describe, expect, test } from 'vitest';
import * as path from 'node:path';

import {
    buildMaterialInventory,
    collectMaterialAssignments,
} from '../../src/amber/meta-material-planner.js';
import { buildMetaPipeline, META_PIPELINE } from '../../src/amber/meta-pipeline.js';
import type { Material } from '../../src/amber/index.js';

// ============================================================================
// §6.3 — Meta-Pipeline 物料衔接
//   analyze 侧：物料盘点 + 冲突/缺口；generate 侧：物料分配可追溯校验；
//   接线：buildMetaPipeline 把物料挂到 analyze/generate 两 Phase。
// ============================================================================

const mat = (over: Partial<Material> & Pick<Material, 'id' | 'kind'>): Material => ({
    path: `materials/${over.id}.md`,
    ...over,
});

// ---------------------------------------------------------------------------
// analyze 侧：buildMaterialInventory
// ---------------------------------------------------------------------------

describe('§6.3 analyze 物料盘点', () => {
    test('全部存在 → 无 error，status=present，inject 由 kind 派生', () => {
        const inv = buildMaterialInventory(
            [mat({ id: 'req', kind: 'requirement-spec' }), mat({ id: 'std', kind: 'code-standard' })],
            { exists: () => true, readable: () => true },
        );

        expect(inv.items.map((i) => i.status)).toEqual(['present', 'present']);
        expect(inv.items[0].inject).toBe('goal-acceptance');
        expect(inv.items[1].inject).toBe('implementation-standard');
        expect(inv.hasErrors).toBe(false);
        // image 之外、全部存在 → 无冲突
        expect(inv.conflicts).toEqual([]);
    });

    test('required 物料缺失 → required-missing(error) 且 hasErrors', () => {
        const inv = buildMaterialInventory([mat({ id: 'req', kind: 'requirement-spec', required: true })], {
            exists: () => false,
        });

        expect(inv.items[0].status).toBe('missing');
        expect(inv.conflicts).toContainEqual(
            expect.objectContaining({ code: 'required-missing', severity: 'error', materialId: 'req' }),
        );
        expect(inv.hasErrors).toBe(true);
    });

    test('可选物料缺失 → optional-missing(warn) 且不阻断', () => {
        const inv = buildMaterialInventory([mat({ id: 'ui', kind: 'uiue-spec' })], {
            exists: () => false,
        });

        expect(inv.conflicts).toContainEqual(
            expect.objectContaining({ code: 'optional-missing', severity: 'warn' }),
        );
        expect(inv.hasErrors).toBe(false);
    });

    test('存在但不可读 → unreadable(warn)', () => {
        const inv = buildMaterialInventory([mat({ id: 'arch', kind: 'architecture' })], {
            exists: () => true,
            readable: () => false,
        });

        expect(inv.items[0].status).toBe('unreadable');
        expect(inv.conflicts).toContainEqual(
            expect.objectContaining({ code: 'unreadable', severity: 'warn' }),
        );
        expect(inv.hasErrors).toBe(false);
    });

    test('id 重复 → duplicate-id(error)', () => {
        const inv = buildMaterialInventory(
            [mat({ id: 'dup', kind: 'design-spec' }), mat({ id: 'dup', kind: 'code-standard' })],
            { exists: () => true, readable: () => true },
        );

        expect(inv.conflicts).toContainEqual(
            expect.objectContaining({ code: 'duplicate-id', severity: 'error', materialId: 'dup' }),
        );
        expect(inv.hasErrors).toBe(true);
    });

    test('image 物料 → image-deferred-to-vision(warn)，inject=none', () => {
        const inv = buildMaterialInventory([mat({ id: 'shot', kind: 'image', path: 'materials/a.png' })], {
            exists: () => true,
            readable: () => true,
        });

        expect(inv.items[0].inject).toBe('none');
        expect(inv.conflicts).toContainEqual(
            expect.objectContaining({ code: 'image-deferred-to-vision', severity: 'warn' }),
        );
        expect(inv.hasErrors).toBe(false);
    });

    test('未声明任何物料 → no-materials(warn)，不阻断', () => {
        const inv = buildMaterialInventory([], { exists: () => true });

        expect(inv.items).toEqual([]);
        expect(inv.conflicts).toEqual([
            expect.objectContaining({ code: 'no-materials', severity: 'warn' }),
        ]);
        expect(inv.hasErrors).toBe(false);
    });

    test('baseDir 参与路径基准解析（相对路径 → 绝对）', () => {
        const seen: string[] = [];
        const baseDir = path.resolve('/repo/.amber/tasks/20260925-120000-amber-init-sample');
        buildMaterialInventory([mat({ id: 'req', kind: 'requirement-spec', path: 'materials/req.md' })], {
            baseDir,
            exists: (abs) => {
                seen.push(abs);
                return true;
            },
            readable: () => true,
        });

        expect(seen).toHaveLength(1);
        expect(seen[0]).toBe(path.resolve(baseDir, 'materials/req.md'));
    });
});

// ---------------------------------------------------------------------------
// generate 侧：collectMaterialAssignments
// ---------------------------------------------------------------------------

describe('§6.3 generate 物料分配可追溯校验', () => {
    test('逐 Phase 收集 id，并指认未知 id', () => {
        const report = collectMaterialAssignments(
            [
                { id: 'design', input: { materials: [{ id: 'req' }, { id: 'ghost' }] } },
                { id: 'implement', input: { materials: [{ id: 'std' }] } },
                { id: 'noop' },
            ],
            ['req', 'std'],
        );

        expect(report.assignments).toEqual([
            { phaseId: 'design', materialIds: ['req', 'ghost'] },
            { phaseId: 'implement', materialIds: ['std'] },
            { phaseId: 'noop', materialIds: [] },
        ]);
        expect(report.unknown).toEqual([{ phaseId: 'design', materialId: 'ghost' }]);
    });

    test('无任何分配 → 全空报告', () => {
        const report = collectMaterialAssignments([{ id: 'p1' }], []);
        expect(report.assignments).toEqual([{ phaseId: 'p1', materialIds: [] }]);
        expect(report.unknown).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// 接线：buildMetaPipeline
// ---------------------------------------------------------------------------

describe('§6.3 buildMetaPipeline 接线', () => {
    test('非空物料 → 同时挂到 analyze 与 generate 的 input.materials', () => {
        const materials: Material[] = [
            mat({ id: 'req', kind: 'requirement-spec', required: true }),
            mat({ id: 'std', kind: 'code-standard' }),
        ];
        const meta = buildMetaPipeline(materials);

        expect(meta.phases.analyze.input?.materials).toEqual(materials);
        expect(meta.phases.generate.input?.materials).toEqual(materials);
        // 既有文件输入不被覆盖
        expect(meta.phases.analyze.input?.files).toEqual(META_PIPELINE.phases.analyze.input?.files);
    });

    test('无物料 / 空数组 → 返回等价副本且不写 materials 键，原常量不被污染', () => {
        const bare = buildMetaPipeline();
        const empty = buildMetaPipeline([]);

        expect(bare.phases.analyze.input?.materials).toBeUndefined();
        expect(empty.phases.analyze.input?.materials).toBeUndefined();
        expect(META_PIPELINE.phases.analyze.input?.materials).toBeUndefined();
    });
});
