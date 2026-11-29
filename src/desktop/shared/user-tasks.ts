/**
 * User-owned task list — pure model layer.
 *
 * IMPORTANT: this module is bundled into the renderer, so it must stay free of
 * Node-only imports (`node:fs`, `node:path`, `process`). Persistence lives in
 * `src/desktop/main/user-tasks-store.ts`.
 *
 * Deliberately small: no subtasks, no dependencies, no due dates. The user
 * plans; the agent executes. The agent never writes task status back.
 */

export const MAX_TASK_TITLE_LENGTH = 200;
export const MAX_TASK_DETAIL_LENGTH = 20_000;
export const MAX_TASK_DONE_CRITERIA_LENGTH = 2_000;

export type UserTaskStatus = 'todo' | 'doing' | 'done';
export type UserTaskPriority = 'low' | 'normal' | 'high';

export interface UserTask {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly doneCriteria: string;
  readonly status: UserTaskStatus;
  readonly priority: UserTaskPriority;
  readonly workspace: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastSessionId: string | null;
}

export interface UserTaskDraft {
  readonly title: string;
  readonly detail?: string;
  readonly doneCriteria?: string;
  readonly priority?: UserTaskPriority;
  readonly workspace?: string | null;
}

export interface UserTaskUpdate {
  readonly id: string;
  readonly title?: string;
  readonly detail?: string;
  readonly doneCriteria?: string;
  readonly priority?: UserTaskPriority;
  readonly status?: UserTaskStatus;
  readonly workspace?: string | null;
  readonly lastSessionId?: string | null;
}

export interface TaskResolutionSuccess {
  readonly task: UserTask;
  readonly matchedBy: 'id' | 'title' | 'title-prefix';
}

export interface TaskResolutionFailure {
  readonly error: 'not_found' | 'ambiguous';
  readonly candidates: readonly UserTask[];
}

export type TaskResolution = TaskResolutionSuccess | TaskResolutionFailure;

function normalizeReference(reference: string): string {
  return reference.trim().replace(/^#+/, '').trim();
}

/**
 * Resolves a user-typed reference (`/task T-3`, `/task 3`, `/task 修复登录`)
 * deterministically. Never asks the model to guess which task was meant.
 */
export function resolveTaskReference(
  tasks: readonly UserTask[],
  reference: string,
): TaskResolution {
  const ref = normalizeReference(reference);
  if (!ref) {
    return { error: 'not_found', candidates: [] };
  }

  const lowered = ref.toLowerCase();

  const byId = tasks.find((task) => task.id.toLowerCase() === lowered);
  if (byId) {
    return { task: byId, matchedBy: 'id' };
  }

  const numericMatch = /^(?:t-?)?(\d+)$/.exec(lowered);
  if (numericMatch) {
    const wanted = Number.parseInt(numericMatch[1], 10);
    const byNumber = tasks.find((task) => {
      const match = /^t-(\d+)$/i.exec(task.id);
      return match ? Number.parseInt(match[1], 10) === wanted : false;
    });
    if (byNumber) {
      return { task: byNumber, matchedBy: 'id' };
    }
  }

  const byTitle = tasks.filter((task) => task.title.toLowerCase() === lowered);
  if (byTitle.length === 1) {
    return { task: byTitle[0], matchedBy: 'title' };
  }
  if (byTitle.length > 1) {
    return { error: 'ambiguous', candidates: byTitle };
  }

  if (lowered.length >= 2) {
    const byPrefix = tasks.filter((task) => task.title.toLowerCase().startsWith(lowered));
    if (byPrefix.length === 1) {
      return { task: byPrefix[0], matchedBy: 'title-prefix' };
    }
    if (byPrefix.length > 1) {
      return { error: 'ambiguous', candidates: byPrefix };
    }
  }

  return { error: 'not_found', candidates: [] };
}

/** Expands a stored task into the prompt sent to the current tab's agent. */
export function buildTaskPrompt(task: UserTask): string {
  const lines: string[] = [
    'Execute the following task from the user\'s task list.',
    '',
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
  ];

  if (task.doneCriteria.trim()) {
    lines.push('', 'Acceptance criteria:', task.doneCriteria.trim());
  }

  lines.push('', 'Task detail:', task.detail.trim() ? task.detail.trim() : '(No additional detail provided.)');
  lines.push(
    '',
    'Rules:',
    '- Treat this as the user\'s explicit request and carry it out now.',
    '- Do not add, edit, delete, or re-status tasks in the task list; the user owns task status.',
    '- If the task is ambiguous or requires a destructive change, ask before proceeding.',
  );

  return lines.join('\n');
}

export function isTerminalTaskStatus(status: UserTaskStatus): boolean {
  return status === 'done';
}
