import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertWorkspaceFilePath,
  listWorkspaceDirectory,
  resolveWorkspacePath,
  WorkspacePathError,
} from '../../src/desktop/main/workspace-files';

describe('workspace-files', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pueblo-workspace-files-'));
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'node_modules'));
    await fs.writeFile(path.join(root, 'README.md'), '# Pueblo\n');
    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export {};\n');
    await fs.writeFile(path.join(root, 'a.txt'), 'a\n');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('lists directories before files, alphabetically within each kind', async () => {
    const listing = await listWorkspaceDirectory(root, '');

    expect(listing.path).toBe('');
    expect(listing.truncated).toBe(false);
    expect(listing.entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      'directory:node_modules',
      'directory:src',
      'file:a.txt',
      'file:README.md',
    ]);
  });

  it('lists a nested directory with workspace-relative paths', async () => {
    const listing = await listWorkspaceDirectory(root, 'src');

    expect(listing.path).toBe('src');
    expect(listing.entries).toHaveLength(1);
    expect(listing.entries[0]).toMatchObject({
      name: 'index.ts',
      path: 'src/index.ts',
      kind: 'file',
    });
    expect(listing.entries[0].size).toBeGreaterThan(0);
  });

  it('rejects traversal and absolute paths', async () => {
    expect(() => resolveWorkspacePath(root, '../escape.txt')).toThrow(WorkspacePathError);
    expect(() => resolveWorkspacePath(root, path.join(root, 'a.txt'))).toThrow(WorkspacePathError);
    await expect(listWorkspaceDirectory(root, '../')).rejects.toBeInstanceOf(WorkspacePathError);
  });

  it('rejects directories and missing files before opening', async () => {
    await expect(assertWorkspaceFilePath(root, 'src')).rejects.toThrow(/directory/i);
    await expect(assertWorkspaceFilePath(root, 'missing.md')).rejects.toThrow(/no longer exists/i);
  });

  it('resolves an existing file inside the workspace', async () => {
    const file = await assertWorkspaceFilePath(root, 'src/index.ts');

    expect(file.path).toBe('src/index.ts');
    expect(path.isAbsolute(file.absolutePath)).toBe(true);
    expect(path.basename(file.absolutePath)).toBe('index.ts');
    expect(file.size).toBeGreaterThan(0);
  });

  it('reports a readable error for a missing directory', async () => {
    await expect(listWorkspaceDirectory(root, 'nope')).rejects.toThrow(/no longer exists/i);
  });
});
