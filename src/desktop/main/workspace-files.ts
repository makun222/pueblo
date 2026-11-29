import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  DesktopWorkspaceDirectoryListing,
  DesktopWorkspaceEntry,
  DesktopWorkspaceFilePath,
} from '../shared/ipc-contract';

/**
 * Upper bound on entries returned for one directory. Guards the renderer
 * against pathological folders (build output, vendored dependencies) while
 * keeping the payload small enough to cross IPC in one frame.
 */
const MAX_DIRECTORY_ENTRIES = 2000;

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspacePathError';
  }
}

function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function toWorkspaceRelativePath(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).split(path.sep).join('/');
}

/**
 * Lexically resolves a workspace-relative path and rejects traversal or
 * absolute inputs that land outside `root`.
 */
export function resolveWorkspacePath(root: string, relativePath: string | null | undefined): string {
  const trimmedRoot = root.trim();
  if (trimmedRoot.length === 0) {
    throw new WorkspacePathError('Workspace root is not set.');
  }

  const resolvedRoot = path.resolve(trimmedRoot);
  const candidate = (relativePath ?? '').trim();
  if (candidate.length > 0 && path.isAbsolute(candidate)) {
    throw new WorkspacePathError('Absolute paths are not allowed; pass a workspace-relative path.');
  }

  const resolvedTarget = path.resolve(resolvedRoot, candidate);
  if (!isPathInside(resolvedRoot, resolvedTarget)) {
    throw new WorkspacePathError('Path escapes the workspace root.');
  }
  return resolvedTarget;
}

function compareEntries(left: DesktopWorkspaceEntry, right: DesktopWorkspaceEntry): number {
  if (left.kind !== right.kind) {
    return left.kind === 'directory' ? -1 : 1;
  }
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
}

async function describeEntry(absolutePath: string, relativePath: string, dirent: import('node:fs').Dirent): Promise<DesktopWorkspaceEntry> {
  const base: DesktopWorkspaceEntry = {
    name: dirent.name,
    path: relativePath,
    kind: dirent.isDirectory() ? 'directory' : 'file',
  };

  try {
    const stats = await fs.stat(absolutePath);
    return {
      ...base,
      kind: stats.isDirectory() ? 'directory' : 'file',
      size: stats.isDirectory() ? null : stats.size,
      modifiedAtMs: stats.mtimeMs,
    };
  } catch {
    // Broken link or a file deleted between readdir and stat: keep the entry
    // visible so the user can still open/see it, but without size metadata.
    return { ...base, size: null, modifiedAtMs: null };
  }
}

/** Lists one directory inside the workspace. Never follows symlinked folders. */
export async function listWorkspaceDirectory(
  root: string,
  relativePath?: string | null,
): Promise<DesktopWorkspaceDirectoryListing> {
  const resolvedRoot = path.resolve(root.trim());
  const absolutePath = resolveWorkspacePath(resolvedRoot, relativePath);
  let dirents: import('node:fs').Dirent[];
  try {
    dirents = await fs.readdir(absolutePath, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new WorkspacePathError('Directory no longer exists.');
    }
    if (code === 'ENOTDIR') {
      throw new WorkspacePathError('Path is not a directory.');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new WorkspacePathError('Permission denied while reading this directory.');
    }
    throw error;
  }

  const visible = dirents
    .filter((dirent) => dirent.name !== '.' && dirent.name !== '..')
    .sort((left, right) => {
      const leftDirectory = left.isDirectory() ? 0 : 1;
      const rightDirectory = right.isDirectory() ? 0 : 1;
      if (leftDirectory !== rightDirectory) {
        return leftDirectory - rightDirectory;
      }
      return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
    });

  const limited = visible.slice(0, MAX_DIRECTORY_ENTRIES);
  const entries: DesktopWorkspaceEntry[] = [];
  for (const dirent of limited) {
    const childAbsolute = path.join(absolutePath, dirent.name);
    const childRelative = toWorkspaceRelativePath(resolvedRoot, childAbsolute);
    // Symlinks (including Windows junctions) are reported as files: following
    // them could expose a tree outside the workspace.
    if (dirent.isSymbolicLink()) {
      entries.push({
        name: dirent.name,
        path: childRelative,
        kind: 'file',
        size: null,
        modifiedAtMs: null,
      });
      continue;
    }
    entries.push(await describeEntry(childAbsolute, childRelative, dirent));
  }

  entries.sort(compareEntries);

  return {
    root: resolvedRoot,
    path: toWorkspaceRelativePath(resolvedRoot, absolutePath),
    entries,
    truncated: visible.length > limited.length,
  };
}

/**
 * Resolves and validates a file to open with the OS default application.
 * Rejects directories and symlinks that resolve outside the workspace.
 */
export async function assertWorkspaceFilePath(
  root: string,
  relativePath: string,
): Promise<DesktopWorkspaceFilePath> {
  if (relativePath.trim().length === 0) {
    throw new WorkspacePathError('No file path was provided.');
  }

  const absolutePath = resolveWorkspacePath(root, relativePath);
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await fs.realpath(path.resolve(root.trim()));
    realTarget = await fs.realpath(absolutePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new WorkspacePathError('File no longer exists.');
    }
    throw error;
  }

  if (!isPathInside(realRoot, realTarget)) {
    throw new WorkspacePathError('File resolves outside the workspace root.');
  }

  const stats = await fs.stat(realTarget);
  if (stats.isDirectory()) {
    throw new WorkspacePathError('Path is a directory; open it from the tree instead.');
  }

  return {
    absolutePath: realTarget,
    path: toWorkspaceRelativePath(realRoot, realTarget),
    size: stats.size,
    modifiedAtMs: stats.mtimeMs,
  };
}
