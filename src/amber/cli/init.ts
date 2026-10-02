// ============================================================================
// cli/init.ts — amber init 子命令（从需求生成 pipeline.yaml）
// ============================================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Material } from '../amber-types.js';
import type { ExecuteTurnFn } from '../../agent/camel/camel-types.js';
import { generatePipeline } from '../pipeline-generator.js';
import { buildMaterialInventory } from '../meta-material-planner.js';
import { amberLogger } from '../../utils/logger.js';
import { amberLog } from '../../utils/perf-logger.js';
import { parseMaterialArg } from './args.js';
import { amberRun } from './run.js';

interface InitArgs {
    requirement?: string;
    spec?: string;
    output?: string;
    run: boolean;
    /** 用户声明的物料（§6.3，A-4 定形） */
    materials: Material[];
}

function parseInitArgs(rawArgs: string[]): InitArgs {
    const args = rawArgs.slice(1); // skip 'init'
    const result: InitArgs = { run: false, materials: [] };

    let i = 0;
    while (i < args.length) {
        const arg = args[i];
        switch (arg) {
            case '--requirement':
            case '-r':
                result.requirement = args[++i] ?? '';
                break;
            case '--spec':
            case '-s':
                result.spec = args[++i] ?? '';
                break;
            case '--output':
            case '-o':
                result.output = args[++i] ?? '';
                break;
            case '--run':
                result.run = true;
                break;
            case '--material':
                result.materials.push(parseMaterialArg(args[++i] ?? ''));
                break;
            default:
                break;
        }
        i++;
    }

    return result;
}

export async function amberInit(rawArgs: string[], executeTurn?: ExecuteTurnFn): Promise<void> {
    const args = parseInitArgs(rawArgs);

    let requirement: string;
    if (args.requirement) {
        requirement = args.requirement;
    } else if (args.spec) {
        requirement = fs.readFileSync(args.spec, 'utf-8');
    } else {
        amberLogger.error('Error: --requirement or --spec is required');
        process.exit(1);
    }

    // 与 `/amber init` 统一：缺省输出目录由 generatePipeline 落到每任务目录
    // `.amber/tasks/<taskId>`；显式 --output 时以给定目录为准。
    const repoPath = process.cwd();

    amberLogger.info(
        `Generating pipeline for: "${requirement.slice(0, 80)}${requirement.length > 80 ? '...' : ''}"`,
    );

    // A-4: 声明层早检（§6.4 error 级：required 缺失 / id 重复）→ 生成前即可中止。
    if (args.materials.length > 0) {
        const inventory = buildMaterialInventory(args.materials, {
            baseDir: repoPath,
        });
        const errors = inventory.conflicts.filter(
            (c) => c.severity === 'error',
        );
        if (errors.length > 0) {
            throw new Error(
                `物料声明存在冲突，已中止生成: ${errors
                    .map((c) => c.message)
                    .join('; ')}`,
            );
        }
    }

    const result = await generatePipeline({
        requirement,
        repoPath,
        ...(args.output ? { outputDir: args.output } : {}),
        ...(args.materials.length > 0 ? { materials: args.materials } : {}),
    });

    amberLogger.info(`Output: ${path.dirname(result.pipelinePath)}`);
    amberLogger.info(`✓ Pipeline generated: ${result.pipelinePath}`);

    if (args.run) {
        amberLogger.info('\nRunning generated pipeline...\n');
        // 运行 meta-pipeline（而不是骨架 pipeline.yaml），由 meta-pipeline 产出真正的 pipeline.yaml
        amberLog('info',`amberInit.runMetaPipeline,metaPipelinePath:${ result.metaPipelinePath }, pipelinePath:${ result.pipelinePath }`);
        await amberRun(['--pipeline', result.metaPipelinePath, '--repo-path', process.cwd()], executeTurn);
    }
}
