// ============================================================================
// cli/args.ts — Amber CLI 参数解析（amber run 参数 + --material 声明）
// ============================================================================

import * as path from 'node:path';
import type { AmberRunArgs, Material } from '../amber-types.js';
import { MaterialKindSchema } from '../pipeline-schema.js';

// ---------------------------------------------------------------------------
// CLI 参数默认值
// ---------------------------------------------------------------------------

export const DEFAULT_AGENT_TEMPLATE = 'code-master';

/**
 * 从命令行参数解析 AmberRunArgs。
 *
 * 用法示例：
 *   amber run --repo-path ./my-project --agent-template code-master --pipeline pipeline.yaml
 *
 * 支持的参数：
 *   --repo-path         目标仓库根目录（必填）
 *   --agent-template    agent 模板名称（默认 code-master）
 *   --pipeline-path     自定义 pipeline 文件路径
 *   --extra-prompt      额外提示词（可重复）
 */
export function parseCliArgs(rawArgs: string[]): AmberRunArgs {
    const args: AmberRunArgs = {
        repoPath: '',
        agentTemplate: DEFAULT_AGENT_TEMPLATE,
        pipelinePath: undefined,
        extraPrompts: [],
    };

    let i = 0;
    while (i < rawArgs.length) {
        const arg = rawArgs[i];
        switch (arg) {
            case '--repo-path':
                args.repoPath = rawArgs[++i] ?? '';
                break;
            case '--agent-template':
                args.agentTemplate = rawArgs[++i] ?? DEFAULT_AGENT_TEMPLATE;
                break;
            case '--pipeline-path':
            case '--pipeline':
                args.pipelinePath = rawArgs[++i];
                break;
            case '--extra-prompt':
                args.extraPrompts = args.extraPrompts ?? [];
                args.extraPrompts.push(rawArgs[++i] ?? '');
                break;
            default:
                // 跳过未知参数
                break;
        }
        i++;
    }

    return args;
}

/**
 * 解析单条 `--material` 声明（A-4 输入形态定形）。
 *
 * 形态：`<kind>:<path>[:required]`
 * - `kind` ∈ MaterialKindSchema；
 * - `path` 为相对基准目录（默认 repoPath）的物料路径；
 * - 末尾 `:required` 标记必填（缺失 → 中止），否则可选。
 *
 * 只在**第一个** `:` 处切分 kind/path，保留 Windows 盘符（`D:\...`）等
 * 路径内冒号；`id` 由 `<kind>-<basename>` 派生，保证可追溯且稳定。
 */
export function parseMaterialArg(spec: string): Material {
    let rest = spec.trim();
    let required = false;
    if (rest.endsWith(':required')) {
        required = true;
        rest = rest.slice(0, -':required'.length);
    }

    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) {
        throw new Error(`非法 --material "${spec}"：期望 <kind>:<path>[:required]`);
    }

    const kind = rest.slice(0, sep);
    const materialPath = rest.slice(sep + 1);
    const parsed = MaterialKindSchema.safeParse(kind);
    if (!parsed.success) {
        throw new Error(
            `非法物料种类 "${kind}"：可选 ${MaterialKindSchema.options.join(' / ')}`,
        );
    }

    const base = path.basename(materialPath).replace(/\.[^.]+$/, '') || kind;
    return {
        id: `${kind}-${base}`,
        kind: parsed.data,
        path: materialPath,
        ...(required ? { required: true } : {}),
    };
}
