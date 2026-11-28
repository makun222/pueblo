#!/usr/bin/env node
/**
 * P3 metric: how often does `edit` run without a prior `read` of the same path?
 *
 * Usage:
 *   node scripts/report-edit-read-before.cjs [--db .pueblo/pueblo.db] [--days 30] [--top 20]
 *
 * Reads tool_invocations only; never writes to the database.
 */

const path = require('node:path');

/**
 * better-sqlite3 is compiled for Electron's ABI when the desktop app is built,
 * so a plain `node` run fails with ERR_DLOPEN_FAILED. Fall back to the built-in
 * node:sqlite driver (Node >= 22.5) for read-only reporting.
 */
function openReadOnlyDatabase(filePath) {
  try {
    const BetterSqlite3 = require('better-sqlite3');
    const db = new BetterSqlite3(filePath, { readonly: true });
    return { prepare: (sql) => db.prepare(sql), close: () => db.close(), driver: 'better-sqlite3' };
  } catch (error) {
    if (error && error.code !== 'ERR_DLOPEN_FAILED' && error.code !== 'MODULE_NOT_FOUND') {
      throw error;
    }
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(filePath, { readOnly: true });
    return { prepare: (sql) => db.prepare(sql), close: () => db.close(), driver: 'node:sqlite' };
  }
}

function parseArgs(argv) {
  const options = { db: path.join('.pueblo', 'pueblo.db'), days: null, top: 20 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--db' && argv[index + 1]) {
      options.db = argv[index + 1];
      index += 1;
    } else if (arg === '--days' && argv[index + 1]) {
      options.days = Number(argv[index + 1]);
      index += 1;
    } else if (arg === '--top' && argv[index + 1]) {
      options.top = Number(argv[index + 1]);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/report-edit-read-before.cjs [--db <path>] [--days <n>] [--top <n>]');
      process.exit(0);
    }
  }
  return options;
}

/**
 * `tool_invocations.input_summary` has two historical shapes:
 *   1. legacy human text:  "path: src/a.ts\noldTextChars: 0\n..."
 *   2. structured JSON:    {"toolCallId":"...","toolName":"edit","args":{...}}
 * Normalize both into { path, oldTextChars } so the metrics work on either.
 */
function extractInvocation(inputSummary) {
  if (!inputSummary) {
    return { path: null, oldTextChars: null };
  }

  const lineMatch = /^path:\s*(.+)$/m.exec(inputSummary);
  if (lineMatch) {
    const charsMatch = /^oldTextChars:\s*(\d+)$/m.exec(inputSummary);
    return {
      path: lineMatch[1].trim(),
      oldTextChars: charsMatch ? Number(charsMatch[1]) : null,
    };
  }

  try {
    const parsed = JSON.parse(inputSummary);
    const args = parsed && typeof parsed.args === 'object' && parsed.args !== null ? parsed.args : parsed;
    const filePath = typeof args?.path === 'string' ? args.path : null;
    const oldText = typeof args?.oldText === 'string' ? args.oldText : null;
    return { path: filePath, oldTextChars: oldText === null ? null : oldText.length };
  } catch {
    return { path: null, oldTextChars: null };
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const db = openReadOnlyDatabase(options.db);

  const where = ["tool_name IN ('read', 'edit', 'write')"];
  const params = [];
  if (Number.isFinite(options.days) && options.days > 0) {
    where.push('created_at >= ?');
    params.push(new Date(Date.now() - options.days * 24 * 60 * 60 * 1000).toISOString());
  }

  const rows = db.prepare(`
    SELECT task_id, tool_name, input_summary, result_status, created_at
    FROM tool_invocations
    WHERE ${where.join(' AND ')}
    ORDER BY created_at ASC
  `).all(...params);
  db.close();

  const readPathsByTask = new Map();
  let edits = 0;
  let editsWithoutRead = 0;
  let writes = 0;
  let overwrites = 0;
  const unreadByPath = new Map();

  for (const row of rows) {
    const { path: filePath, oldTextChars } = extractInvocation(row.input_summary);
    if (!filePath) {
      continue;
    }

    const key = `${row.task_id}\u0000${filePath}`;
    if (row.tool_name === 'read') {
      readPathsByTask.set(key, true);
      continue;
    }

    if (row.tool_name === 'write') {
      writes += 1;
      continue;
    }

    edits += 1;
    if (oldTextChars === 0) {
      overwrites += 1;
    }

    if (!readPathsByTask.has(key)) {
      editsWithoutRead += 1;
      const current = unreadByPath.get(filePath) || { count: 0, failed: 0 };
      current.count += 1;
      if (row.result_status === 'failed') {
        current.failed += 1;
      }
      unreadByPath.set(filePath, current);
    }
  }

  const ratio = edits === 0 ? 0 : (editsWithoutRead / edits) * 100;
  console.log(`DB: ${options.db}`);
  console.log(`edit calls: ${edits}`);
  console.log(`edit calls without a prior read of the same path: ${editsWithoutRead} (${ratio.toFixed(1)}%)`);
  console.log(`whole-file overwrite edit calls (oldTextChars=0): ${overwrites}`);
  console.log(`write calls: ${writes}`);
  if (unreadByPath.size > 0) {
    console.log(`\nTop ${options.top} unread-then-edit paths:`);
    [...unreadByPath.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, options.top)
      .forEach(([filePath, stats]) => {
        console.log(`  ${stats.count.toString().padStart(4)} (${stats.failed} failed)  ${filePath}`);
      });
  }
}

main();
