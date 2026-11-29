import React, { useState } from 'react';
import './tasks.css';
import type {
  UserTask,
  UserTaskPriority,
  UserTaskStatus,
} from '../shared/user-tasks';

const PRIORITY_LABELS: Record<UserTaskPriority, string> = {
  low: 'Low',
  normal: 'Normal',
  high: 'High',
};

const STATUS_LABELS: Record<UserTaskStatus, string> = {
  todo: 'To do',
  doing: 'Running',
  done: 'Done',
};

export interface TasksSidebarProps {
  readonly tasks: readonly UserTask[];
  readonly workspace: string | null;
  readonly isSubmitting: boolean;
  readonly onRun: (task: UserTask) => void | Promise<void>;
  readonly onReload: () => void | Promise<void>;
}

interface TaskFormState {
  readonly title: string;
  readonly detail: string;
  readonly doneCriteria: string;
  readonly priority: UserTaskPriority;
}

const EMPTY_FORM: TaskFormState = {
  title: '',
  detail: '',
  doneCriteria: '',
  priority: 'normal',
};

export function TasksSidebar({ tasks, workspace, isSubmitting, onRun, onReload }: TasksSidebarProps) {
  const [isCreating, setIsCreating] = useState(false);
  const [form, setForm] = useState<TaskFormState>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<TaskFormState>(EMPTY_FORM);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openCount = tasks.filter((task) => task.status !== 'done').length;

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form.title.trim() || busyId === 'new') {
      return;
    }

    setBusyId('new');
    setError(null);
    try {
      await window.electronAPI.tasksCreate({
        title: form.title,
        detail: form.detail,
        doneCriteria: form.doneCriteria,
        priority: form.priority,
        workspace,
      });
      setForm(EMPTY_FORM);
      setIsCreating(false);
      await onReload();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    } finally {
      setBusyId(null);
    }
  };

  const handleStatusChange = async (task: UserTask, status: UserTaskStatus) => {
    setBusyId(task.id);
    setError(null);
    try {
      await window.electronAPI.tasksUpdate({ id: task.id, status });
      await onReload();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (task: UserTask) => {
    if (typeof window.confirm === 'function' && !window.confirm(`Delete ${task.id}: ${task.title}?`)) {
      return;
    }

    setBusyId(task.id);
    setError(null);
    try {
      await window.electronAPI.tasksDelete(task.id);
      if (editingId === task.id) {
        setEditingId(null);
      }
      await onReload();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      setBusyId(null);
    }
  };

  const startEditing = (task: UserTask) => {
    setEditingId(task.id);
    setEditForm({
      title: task.title,
      detail: task.detail,
      doneCriteria: task.doneCriteria,
      priority: task.priority,
    });
  };

  const saveEditing = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingId || !editForm.title.trim()) {
      return;
    }

    setBusyId(editingId);
    setError(null);
    try {
      await window.electronAPI.tasksUpdate({
        id: editingId,
        title: editForm.title,
        detail: editForm.detail,
        doneCriteria: editForm.doneCriteria,
        priority: editForm.priority,
      });
      setEditingId(null);
      await onReload();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : String(updateError));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="task-sidebar-body" aria-label="user-task-list">
      <header className="task-sidebar-header">
        <div>
          <h2 className="task-sidebar-title">Tasks</h2>
          <p className="task-sidebar-subtitle">{openCount} open · run with <code>/task T-001</code></p>
        </div>
        <button
          type="button"
          className="task-button task-button-primary"
          onClick={() => {
            setIsCreating((current) => !current);
            setError(null);
          }}
        >
          {isCreating ? 'Cancel' : 'New task'}
        </button>
      </header>

      {error ? <p className="task-error" role="alert">{error}</p> : null}

      {isCreating ? (
        <form className="task-form" onSubmit={handleCreate}>
          <label className="task-field">
            <span>Title</span>
            <input
              aria-label="Task title"
              value={form.title}
              maxLength={200}
              onChange={(event) => setForm({ ...form, title: event.target.value })}
              placeholder="What should be done?"
              autoFocus
            />
          </label>
          <label className="task-field">
            <span>Detail</span>
            <textarea
              aria-label="Task detail"
              value={form.detail}
              rows={3}
              onChange={(event) => setForm({ ...form, detail: event.target.value })}
              placeholder="Optional context, files, constraints..."
            />
          </label>
          <label className="task-field">
            <span>Done criteria</span>
            <input
              aria-label="Task done criteria"
              value={form.doneCriteria}
              onChange={(event) => setForm({ ...form, doneCriteria: event.target.value })}
              placeholder="Optional acceptance criteria"
            />
          </label>
          <label className="task-field">
            <span>Priority</span>
            <select
              aria-label="Task priority"
              value={form.priority}
              onChange={(event) => setForm({ ...form, priority: event.target.value as UserTaskPriority })}
            >
              {Object.entries(PRIORITY_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
          <button type="submit" className="task-button task-button-primary" disabled={!form.title.trim() || busyId === 'new'}>
            {busyId === 'new' ? 'Adding...' : 'Add task'}
          </button>
        </form>
      ) : null}

      {tasks.length === 0 && !isCreating ? (
        <p className="task-empty">No tasks yet. Add one, then run it from the conversation with <code>/task &lt;id or title&gt;</code>.</p>
      ) : null}

      <ul className="task-list">
        {tasks.map((task) => {
          const isBusy = busyId === task.id;
          const isEditing = editingId === task.id;

          return (
            <li key={task.id} className={`task-item task-item-${task.status}`}>
              {isEditing ? (
                <form className="task-form task-form-inline" onSubmit={saveEditing}>
                  <label className="task-field">
                    <span>Title</span>
                    <input
                      aria-label={`Edit title ${task.id}`}
                      value={editForm.title}
                      maxLength={200}
                      onChange={(event) => setEditForm({ ...editForm, title: event.target.value })}
                    />
                  </label>
                  <label className="task-field">
                    <span>Detail</span>
                    <textarea
                      aria-label={`Edit detail ${task.id}`}
                      value={editForm.detail}
                      rows={3}
                      onChange={(event) => setEditForm({ ...editForm, detail: event.target.value })}
                    />
                  </label>
                  <label className="task-field">
                    <span>Done criteria</span>
                    <input
                      aria-label={`Edit done criteria ${task.id}`}
                      value={editForm.doneCriteria}
                      onChange={(event) => setEditForm({ ...editForm, doneCriteria: event.target.value })}
                    />
                  </label>
                  <label className="task-field">
                    <span>Priority</span>
                    <select
                      aria-label={`Edit priority ${task.id}`}
                      value={editForm.priority}
                      onChange={(event) => setEditForm({ ...editForm, priority: event.target.value as UserTaskPriority })}
                    >
                      {Object.entries(PRIORITY_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                  </label>
                  <div className="task-item-actions">
                    <button type="submit" className="task-button task-button-primary" disabled={!editForm.title.trim() || isBusy}>
                      Save
                    </button>
                    <button type="button" className="task-button" onClick={() => setEditingId(null)}>
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="task-item-heading">
                    <input
                      type="checkbox"
                      aria-label={`Mark ${task.id} done`}
                      checked={task.status === 'done'}
                      disabled={isBusy}
                      onChange={(event) => {
                        void handleStatusChange(task, event.target.checked ? 'done' : 'todo');
                      }}
                    />
                    <span className="task-id">{task.id}</span>
                    <span className="task-title">{task.title}</span>
                  </div>

                  <div className="task-meta">
                    <span className={`task-badge task-badge-${task.status}`}>{STATUS_LABELS[task.status]}</span>
                    <span className={`task-badge task-badge-priority-${task.priority}`}>{PRIORITY_LABELS[task.priority]}</span>
                  </div>

                  {task.detail ? <p className="task-detail">{task.detail}</p> : null}
                  {task.doneCriteria ? <p className="task-done-criteria">Done when: {task.doneCriteria}</p> : null}

                  <div className="task-item-actions">
                    <button
                      type="button"
                      className="task-button task-button-run"
                      aria-label={`Run task ${task.id}`}
                      disabled={isSubmitting || isBusy || task.status === 'done'}
                      onClick={() => {
                        void onRun(task);
                      }}
                    >
                      ▶ Run
                    </button>
                    <button type="button" className="task-button" disabled={isBusy} onClick={() => startEditing(task)}>
                      Edit
                    </button>
                    <button type="button" className="task-button task-button-danger" disabled={isBusy} onClick={() => { void handleDelete(task); }}>
                      Delete
                    </button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
