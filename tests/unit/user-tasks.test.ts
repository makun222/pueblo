import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildTaskPrompt,
  resolveTaskReference,
  type UserTask,
} from '../../src/desktop/shared/user-tasks';
import {
  createUserTask,
  deleteUserTask,
  readUserTasks,
  resolveUserTasksStoragePath,
  updateUserTask,
} from '../../src/desktop/main/user-tasks-store';

let tempDir: string;
let storagePath: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pueblo-tasks-'));
  storagePath = resolveUserTasksStoragePath(tempDir);
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('user tasks storage', () => {
  it('returns an empty list when the file does not exist', async () => {
    await expect(readUserTasks(storagePath)).resolves.toEqual([]);
  });

  it('creates tasks with monotonic non-reused ids and persists them', async () => {
    const first = await createUserTask(storagePath, { title: 'First task' });
    const second = await createUserTask(storagePath, { title: 'Second task' });

    expect(first.id).toBe('T-001');
    expect(second.id).toBe('T-002');

    await deleteUserTask(storagePath, second.id);
    const third = await createUserTask(storagePath, { title: 'Third task' });
    expect(third.id).toBe('T-003');

    const stored = await readUserTasks(storagePath);
    expect(stored.map((task) => task.id)).toEqual(['T-001', 'T-003']);
  });

  it('rejects empty titles and trims user input', async () => {
    await expect(createUserTask(storagePath, { title: '   ' })).rejects.toThrow(/title/i);
    const task = await createUserTask(storagePath, { title: '  Trim me  ' });
    expect(task.title).toBe('Trim me');
  });

  it('updates status and sets completedAt only for done tasks', async () => {
    const task = await createUserTask(storagePath, { title: 'Ship it' });

    const running = await updateUserTask(storagePath, { id: task.id, status: 'doing' });
    expect(running.status).toBe('doing');
    expect(running.completedAt).toBeNull();

    const done = await updateUserTask(storagePath, { id: task.id, status: 'done' });
    expect(done.status).toBe('done');
    expect(done.completedAt).not.toBeNull();

    const reopened = await updateUserTask(storagePath, { id: task.id, status: 'todo' });
    expect(reopened.completedAt).toBeNull();
  });

  it('ignores malformed entries instead of failing the whole list', async () => {
    await fs.mkdir(path.dirname(storagePath), { recursive: true });
    await fs.writeFile(storagePath, JSON.stringify([
      null,
      { id: 'T-001' },
      { id: 'T-002', title: 'Valid', status: 'weird', priority: 'urgent' },
    ]), 'utf8');

    const tasks = await readUserTasks(storagePath);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: 'T-002', title: 'Valid', status: 'todo', priority: 'normal' });
  });
});

describe('deterministic task reference resolution', () => {
  const tasks: UserTask[] = [
    {
      id: 'T-001',
      title: '修复登录页',
      detail: '',
      doneCriteria: '',
      status: 'todo',
      priority: 'normal',
      workspace: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      completedAt: null,
      lastRunAt: null,
      lastSessionId: null,
    },
    {
      id: 'T-002',
      title: '修复支付回调',
      detail: '',
      doneCriteria: '',
      status: 'todo',
      priority: 'normal',
      workspace: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      completedAt: null,
      lastRunAt: null,
      lastSessionId: null,
    },
  ];

  it('resolves by full id and by bare number', () => {
    expect(resolveTaskReference(tasks, 'T-002')).toMatchObject({ task: { id: 'T-002' }, matchedBy: 'id' });
    expect(resolveTaskReference(tasks, '1')).toMatchObject({ task: { id: 'T-001' }, matchedBy: 'id' });
    expect(resolveTaskReference(tasks, '#t-2')).toMatchObject({ task: { id: 'T-002' }, matchedBy: 'id' });
  });

  it('resolves by exact title and unique title prefix', () => {
    expect(resolveTaskReference(tasks, '修复登录页')).toMatchObject({ task: { id: 'T-001' }, matchedBy: 'title' });
    expect(resolveTaskReference(tasks, '修复支付')).toMatchObject({ task: { id: 'T-002' }, matchedBy: 'title-prefix' });
  });

  it('reports ambiguous prefixes instead of guessing', () => {
    const result = resolveTaskReference(tasks, '修复');
    expect(result).toMatchObject({ error: 'ambiguous' });
    if ('candidates' in result) {
      expect(result.candidates.map((task) => task.id)).toEqual(['T-001', 'T-002']);
    }
  });

  it('reports not_found for unknown references', () => {
    expect(resolveTaskReference(tasks, 'T-999')).toMatchObject({ error: 'not_found' });
    expect(resolveTaskReference(tasks, '')).toMatchObject({ error: 'not_found' });
  });
});

describe('task prompt', () => {
  it('includes id, title, acceptance criteria and the no-status-write rule', async () => {
    const task = await createUserTask(storagePath, {
      title: 'Refactor parser',
      detail: 'Split into pure functions.',
      doneCriteria: 'All tests pass.',
    });

    const prompt = buildTaskPrompt(task);
    expect(prompt).toContain('Task ID: T-001');
    expect(prompt).toContain('Title: Refactor parser');
    expect(prompt).toContain('All tests pass.');
    expect(prompt).toContain('Split into pure functions.');
    expect(prompt).toContain('Do not add, edit, delete, or re-status tasks');
  });
});
