// ============================================================================
// amber-barrel-guard.test.ts — 内部模块不得 import 公共 barrel
// ============================================================================
//
// 背景（A-5 模块拆分的边界约束）：
//   src/amber/index.ts         —— 顶层公共 barrel（唯一对外出口）
//   src/amber/cli.ts           —— cli/* 的稳定公共面
//   src/amber/amber-context.ts —— context/* 的稳定公共面
//
// 规则：除 index.ts 外，src/amber/ 下任何实现文件都必须直接 import 叶子模块，
//       不得 import 上述 barrel。否则会形成「barrel → 实现 → 兄弟 barrel」的
//       反向依赖，带来加载放大与潜在循环依赖（CJS 下表现为 undefined / 部分
//       初始化对象）。
//
// 本测试以静态源码扫描守护该边界：零运行时依赖，不加载模块图。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const AMBER_ROOT = path.join(process.cwd(), 'src', 'amber');

/** 公共 barrel（相对 src/amber 的键，无扩展名）。 */
const BARRELS = new Set(['index', 'cli', 'amber-context']);

/** 唯一允许 import 上述 barrel 的文件（其本身即顶层公共面）。 */
const BARREL_IMPORTER_ALLOWLIST = new Set(['index']);

/** 递归收集目录下所有 .ts 文件（POSIX 相对路径键 + 绝对路径）。 */
function listTsFiles(dir: string): { key: string; file: string }[] {
    const out: { key: string; file: string }[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listTsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            const key = path
                .relative(AMBER_ROOT, full)
                .replace(/\\/g, '/')
                .replace(/\.ts$/, '');
            out.push({ key, file: full });
        }
    }
    return out;
}

/**
 * 提取源码中全部模块说明符：
 * - `import/export ... from 'spec'`（含多行 re-export 块）
 * - 副作用 import：`import 'spec'`
 */
function extractSpecifiers(source: string): string[] {
    const specs: string[] = [];
    let m: RegExpExecArray | null;
    const fromRe = /\bfrom\s+['"]([^'"]+)['"]/g;
    while ((m = fromRe.exec(source)) !== null) specs.push(m[1]);
    const sideRe = /\bimport\s+['"]([^'"]+)['"]/g;
    while ((m = sideRe.exec(source)) !== null) specs.push(m[1]);
    return specs;
}

/** 解析说明符为 src/amber 内部的模块键；非内部相对导入返回 null。 */
function resolveInternalKey(fromFile: string, spec: string): string | null {
    if (!spec.startsWith('.')) return null;
    const abs = path.resolve(path.dirname(fromFile), spec);
    const rel = path.relative(AMBER_ROOT, abs).replace(/\\/g, '/');
    if (rel.startsWith('..')) return null;
    return rel.replace(/\.(js|ts)$/, '');
}

describe('amber barrel boundary guard (A-5)', () => {
    it('除 index.ts 外，src/amber 下无文件 import 公共 barrel', () => {
        const violations: string[] = [];

        for (const { key, file } of listTsFiles(AMBER_ROOT)) {
            if (BARREL_IMPORTER_ALLOWLIST.has(key)) continue;

            const source = fs.readFileSync(file, 'utf-8');
            for (const spec of extractSpecifiers(source)) {
                const target = resolveInternalKey(file, spec);
                if (target && BARRELS.has(target)) {
                    violations.push(`${key}.ts → '${spec}' (barrel: ${target}.ts)`);
                }
            }
        }

        expect(violations).toEqual([]);
    });
});
