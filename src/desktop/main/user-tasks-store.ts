import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  MAX_TASK_DETAIL_LENGTH,
  MAX_TASK_DONE_CRITERIA_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  type UserTask,
  type UserTaskDraft,
  type UserTaskPriority,
  type UserTaskStatus,
  type UserTaskUpdate,
} from '../shared/user-tasks';

/**
 * Node-side persistence for the user task list.
 *
 * Kept out of `shared/user-tasks.ts` so the renderer bundle never pulls in
 * `node:fs` / `node:path` (Vite externalizes them and the build fails).
 */

const USER_TASK_STATUSES: readonly UserTaskStatus[] = ['todo', 'doing', 'done'];
const USER_TASK_PRIORITIES: readonly UserTaskPriority[] = ['low', 'normal', 'high'];

interface UserTasksFile {
  readonly tasks: UserTask[];
  /** Next numeric id to hand out. Persisted so deleted ids are never reused. */
  readonly nextId: number;
}

export function resolveUserTasksStoragePath(baseDir?: string): string {
  const storageDirectory = baseDir ?? process.env.PUEBLO_TASKS_DIR ?? path.join(process.cwd(), '.pueblo');
  return path.join(storageDirectory, 'tasks.json');
}

function parseStatus(value: unknown): UserTaskStatus {
  return typeof value === 'string' && (USER_TASK_STATUSES as readonly string[]).includes(value)
    ? (value as UserTaskStatus)
    : 'todo';
}

function parsePriority(value: unknown): UserTaskPriority {
  return typeof value === 'string' && (USER_TASK_PRIORITIES as readonly string[]).includes(value)
    ? (value as UserTaskPriority)
    : 'normal';
}

function parseNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeStoredTask(value: unknown): UserTask | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  if (!id || !title) {
    return null;
  }

  const now = new Date().toISOString();
  const createdAt = parseNullableString(record.createdAt) ?? now;
  const status = parseStatus(record.status);

  return {
    id,
    title,
    detail: typeof record.detail === 'string' ? record.detail : '',
    doneCriteria: typeof record.doneCriteria === 'string' ? record.doneCriteria : '',
    status,
    priority: parsePriority(record.priority),
    workspace: parseNullableString(record.workspace),
    createdAt,
    updatedAt: parseNullableString(record.updatedAt) ?? createdAt,
    completedAt: status === 'done' ? parseNullableString(record.completedAt) ?? createdAt : null,
    lastRunAt: parseNullableString(record.lastRunAt),
    lastSessionId: parseNullableString(record.lastSessionId),
  };
}

function maxTaskNumber(tasks: readonly UserTask[]): number {
  return tasks.reduce((max, task) => {
    const match = /^T-(\d+)$/i.exec(task.id.trim());
    if (!match) {
      return max;
    }
    const numeric = Number.parseInt(match[1], 10);
    return Number.isFinite(numeric) && numeric > max ? numeric : max;
  }, 0);
}

function formatTaskId(numeric: number): string {
  return `T-${String(numeric).padStart(3, '0')}`;
}

function sortTasks(tasks: UserTask[]): UserTask[] {
  return tasks.sort((a, b) => {
    const aNum = Number.parseInt(a.id.replace(/^T-/i, ''), 10);
    const bNum = Number.parseInt(b.id.replace(/^T-/i, ''), 10);
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
      return aNum - bNum;
    }
    return a.id.localeCompare(b.id);
  });
}

function normalizeTitle(value: string): string {
  const title = value.trim();
  if (!title) {
    throw new Error('Task title is required.');
  }
  if (title.length > MAX_TASK_TITLE_LENGTH) {
    throw new Error(`Task title must be at most ${MAX_TASK_TITLE_LENGTH} characters.`);
  }
  return title;
}

function normalizeDetail(value: string | undefined): string {
  const detail = (value ?? '').trim();
  if (detail.length > MAX_TASK_DETAIL_LENGTH) {
    throw new Error(`Task detail must be at most ${MAX_TASK_DETAIL_LENGTH} characters.`);
  }
  return detail;
}

function normalizeDoneCriteria(value: string | undefined): string {
  const criteria = (value ?? '').trim();
  if (criteria.length > MAX_TASK_DONE_CRITERIA_LENGTH) {
    throw new Error(`Task acceptance criteria must be at most ${MAX_TASK_DONE_CRITERIA_LENGTH} characters.`);
  }
  return criteria;
}

async function readUserTasksFile(storagePath: string): Promise<UserTasksFile> {
  try {
    const raw = await fs.readFile(storagePath, 'utf8');
    if (!raw.trim()) {
      return { tasks: [], nextId: 1 };
    }
    const parsed = JSON.parse(raw) as unknown;
    const rawTasks = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { tasks?: unknown }).tasks)
        ? (parsed as { tasks: unknown[] }).tasks
        : [];
    const tasks = sortTasks(
      rawTasks
        .map((item) => normalizeStoredTask(item))
        .filter((item): item is UserTask => item !== null),
    );
    const storedNextId = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Number.parseInt(String((parsed as { nextId?: unknown }).nextId ?? ''), 10)
      : Number.NaN;
    const nextId = Number.isFinite(storedNextId) && storedNextId > 0
      ? Math.max(storedNextId, maxTaskNumber(tasks) + 1)
      : maxTaskNumber(tasks) + 1;
    return { tasks, nextId };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return { tasks: [], nextId: 1 };
    }
    throw error;
  }
}

export async function readUserTasks(storagePath: string): Promise<UserTask[]> {
  return (await readUserTasksFile(storagePath)).tasks;
}

export async function writeUserTasks(
  storagePath: string,
  tasks: readonly UserTask[],
  nextId: number,
): Promise<void> {
  await fs.mkdir(path.dirname(storagePath), { recursive: true });
  const payload = { nextId, tasks };
  await fs.writeFile(storagePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function createUserTask(storagePath: string, draft: UserTaskDraft): Promise<UserTask> {
  const { tasks, nextId } = await readUserTasksFile(storagePath);
  const now = new Date().toISOString();
  const task: UserTask = {
    id: formatTaskId(nextId),
    title: normalizeTitle(draft.title),
    detail: normalizeDetail(draft.detail),
    doneCriteria: normalizeDoneCriteria(draft.doneCriteria),
    status: 'todo',
    priority: draft.priority ?? 'normal',
    workspace: draft.workspace ?? null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    lastRunAt: null,
    lastSessionId: null,
  };

  await writeUserTasks(storagePath, [...tasks, task], nextId + 1);
  return task;
}

export async function updateUserTask(storagePath: string, update: UserTaskUpdate): Promise<UserTask> {
  const { tasks, nextId } = await readUserTasksFile(storagePath);
  const existing = tasks.find((task) => task.id === update.id);
  if (!existing) {
    throw new Error(`Task ${update.id} was not found.`);
  }

  const now = new Date().toISOString();
  const nextStatus = update.status ?? existing.status;
  const next: UserTask = {
    ...existing,
    title: update.title === undefined ? existing.title : normalizeTitle(update.title),
    detail: update.detail === undefined ? existing.detail : normalizeDetail(update.detail),
    doneCriteria: update.doneCriteria === undefined
      ? existing.doneCriteria
      : normalizeDoneCriteria(update.doneCriteria),
    status: nextStatus,
    priority: update.priority ?? existing.priority,
    workspace: update.workspace === undefined ? existing.workspace : update.workspace,
    updatedAt: now,
    completedAt: nextStatus === 'done'
      ? existing.completedAt ?? now
      : null,
    lastRunAt: update.lastSessionId !== undefined ? now : existing.lastRunAt,
    lastSessionId: update.lastSessionId === undefined ? existing.lastSessionId : update.lastSessionId,
  };

  await writeUserTasks(storagePath, tasks.map((task) => (task.id === next.id ? next : task)), nextId);
  return next;
}

export async function deleteUserTask(storagePath: string, taskId: string): Promise<UserTask[]> {
  const { tasks, nextId } = await readUserTasksFile(storagePath);
  const nextTasks = tasks.filter((task) => task.id !== taskId);
  await writeUserTasks(storagePath, nextTasks, nextId);
  return nextTasks;
}

/** Marks a task as running and records the session that executed it. */
export async function markTaskRunning(
  storagePath: string,
  taskId: string,
  sessionId: string | null,
): Promise<UserTask> {
  return updateUserTask(storagePath, { id: taskId, status: 'doing', lastSessionId: sessionId });
}
