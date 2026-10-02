// ============================================================================
// pipeline.ts — pipeline.yaml 解析与 Phase 调度
// ============================================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { PipelineDefinition, Phase, Material, PhaseInputSource } from './amber-types.js';
import { MaterialSchema, PhaseInputSourceSchema } from './pipeline-schema.js';

// ---------------------------------------------------------------------------
// pipeline.yaml 结构
// ---------------------------------------------------------------------------

/**
 * pipeline.yaml 顶层结构：
 * ```yaml
 * version: "1.0"
 * name: example-pipeline
 * phases:
 *   - id: phase-1
 *     name: "Phase One"
 *     goal: "Do the first thing"
 *     skills:
 *       - analysis
 *     artifactTemplates:
 *       - task-stream-a
 *     dependsOn: []
 *   - id: phase-2
 *     name: "Phase Two"
 *     goal: "Do the second thing"
 *     skills:
 *       - code-generation
 *     artifactTemplates:
 *       - task-stream-b
 *     dependsOn:
 *       - phase-1
 * ```
 */

// A-2：YAML 解析统一使用成熟 `yaml` 包；自研逐行解析器与 unwrap workaround 已移除。

interface YamlNode {
    [key: string]: unknown;
}

/**
 * 解析 pipeline.yaml 内容为 YAML 映射对象。
 *
 * 使用成熟 `yaml` 包，原生支持块标量（`|-` / `|` / `>`）、引号转义、多行
 * 字符串、行内 flow（`[a, b]` / `{k: v}`）、注释等合法 YAML 构造。
 */
function parseSimpleYaml(content: string): YamlNode {
    const parsed = parseYaml(content);
    // 顶层必须是映射对象（数组/标量/null 均不接受）。
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('pipeline.yaml: 顶层必须是 YAML 映射对象');
    }
    return parsed as YamlNode;
}

// ---------------------------------------------------------------------------
// Pipeline 解析
// ---------------------------------------------------------------------------

/**
 * 将 YAML 解出的列表字段规范化为 string[]。
 * 非数组（缺失 / 标量 / null）一律返回空数组。
 */
function toStringArray(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw.map(s => (typeof s === 'string' ? s : String(s)));
}

/**
 * 回读并校验 `input.materials[]`（A-3，§6.1）。
 * 非法项（缺 id/kind/path 或 kind 越界）直接抛错并指认 phase + 下标。
 */
function parseMaterials(raw: unknown, phaseId: string): Material[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((item, index) => {
        const result = MaterialSchema.safeParse(item);
        if (!result.success) {
            const detail = result.error.issues
                .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
                .join('; ');
            throw new Error(
                `pipeline.yaml: phase "${phaseId}" 的 input.materials[${index}] 非法 → ${detail}`,
            );
        }
        return result.data;
    });
}

/**
 * 回读并校验 `input.sources[]`（A-3 数据流）。
 */
function parseSources(raw: unknown, phaseId: string): PhaseInputSource[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((item, index) => {
        const result = PhaseInputSourceSchema.safeParse(item);
        if (!result.success) {
            const detail = result.error.issues
                .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
                .join('; ');
            throw new Error(
                `pipeline.yaml: phase "${phaseId}" 的 input.sources[${index}] 非法 → ${detail}`,
            );
        }
        return result.data;
    });
}

function parsePhases(rawPhases: unknown): Phase[] {
    if (!Array.isArray(rawPhases)) {
        // 契约要求 phases 为数组；`yaml` 包对合法 manifest 必然产出数组。
        // 非数组视为非法输入直接忽略（旧版解析器的 object 兼容分支已随 A-2 移除）。
        return [];
    }

    return (rawPhases as YamlNode[]).map((raw, index) => {
        const id = (raw['id'] as string) ?? `phase-${index + 1}`;
        const name = (raw['name'] as string) ?? id;
        const goal = (raw['goal'] as string) ?? '';
        // C-3：回读 phase 级三字段（生成侧 toPipelineDefinition 会写入）
        const description = typeof raw['description'] === 'string' ? raw['description'] : undefined;
        const agentTemplate = typeof raw['agentTemplate'] === 'string' ? raw['agentTemplate'] : undefined;
        const skillTemplate = typeof raw['skillTemplate'] === 'string' ? raw['skillTemplate'] : undefined;
        const skills = toStringArray(raw['skills']);

        // Parse model field (format: "provider/name")
        let model: { provider: string; name: string } | undefined;
        if (typeof raw['model'] === 'string') {
            const parts = (raw['model'] as string).split('/');
            if (parts.length === 2) {
                model = { provider: parts[0], name: parts[1] };
            }
        }

        const artifactTemplates = toStringArray(raw['artifactTemplates']);
        const dependsOn = toStringArray(raw['dependsOn']);

        // 回读 input.files（Gap 0 消费端：buildPhaseAgentInput 注入物料内容）。
        const rawInput = raw['input'] as Record<string, unknown> | undefined;
        const inputFiles = rawInput ? toStringArray(rawInput['files']) : [];
        // C-3：内联文本输入
        const inputText = rawInput && typeof rawInput['text'] === 'string' ? rawInput['text'] : undefined;
        // A-3：声明式文本物料 + 上游产物引用
        const materials = parseMaterials(rawInput?.['materials'], id);
        const sources = parseSources(rawInput?.['sources'], id);
        const input = inputFiles.length > 0 || materials.length > 0 || sources.length > 0 || inputText !== undefined
            ? {
                ...(inputText !== undefined ? { text: inputText } : {}),
                ...(inputFiles.length > 0 ? { files: inputFiles } : {}),
                ...(materials.length > 0 ? { materials } : {}),
                ...(sources.length > 0 ? { sources } : {}),
            }
            : undefined;

        const rawOutput = raw['output'] as Record<string, unknown> | undefined;
        const output = rawOutput &&
            typeof rawOutput.type === 'string' &&
            typeof rawOutput.path === 'string'
            ? { type: rawOutput.type as 'file' | 'variable', path: rawOutput.path }
            : undefined;

        return {
            id,
            name,
            goal,
            skills,
            model,
            artifactTemplates,
            dependsOn,
            // C-3：phase 级三字段回读到运行时契约（存在才写入，保持既有对象形状）
            ...(description ? { description } : {}),
            ...(agentTemplate ? { agentTemplate } : {}),
            ...(skillTemplate ? { skillTemplate } : {}),
            ...(input ? { input } : {}),
            ...(output ? { output } : {}),
        };
    });
}

/**
 * 解析 pipeline.yaml 内容字符串。
 */
export function parsePipelineYaml(content: string): PipelineDefinition {
    const parsed = parseSimpleYaml(content);

    // YAML may include a 'pipeline:' wrapper key — unwrap if present
    const root = (parsed['pipeline'] as Record<string, unknown>) ?? parsed;
    const version = (root['version'] as string) ?? '1.0';
    const name = (root['name'] as string) ?? 'unnamed-pipeline';
    const phases = parsePhases(root['phases']);

    return { version, name, phases };
}

/**
 * 从文件路径读取并解析 pipeline.yaml。
 */
export function parsePipelineYamlFile(filePath: string): PipelineDefinition {
    const absolutePath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(process.cwd(), filePath);
    const content = fs.readFileSync(absolutePath, 'utf-8');
    return parsePipelineYaml(content);
}

// ---------------------------------------------------------------------------
// Phase 调度
// ---------------------------------------------------------------------------

/**
 * 按依赖关系对 Phase 拓扑排序，返回可执行顺序。
 * 若存在循环依赖则抛出。
 */
export function schedulePhases(phases: Phase[]): Phase[] {
    const phaseMap = new Map<string, Phase>();
    for (const p of phases) {
        phaseMap.set(p.id, p);
    }

    const inDegree = new Map<string, number>();
    const adjacency = new Map<string, string[]>();

    for (const p of phases) {
        if (!inDegree.has(p.id)) {
            inDegree.set(p.id, 0);
        }
        if (!adjacency.has(p.id)) {
            adjacency.set(p.id, []);
        }
        for (const dep of p.dependsOn) {
            if (!adjacency.has(dep)) {
                adjacency.set(dep, []);
            }
            adjacency.get(dep)!.push(p.id);
            inDegree.set(p.id, (inDegree.get(p.id) ?? 0) + 1);
        }
    }

    const queue: string[] = [];
    for (const [id, degree] of inDegree) {
        if (degree === 0) {
            queue.push(id);
        }
    }

    const sorted: Phase[] = [];
    while (queue.length > 0) {
        const current = queue.shift()!;
        const phase = phaseMap.get(current);
        if (phase) {
            sorted.push(phase);
        }
        for (const neighbor of adjacency.get(current) ?? []) {
            const newDegree = (inDegree.get(neighbor) ?? 1) - 1;
            inDegree.set(neighbor, newDegree);
            if (newDegree === 0) {
                queue.push(neighbor);
            }
        }
    }

    if (sorted.length !== phases.length) {
        throw new Error(
            `Pipeline: circular dependency detected in phases (sorted ${sorted.length}/${phases.length})`,
        );
    }

    return sorted;
}

/**
 * 为指定 Phase 聚合其所有前置 Phase 的 artifact 路径列表。
 */
export function collectUpstreamArtifacts(
    phaseId: string,
    orderedPhases: Phase[],
    phaseArtifacts: Map<string, string[]>,
): string[] {
    const artifacts: string[] = [];
    const phase = orderedPhases.find((p) => p.id === phaseId);
    if (!phase) return artifacts;

    const visited = new Set<string>();

    function collect(pId: string) {
        if (visited.has(pId)) return;
        visited.add(pId);
        const deps = orderedPhases.find((p) => p.id === pId)?.dependsOn ?? [];
        for (const depId of deps) {
            collect(depId);
            const depArtifacts = phaseArtifacts.get(depId);
            if (depArtifacts) {
                for (const a of depArtifacts) {
                    const prefixed = `@${depId}/${a}`;
                    if (!artifacts.includes(prefixed)) {
                        artifacts.push(prefixed);
                    }
                }
            }
        }
    }

    collect(phaseId);
    return artifacts;
}
