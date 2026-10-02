import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    precheckPhaseTemplates,
    listAgentTemplateNames,
    listSkillNames,
} from '../../src/amber/template-precheck.js';
import type { Phase, ParsedSkill } from '../../src/amber/amber-types.js';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

/** 在 tmp 根下落盘 <pueblo>/.amber/agent-template/<name>/agent.md */
function writeAgentTemplate(puebloPath: string, name: string): void {
    const dir = path.join(puebloPath, '.amber', 'agent-template', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.md'), '## Role Directives\n- ROLE\n');
}

function withTmp<T>(fn: (puebloPath: string) => T): T {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amber-precheck-test-'));
    try {
        return fn(tmp);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

function phase(overrides: Partial<Phase>): Phase {
    return {
        id: 'p1',
        name: 'Phase 1',
        goal: 'goal',
        skills: [],
        artifactTemplates: [],
        dependsOn: [],
        ...overrides,
    } as Phase;
}

function skill(name: string): ParsedSkill {
    return {
        name,
        path: `/tmp/${name}/SKILL.md`,
        description: `${name} desc`,
        summary: `# ${name}`,
    };
}

// ---------------------------------------------------------------------------
// 候选清单
// ---------------------------------------------------------------------------

describe('listAgentTemplateNames', () => {
    it('仅返回含 agent.md 的目录，且升序', () => {
        withTmp((tmp) => {
            writeAgentTemplate(tmp, 'writer');
            writeAgentTemplate(tmp, 'architect');
            // 无 agent.md 的目录应被排除
            fs.mkdirSync(path.join(tmp, '.amber', 'agent-template', 'empty'), { recursive: true });

            expect(listAgentTemplateNames(tmp)).toEqual(['architect', 'writer']);
        });
    });

    it('目录不存在时返回空数组', () => {
        withTmp((tmp) => {
            expect(listAgentTemplateNames(tmp)).toEqual([]);
        });
    });
});

describe('listSkillNames', () => {
    it('合并 Map key 与 skill.name 并去重升序', () => {
        const skills = new Map<string, ParsedSkill>([
            ['b-skill', skill('b-skill')],
            ['a-key', skill('a-skill')],
        ]);
        expect(listSkillNames(skills)).toEqual(['a-key', 'a-skill', 'b-skill']);
    });
});

// ---------------------------------------------------------------------------
// 预检主逻辑
// ---------------------------------------------------------------------------

describe('precheckPhaseTemplates', () => {
    it('全部可解析时通过（无 agentTemplate/skillTemplate 亦通过）', () => {
        withTmp((tmp) => {
            writeAgentTemplate(tmp, 'architect');
            const skills = new Map<string, ParsedSkill>([['s1', skill('s1')]]);
            const phases = [
                phase({ id: 'a', agentTemplate: 'architect', skillTemplate: 's1' }),
                phase({ id: 'b' }),
            ];
            expect(() => precheckPhaseTemplates({ puebloPath: tmp, phases, skills })).not.toThrow();
        });
    });

    it('agentTemplate 缺失时抛错，并列出候选清单', () => {
        withTmp((tmp) => {
            writeAgentTemplate(tmp, 'architect');
            writeAgentTemplate(tmp, 'writer');
            const phases = [phase({ id: 'a', agentTemplate: 'nope' })];

            expect(() =>
                precheckPhaseTemplates({ puebloPath: tmp, phases, skills: new Map() }),
            ).toThrow(/phase 'a': agentTemplate 'nope' not found[\s\S]*Available: architect, writer/);
        });
    });

    it('skillTemplate 缺失时抛错，并列出候选清单', () => {
        withTmp((tmp) => {
            const skills = new Map<string, ParsedSkill>([
                ['context-discipline', skill('context-discipline')],
                ['task-manifest', skill('task-manifest')],
            ]);
            const phases = [phase({ id: 'a', skillTemplate: 'missing-skill' })];

            expect(() =>
                precheckPhaseTemplates({ puebloPath: tmp, phases, skills }),
            ).toThrow(
                /phase 'a': skillTemplate 'missing-skill' not found[\s\S]*Available: context-discipline, task-manifest/,
            );
        });
    });

    it('同时存在多个缺失项时一次性聚合报告', () => {
        withTmp((tmp) => {
            const phases = [
                phase({ id: 'a', agentTemplate: 'nope', skillTemplate: 'nope-skill' }),
                phase({ id: 'b', agentTemplate: 'nope2' }),
            ];

            let message = '';
            try {
                precheckPhaseTemplates({ puebloPath: tmp, phases, skills: new Map() });
            } catch (err) {
                message = (err as Error).message;
            }

            expect(message).toMatch(/precheck failed \(3 issue\(s\)\)/);
            expect(message).toContain("phase 'a': agentTemplate 'nope' not found");
            expect(message).toContain("phase 'a': skillTemplate 'nope-skill' not found");
            expect(message).toContain("phase 'b': agentTemplate 'nope2' not found");
        });
    });

    it('skillTemplate 命中 skill.name（key 与 name 不同名）亦通过', () => {
        withTmp((tmp) => {
            const skills = new Map<string, ParsedSkill>([['some/path/key', skill('by-name')]]);
            const phases = [phase({ id: 'a', skillTemplate: 'by-name' })];
            expect(() => precheckPhaseTemplates({ puebloPath: tmp, phases, skills })).not.toThrow();
        });
    });
});
