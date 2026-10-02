// ============================================================================
// amber-e2e.test.ts — A-4 端到端验收基线
// ============================================================================
//
// 覆盖「一句话需求 + 4 类物料 → meta-pipeline.yaml → pipeline.yaml → 执行 →
// artifacts」的完整链路，冻结 amberInit 物料输入形态（API + --material flag）。
//
// 设计要点：
// - analyze/generate 两阶段由真实 LLM 驱动，此处以 fake executeTurn 扮演：
//   它同时扮演「读物料写 analysis.json」与「分配物料写 pipeline.yaml」，
//   使整条链路无需网络即可确定性重放。
// - 断言冻结在三处契约：meta-pipeline.yaml 的 input.materials[]、
//   生成阶段 roleDirectives 的 ## Materials 注入、artifacts/ 落盘。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';

import { amberInit, amberRun, parseMaterialArg } from '../../src/amber/cli.js';
import { parsePipelineYamlFile } from '../../src/amber/pipeline.js';
import { AMBER_WORK_DIR } from '../../src/amber/meta-pipeline.js';
import { buildMaterialInventory } from '../../src/amber/meta-material-planner.js';
import type { ExecuteTurnFn } from '../../src/agent/camel/camel-types.js';
import type { Material } from '../../src/amber/amber-types.js';

const REPO_ROOT = process.cwd();
const AGENT_MD = fs.readFileSync(
    path.join(REPO_ROOT, '.amber', 'agent-template', 'code-master', 'agent.md'),
    'utf-8',
);

/** 4 类可注入物料（image/architecture 分别走 vision / 可选通道，不纳入基线）。 */
const MATERIAL_SPECS = [
    'requirement-spec:docs/requirement.md:required',
    'uiue-spec:docs/uiue.md',
    'design-spec:docs/design.md',
    'code-standard:docs/code-standard.md',
];

const MATERIAL_IDS = [
    'requirement-spec-requirement',
    'uiue-spec-uiue',
    'design-spec-design',
    'code-standard-code-standard',
];

const tempDirs: string[] = [];
const originalCwd = process.cwd();

/** 该仓库下唯一的任务目录（默认 init 落点）：<root>/.amber/tasks/<taskId> */
function taskDirOf(root: string): string {
    const base = path.join(root, AMBER_WORK_DIR);
    const taskId = fs.readdirSync(base)[0];
    return path.join(base, taskId);
}

afterEach(() => {
    process.chdir(originalCwd);
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir && fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

/** 构造一个自包含的临时仓库：docs 物料 + agent 模板。 */
function makeRepo(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-e2e-'));
    tempDirs.push(root);

    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'requirement.md'), '# 需求\nREQ-BODY\n');
    fs.writeFileSync(path.join(root, 'docs', 'uiue.md'), '# 交互\nUIUE-BODY\n');
    fs.writeFileSync(path.join(root, 'docs', 'design.md'), '# 设计\nDESIGN-BODY\n');
    fs.writeFileSync(
        path.join(root, 'docs', 'code-standard.md'),
        '# 规范\nCODE-BODY\n',
    );

    const agentDir = path.join(root, '.amber', 'agent-template', 'code-master');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'agent.md'), AGENT_MD);

    return root;
}

/** 收集每次 executeTurn 收到的 goal 与 roleDirectives。 */
interface TurnRecord {
    goal: string;
    roleDirectives: string[];
}

/**
 * 扮演 Meta-Pipeline 的 fake LLM：
 * - analyze：读取声明物料 → 写 analysis.json（盘点 + 冲突）。
 * - generate：按 kind 把物料分配进各 Phase input.materials[] → 写 pipeline.yaml。
 * - 其余 Phase：直接完成。
 */
function makeMetaExecutor(root: string, records: TurnRecord[]): ExecuteTurnFn {
    const workDir = () => taskDirOf(root);

    return async (input) => {
        const goal = String(input.context.contextSummary.goal ?? '');
        const roleDirectives =
            (input.context.contextSummary.roleDirectives as string[] | undefined) ?? [];
        records.push({ goal, roleDirectives });

        if (goal.includes('Amber Pipeline Designer')) {
            const inventory = buildMaterialInventory(materialsFromSpecs(), {
                baseDir: root,
            });
            fs.writeFileSync(
                path.join(workDir(), 'analysis.json'),
                JSON.stringify(
                    {
                        taskType: 'code-generation',
                        phases: [
                            { id: 'plan', name: '规划登录页' },
                            { id: 'implement', name: '实现登录页' },
                        ],
                        materials: inventory.items,
                        materialConflicts: inventory.conflicts,
                    },
                    null,
                    2,
                ),
                'utf-8',
            );
        }

        if (goal.includes('Amber Pipeline Generator')) {
            const pipeline = {
                version: '1.0.0',
                name: 'login-page',
                phases: [
                    {
                        id: 'plan',
                        name: 'plan',
                        goal: '规划登录页实现',
                        dependsOn: [],
                        input: {
                            materials: [
                                material('requirement-spec-requirement', 'requirement-spec', 'docs/requirement.md', true),
                                material('design-spec-design', 'design-spec', 'docs/design.md', false),
                            ],
                        },
                    },
                    {
                        id: 'implement',
                        name: 'implement',
                        goal: '实现登录页',
                        dependsOn: ['plan'],
                        input: {
                            materials: [
                                material('code-standard-code-standard', 'code-standard', 'docs/code-standard.md', false),
                            ],
                        },
                    },
                ],
            };
            fs.writeFileSync(
                path.join(workDir(), 'pipeline.yaml'),
                stringifyYaml(pipeline),
                'utf-8',
            );
        }

        return {
            suggestion: '[DONE]',
            context: input.context,
            turn: { messages: [], suggestion: '[DONE]' },
        };
    };
}

function material(
    id: string,
    kind: Material['kind'],
    p: string,
    required: boolean,
): Material {
    return { id, kind, path: p, ...(required ? { required: true } : {}) };
}

function materialsFromSpecs(): Material[] {
    return MATERIAL_SPECS.map(parseMaterialArg);
}

describe('A-4 parseMaterialArg — --material 输入形态', () => {
    it('解析 <kind>:<path>[:required] 并派生可追溯 id', () => {
        expect(parseMaterialArg('design-spec:docs/design.md')).toEqual({
            id: 'design-spec-design',
            kind: 'design-spec',
            path: 'docs/design.md',
        });
        expect(parseMaterialArg('requirement-spec:docs/requirement.md:required')).toEqual({
            id: 'requirement-spec-requirement',
            kind: 'requirement-spec',
            path: 'docs/requirement.md',
            required: true,
        });
    });

    it('保留 Windows 盘符路径中的冒号', () => {
        expect(parseMaterialArg('code-standard:D:\\docs\\std.md').path).toBe(
            'D:\\docs\\std.md',
        );
    });

    it('非法 kind / 缺少分隔符时抛错', () => {
        expect(() => parseMaterialArg('not-a-kind:docs/x.md')).toThrow(/非法物料种类/);
        expect(() => parseMaterialArg('design-spec')).toThrow(/非法 --material/);
    });
});

describe('A-4 端到端：一句话 + 4 类物料 → pipeline.yaml → 执行 → artifacts', () => {
    it('全链路生成 meta-pipeline、分配物料并落地 artifacts', async () => {
        const root = makeRepo();
        const metaRecords: TurnRecord[] = [];
        const metaExecutor = makeMetaExecutor(root, metaRecords);

        process.chdir(root);
        try {
            const initArgs = [
                'init',
                '--requirement',
                '给 pueblo 加一个用户登录页',
                '--run',
                ...MATERIAL_SPECS.flatMap((s) => ['--material', s]),
            ];
            // 1) 一句话 + 4 类物料 → 生成并执行 meta-pipeline
            await amberInit(initArgs, metaExecutor);
        } finally {
            process.chdir(originalCwd);
        }

        // 2) meta-pipeline.yaml：同一份声明挂到 analyze + generate 两 Phase
        const metaYaml = parsePipelineYamlFile(
            path.join(taskDirOf(root), 'meta-pipeline.yaml'),
        );
        for (const phase of metaYaml.phases) {
            expect(phase.input?.materials?.map((m) => m.id)).toEqual(MATERIAL_IDS);
        }

        // 3) analyze 阶段可见 4 类物料正文（## Materials 注入）
        const analyzeTurn = metaRecords.find((r) =>
            r.goal.includes('Amber Pipeline Designer'),
        );
        const analyzeText = analyzeTurn?.roleDirectives.join('\n') ?? '';
        expect(analyzeText).toContain('REQ-BODY');
        expect(analyzeText).toContain('UIUE-BODY');
        expect(analyzeText).toContain('DESIGN-BODY');

        // 4) generate 阶段据清单把物料归入各 Phase
        const generated = parsePipelineYamlFile(
            path.join(taskDirOf(root), 'pipeline.yaml'),
        );
        const plan = generated.phases.find((p) => p.id === 'plan');
        const implement = generated.phases.find((p) => p.id === 'implement');
        expect(plan?.input?.materials?.map((m) => m.kind)).toEqual([
            'requirement-spec',
            'design-spec',
        ]);
        expect(implement?.input?.materials?.map((m) => m.kind)).toEqual([
            'code-standard',
        ]);

        // 5) 执行生成的 pipeline.yaml → artifacts 落盘 + code-standard 注入
        const runRecords: TurnRecord[] = [];
        const runExecutor: ExecuteTurnFn = async (input) => {
            const roleDirectives =
                (input.context.contextSummary.roleDirectives as string[] | undefined) ?? [];
            runRecords.push({
                goal: String(input.context.contextSummary.goal ?? ''),
                roleDirectives,
            });
            return {
                suggestion: '[DONE]',
                context: input.context,
                turn: { messages: [], suggestion: '[DONE]' },
            };
        };

        process.chdir(root);
        let results: Record<string, unknown>;
        try {
            results = await amberRun(
                [
                    '--pipeline',
                    path.join(path.relative(root, taskDirOf(root)), 'pipeline.yaml'),
                    '--repo-path',
                    '.',
                ],
                runExecutor,
            );
        } finally {
            process.chdir(originalCwd);
        }

        expect(Object.keys(results).sort()).toEqual(['implement', 'plan']);
        // 产物写在 taskDir（= pipeline.yaml 所在目录 .amber/tasks/<taskId>）下，与
        // phase-input.ts 计算上游产物相对路径的基准一致，不再落 repoPath。
        expect(
            fs.existsSync(path.join(taskDirOf(root), 'artifacts', 'plan.md')),
        ).toBe(true);
        expect(
            fs.existsSync(path.join(taskDirOf(root), 'artifacts', 'implement.md')),
        ).toBe(true);

        // 物料正文确实注入到对应 Phase（可追溯）
        const planRun = runRecords.find((r) => r.goal === '规划登录页实现');
        expect(planRun?.roleDirectives.join('\n')).toContain('REQ-BODY');
        const implementRun = runRecords.find((r) => r.goal === '实现登录页');
        expect(implementRun?.roleDirectives.join('\n')).toContain('CODE-BODY');
    });

    it('required 物料缺失 → amberInit 生成前即中止（§6.4 error）', async () => {
        const root = makeRepo();
        fs.rmSync(path.join(root, 'docs', 'requirement.md'));

        process.chdir(root);
        try {
            await expect(
                amberInit([
                    'init',
                    '--requirement',
                    '给 pueblo 加一个用户登录页',
                    ...MATERIAL_SPECS.flatMap((s) => ['--material', s]),
                ]),
            ).rejects.toThrow(/物料声明存在冲突/);
        } finally {
            process.chdir(originalCwd);
        }

        // 未生成任何契约文件
        expect(fs.existsSync(path.join(root, AMBER_WORK_DIR, 'meta-pipeline.yaml'))).toBe(false);
    });

    it('可选物料缺失 → 不阻断执行，artifacts 仍落盘（§6.4 warn）', async () => {
        const root = makeRepo();
        fs.rmSync(path.join(root, 'docs', 'code-standard.md'));

        // 生成 pipeline.yaml（其中 code-standard 为可选物料）
        const pipeline = {
            version: '1.0.0',
            name: 'login-page',
            phases: [
                {
                    id: 'plan',
                    name: 'plan',
                    goal: '规划登录页实现',
                    dependsOn: [],
                    input: {
                        materials: [
                            material('code-standard-code-standard', 'code-standard', 'docs/code-standard.md', false),
                        ],
                    },
                },
            ],
        };
        const workDir = path.join(root, AMBER_WORK_DIR);
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, 'pipeline.yaml'), stringifyYaml(pipeline), 'utf-8');

        const executor: ExecuteTurnFn = async (input) => ({
            suggestion: '[DONE]',
            context: input.context,
            turn: { messages: [], suggestion: '[DONE]' },
        });

        process.chdir(root);
        try {
            const results = await amberRun(
                ['--pipeline', path.join(AMBER_WORK_DIR, 'pipeline.yaml'), '--repo-path', '.'],
                executor,
            );
            expect(Object.keys(results)).toEqual(['plan']);
        } finally {
            process.chdir(originalCwd);
        }

        expect(
            fs.existsSync(path.join(root, AMBER_WORK_DIR, 'artifacts', 'plan.md')),
        ).toBe(true);
    });
});
