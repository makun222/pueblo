/**
 * SubAgentDenialRegistry — runtime-only aggregation of approval-denied tool
 * calls per *parent* session.
 *
 * D4 lets a spawned subagent report denials upward via
 * `SubAgentToolDeps.onStatusUpdate(..., { deniedTools })`, but those records
 * only live in the in-memory `SubAgentService`. The channel `/status` command
 * needs them, so the host records the latest snapshot per session here and
 * folds it into the status projection.
 *
 * Records are intentionally NOT persisted to `AgentTask`: they are runtime
 * state tied to the current process lifetime (mirrors the subagent lifecycle).
 */
import type { ToolDenialRecord } from '../task-runner.js';

export class SubAgentDenialRegistry {
  /** Latest cumulative denial list reported per parent session id. */
  private readonly bySession = new Map<string, readonly ToolDenialRecord[]>();

  /**
   * Replace the recorded denials for a session. `onStatusUpdate` reports the
   * subagent's *cumulative* list each time, so we overwrite rather than append
   * (avoids quadratic duplication across repeated 'running' updates).
   */
  record(sessionId: string, denials: readonly ToolDenialRecord[]): void {
    if (denials.length === 0) {
      this.bySession.delete(sessionId);
      return;
    }
    this.bySession.set(sessionId, denials);
  }

  /** Current denial list for a session (empty when none recorded). */
  get(sessionId: string): readonly ToolDenialRecord[] {
    return this.bySession.get(sessionId) ?? [];
  }

  /** Drop a session's denial record (e.g. on /reset). */
  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
