import React, { useEffect, useState } from 'react';
import { ToolbarIcon, type ThemeName } from './icons';
import type { DesktopWorkspaceDirectoryListing, DesktopWorkspaceEntry } from '../shared/ipc-contract';

interface FileExplorerProps {
  readonly tabId: string | null;
  readonly workspace: string | null;
  readonly theme: ThemeName;
  /** Bump to force a full reload of the tree (manual refresh / tab switch). */
  readonly refreshToken: number;
}

function formatIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  return cleaned.length > 0 ? cleaned : 'Filesystem request failed.';
}

interface WorkspaceTreeNodeProps {
  readonly tabId: string | null;
  readonly entry: DesktopWorkspaceEntry;
  readonly depth: number;
  readonly theme: ThemeName;
  readonly onError: (message: string) => void;
}

function WorkspaceTreeNode({ tabId, entry, depth, theme, onError }: WorkspaceTreeNodeProps) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [children, setChildren] = useState<DesktopWorkspaceEntry[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [nodeError, setNodeError] = useState<string | null>(null);

  const loadChildren = async (): Promise<void> => {
    setLoading(true);
    setNodeError(null);
    try {
      const api = window.electronAPI;
      if (!api?.listWorkspaceDirectory) {
        throw new Error('File explorer bridge is unavailable.');
      }
      const listing = await api.listWorkspaceDirectory({ tabId, path: entry.path });
      setChildren(listing.entries);
      setTruncated(listing.truncated);
    } catch (error) {
      setChildren([]);
      setNodeError(formatIpcError(error));
    } finally {
      setLoading(false);
    }
  };

  const openFile = async (): Promise<void> => {
    try {
      const api = window.electronAPI;
      if (!api?.openWorkspaceFile) {
        throw new Error('File explorer bridge is unavailable.');
      }
      const result = await api.openWorkspaceFile({ tabId, path: entry.path });
      if (!result.opened) {
        onError(result.error?.trim() || `Could not open ${entry.name}.`);
      }
    } catch (error) {
      onError(formatIpcError(error));
    }
  };

  const handleActivate = (): void => {
    if (entry.kind === 'directory') {
      const next = !expanded;
      setExpanded(next);
      if (next && children === null) {
        void loadChildren();
      }
      return;
    }
    void openFile();
  };

  return (
    <li role="treeitem" aria-expanded={entry.kind === 'directory' ? expanded : undefined}>
      <button
        type="button"
        className={`workspace-explorer-row${entry.kind === 'directory' ? ' is-directory' : ' is-file'}`}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
        title={entry.path || entry.name}
        onClick={handleActivate}
      >
        <span className={`workspace-explorer-chevron${expanded ? ' is-expanded' : ''}`} aria-hidden="true">
          {entry.kind === 'directory' ? '▸' : ''}
        </span>
        <ToolbarIcon name={entry.kind === 'directory' ? 'folder' : 'file'} theme={theme} />
        <span className="workspace-explorer-name">{entry.name}</span>
        {entry.kind === 'file' && loading ? <span className="workspace-explorer-spinner">…</span> : null}
      </button>

      {entry.kind === 'directory' && expanded ? (
        <ul role="group" className="workspace-explorer-group">
          {loading ? (
            <li className="workspace-explorer-hint" style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>
              Loading…
            </li>
          ) : null}
          {nodeError ? (
            <li className="workspace-explorer-hint is-error" style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>
              {nodeError}
            </li>
          ) : null}
          {!loading && !nodeError && children?.length === 0 ? (
            <li className="workspace-explorer-hint" style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>
              Empty
            </li>
          ) : null}
          {children?.map((child) => (
            <WorkspaceTreeNode
              key={child.path}
              tabId={tabId}
              entry={child}
              depth={depth + 1}
              theme={theme}
              onError={onError}
            />
          ))}
          {truncated ? (
            <li className="workspace-explorer-hint" style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>
              Listing truncated
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * Workspace file sidebar: lazy directory tree rooted at the active tab's
 * workspace. Files are handed to the OS default application — Pueblo never
 * edits them in-place.
 */
export function FileExplorer({ tabId, workspace, theme, refreshToken }: FileExplorerProps) {
  const [listing, setListing] = useState<DesktopWorkspaceDirectoryListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setListing(null);

    if (!workspace) {
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }

    const api = window.electronAPI;
    if (!api?.listWorkspaceDirectory) {
      setError('File explorer bridge is unavailable.');
      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    void api
      .listWorkspaceDirectory({ tabId, path: '' })
      .then((next) => {
        if (!cancelled) {
          setListing(next);
        }
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setError(formatIpcError(loadError));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [tabId, workspace, refreshToken, localRefresh]);

  return (
    <aside className="workspace-explorer" aria-label="Workspace files">
      <header className="workspace-explorer-header">
        <div className="workspace-explorer-heading">
          <span className="workspace-explorer-title">Files</span>
          <span className="workspace-explorer-root" title={workspace ?? undefined}>
            {workspace ?? 'No workspace'}
          </span>
        </div>
        <button
          type="button"
          className="workspace-explorer-refresh"
          aria-label="Refresh file tree"
          title="Refresh file tree"
          disabled={!workspace || loading}
          onClick={() => setLocalRefresh((value) => value + 1)}
        >
          ⟳
        </button>
      </header>

      {error ? (
        <div className="workspace-explorer-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="workspace-explorer-body">
        {!workspace ? <div className="workspace-explorer-hint">Set a workspace to browse files.</div> : null}
        {workspace && loading && !listing ? <div className="workspace-explorer-hint">Loading…</div> : null}
        {listing ? (
          <>
            {listing.entries.length === 0 ? <div className="workspace-explorer-hint">Empty directory</div> : null}
            <ul role="tree" className="workspace-explorer-tree" aria-label={`Files in ${workspace}`}>
              {listing.entries.map((entry) => (
                <WorkspaceTreeNode
                  key={entry.path}
                  tabId={tabId}
                  entry={entry}
                  depth={0}
                  theme={theme}
                  onError={setError}
                />
              ))}
            </ul>
            {listing.truncated ? <div className="workspace-explorer-hint">Listing truncated</div> : null}
          </>
        ) : null}
      </div>
    </aside>
  );
}
