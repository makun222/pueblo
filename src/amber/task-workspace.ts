// ============================================================================
// task-workspace.ts — Amber 任务工作空间契约
// ----------------------------------------------------------------------------
// 设计初衷：Amber 以「任务」为隔离单位。
//   - 源目录 `<pueblo>/.amber/`：版本化，任务期只读（framework / agent-template /
//     skill-template / artifacts / shared-standards）。
//   - 运行目录 `<pueblo>/.amber/tasks/<taskId>/`：每个任务独占，承载该任务的
//     requirement / meta-pipeline / analysis / pipeline / artifacts。
//
// 统一基准：任务过程文件的读、写都必须以 `taskDir` 为基准，禁止再用
// repoPath（代码工作根）或 puebloPath（框架根）兜底 —— 这正是历史上
// 「跨 repo 读写」与「任务互相覆写」的根因。
// ============================================================================

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Amber 源目录（pueblo 根下，版本化，任务期只读）。 */
export const AMBER_HOME = '.amber';

/** 每个任务的独立子目录根（相对 pueblo 根）。 */
export const AMBER_TASKS_DIR = '.amber/tasks';

/** skill 模板根（D6：唯一 skill 扫描源，替代全树扫描）。 */
export const AMBER_SKILL_TEMPLATE_DIR = '.amber/skill-template';

/** agent 角色模板根。 */
export const AMBER_AGENT_TEMPLATE_DIR = '.amber/agent-template';

/** artifact 模板根（源）。 */
export const AMBER_ARTIFACT_TEMPLATE_DIR = '.amber/artifacts';

/**
 * 从需求文本派生可读 slug（保留 ASCII 字母数字与 CJK，其余折叠为 `-`）。
 * 仅用于 taskId 的人类可读性，不参与路径语义。
 */
export function slugify(input: string, maxLen = 32): string {
    const s = input
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, maxLen)
        .replace(/-+$/g, '');
    return s || 'task';
}

/**
 * 生成任务编号（D2）：`yyyyMMdd-HHmmss-<slug>`。
 * 时间戳保证天然有序且不冲突；slug 便于人工辨识。
 */
export function generateTaskId(requirement: string, now: Date = new Date()): string {
    const p = (n: number) => String(n).padStart(2, '0');
    const ts =
        `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
        `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
    return `${ts}-${slugify(requirement)}`;
}

/** 任务根目录的绝对路径。 */
export function resolveTaskDir(puebloPath: string, taskId: string): string {
    return path.resolve(puebloPath, AMBER_TASKS_DIR, taskId);
}

/** 任务目录相对 pueblo 根的 POSIX 路径（用于 YAML / 契约，跨平台一致）。 */
export function taskDirRel(taskId: string): string {
    return `${AMBER_TASKS_DIR}/${taskId}`;
}

/** 创建任务目录（含 artifacts 子目录），返回绝对路径。 */
export function ensureTaskDir(puebloPath: string, taskId: string): string {
    const dir = resolveTaskDir(puebloPath, taskId);
    fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
    return dir;
}

/**
 * 从 pipeline.yaml 路径推导 taskDir。
 *
 * amber run 只拿到 `--pipeline`，但任务的所有过程文件（requirement / analysis /
 * pipeline / artifacts）都同处 taskDir；pipeline.yaml 必然位于 taskDir 内，
 * 故其 dirname 即 taskDir —— 这是运行期唯一可靠的基准来源。
 */
export function taskDirFromPipeline(pipelinePath: string): string {
    return path.dirname(path.resolve(pipelinePath));
}
