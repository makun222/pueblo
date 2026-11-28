/**
 * Text matching helpers for the `edit` tool.
 *
 * Exact matching is always tried first. When it fails, progressively looser
 * whitespace-insensitive tiers are attempted. A looser tier is only accepted
 * when it produces exactly one match; ambiguous matches stay errors.
 */

export type EditMatchTier = 'exact' | 'ws-trim' | 'ws-collapse';

export interface EditTextMatch {
  readonly start: number;
  readonly end: number;
  readonly tier: EditMatchTier;
}

export interface EditTextMatchResult {
  readonly tier: EditMatchTier | null;
  readonly matches: readonly EditTextMatch[];
}

interface TextLine {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const MIN_FUZZY_CHARS = 24;
const MAX_DIAGNOSTIC_MATCHES = 3;

const TIERS: readonly EditMatchTier[] = ['exact', 'ws-trim', 'ws-collapse'];

export function toLogicalLines(content: string): TextLine[] {
  const lines: TextLine[] = [];
  let start = 0;

  while (start <= content.length) {
    const newlineIndex = content.indexOf('\n', start);
    const end = newlineIndex === -1 ? content.length : newlineIndex;
    lines.push({ start, end, text: content.slice(start, end) });
    if (newlineIndex === -1) {
      break;
    }
    start = newlineIndex + 1;
  }

  return lines;
}

export function splitSearchLines(search: string): string[] {
  const lines = search.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    return lines.slice(0, -1);
  }
  return lines;
}

function normalizeLine(line: string, tier: EditMatchTier): string {
  if (tier === 'exact') {
    return line;
  }

  if (tier === 'ws-trim') {
    return line.replace(/[ \t]+$/, '');
  }

  return line.replace(/\s+/g, ' ').trim();
}

function isFuzzyAllowed(search: string, searchLines: readonly string[]): boolean {
  return searchLines.length >= 2 || search.trim().length >= MIN_FUZZY_CHARS;
}

function collectExactMatches(content: string, search: string): EditTextMatch[] {
  if (search.length === 0) {
    return [];
  }

  const matches: EditTextMatch[] = [];
  let fromIndex = 0;

  while (fromIndex <= content.length) {
    const index = content.indexOf(search, fromIndex);
    if (index === -1) {
      break;
    }
    matches.push({ start: index, end: index + search.length, tier: 'exact' });
    fromIndex = index + 1;
  }

  return matches;
}

function collectLineMatches(
  content: string,
  searchLines: readonly string[],
  tier: EditMatchTier,
): EditTextMatch[] {
  const contentLines = toLogicalLines(content);
  if (searchLines.length === 0 || contentLines.length < searchLines.length) {
    return [];
  }

  const normalizedSearch = searchLines.map((line) => normalizeLine(line, tier));
  const matches: EditTextMatch[] = [];

  for (let startIndex = 0; startIndex <= contentLines.length - searchLines.length; startIndex += 1) {
    let matched = true;
    for (let offset = 0; offset < normalizedSearch.length; offset += 1) {
      if (normalizeLine(contentLines[startIndex + offset].text, tier) !== normalizedSearch[offset]) {
        matched = false;
        break;
      }
    }

    if (matched) {
      const first = contentLines[startIndex];
      const last = contentLines[startIndex + searchLines.length - 1];
      matches.push({ start: first.start, end: last.end, tier });
    }
  }

  return matches;
}

/**
 * Find matches in `content` for `search`, from strict to tolerant.
 * Returns the first tier that produced at least one match.
 */
export function findEditTextMatches(content: string, search: string): EditTextMatchResult {
  if (search.length === 0) {
    return { tier: null, matches: [] };
  }

  const exactMatches = collectExactMatches(content, search);
  if (exactMatches.length > 0) {
    return { tier: 'exact', matches: exactMatches };
  }

  const searchLines = splitSearchLines(search);
  if (!isFuzzyAllowed(search, searchLines)) {
    return { tier: null, matches: [] };
  }

  for (const tier of TIERS) {
    if (tier === 'exact') {
      continue;
    }
    const matches = collectLineMatches(content, searchLines, tier);
    if (matches.length > 0) {
      return { tier, matches };
    }
  }

  return { tier: null, matches: [] };
}

export function lineNumberAt(content: string, offset: number): number {
  const bounded = Math.max(0, Math.min(offset, content.length));
  let line = 1;
  for (let index = 0; index < bounded; index += 1) {
    if (content.charCodeAt(index) === 10) {
      line += 1;
    }
  }
  return line;
}

export function describeMatchLocations(content: string, matches: readonly EditTextMatch[]): string {
  return matches
    .slice(0, MAX_DIAGNOSTIC_MATCHES)
    .map((match) => `${lineNumberAt(content, match.start)}-${lineNumberAt(content, match.end)}`)
    .join(', ');
}

/**
 * Single decision-rule hint appended to `edit` failure messages. Kept next to
 * the diagnostics so the error text and the tool description cannot drift.
 */
export const EDIT_WHOLE_FILE_HINT =
  'If you meant to replace the entire file, call write once with the full content instead of retrying edit.';

/**
 * Build an actionable message for a zero-match edit.
 *
 * The message answers three questions the model needs in order to correct
 * itself: was the text found anywhere else, was it found outside the requested
 * scope, and which line of `oldText` disagrees with the file.
 */
export function describeEditTextMiss(input: {
  readonly content: string;
  readonly scopedContent: string;
  readonly scopeStartOffset: number;
  readonly scopeLabel: string;
  readonly search: string;
}): string {
  const scopedLabel = input.scopeLabel === 'file' ? '' : ` within ${input.scopeLabel}`;
  const wholeFile = findEditTextMatches(input.content, input.search);

  if (wholeFile.matches.length === 1) {
    const match = wholeFile.matches[0];
    const startLine = lineNumberAt(input.content, match.start);
    const endLine = lineNumberAt(input.content, match.end);
    const scopeNote = input.scopeLabel === 'file'
      ? ''
      : ` Requested scope was ${input.scopeLabel}, which starts at line ${lineNumberAt(input.content, input.scopeStartOffset)}.`;
    return `Text was not found${scopedLabel} but exists once at lines ${startLine}-${endLine} (${match.tier} match).${scopeNote} Re-run edit without startLine/endLine, or adjust the line range to cover lines ${startLine}-${endLine}.`;
  }

  if (wholeFile.matches.length > 1) {
    return `Text was not found${scopedLabel}; ${wholeFile.matches.length} ${wholeFile.tier} matches exist in the whole file at lines ${describeMatchLocations(input.content, wholeFile.matches)}. Pass a narrower startLine/endLine or include surrounding unique lines.`;
  }

  const hint = describeClosestBlock(input.content, input.scopedContent, input.scopeStartOffset, input.search);
  if (hint) {
    return `Exact text to replace was not found in ${input.scopeLabel === 'file' ? 'the file' : input.scopeLabel}. ${hint} Read the file and pass the current text verbatim, or retry with startLine/endLine. ${EDIT_WHOLE_FILE_HINT}`;
  }

  return `Exact text to replace was not found in ${input.scopeLabel === 'file' ? 'the file' : input.scopeLabel}, and no similar block exists. The file may have changed since it was read; read it again before editing. ${EDIT_WHOLE_FILE_HINT}`;
}

function describeClosestBlock(
  content: string,
  scopedContent: string,
  scopeStartOffset: number,
  search: string,
): string | null {
  const searchLines = splitSearchLines(search);
  if (searchLines.length === 0 || search.trim().length === 0) {
    return null;
  }

  const contentLines = toLogicalLines(scopedContent);
  const normalizedSearch = searchLines.map((line) => normalizeLine(line, 'ws-collapse'));
  let bestStart = -1;
  let bestScore = 0;

  for (let startIndex = 0; startIndex <= contentLines.length - 1; startIndex += 1) {
    let score = 0;
    for (let offset = 0; offset < normalizedSearch.length && startIndex + offset < contentLines.length; offset += 1) {
      if (normalizeLine(contentLines[startIndex + offset].text, 'ws-collapse') === normalizedSearch[offset]) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = startIndex;
    }
  }

  if (bestStart < 0 || bestScore < Math.max(1, Math.ceil(normalizedSearch.length * 0.5))) {
    return null;
  }

  let firstMismatch = 0;
  for (let offset = 0; offset < normalizedSearch.length; offset += 1) {
    const actual = startIndexSafeText(contentLines, bestStart + offset);
    if (actual === null || normalizeLine(actual, 'ws-collapse') !== normalizedSearch[offset]) {
      firstMismatch = offset;
      break;
    }
  }

  const fileStartLine = lineNumberAt(content, scopeStartOffset + contentLines[bestStart].start);
  const fileEndLine = lineNumberAt(
    content,
    scopeStartOffset + contentLines[Math.min(contentLines.length - 1, bestStart + searchLines.length - 1)].start,
  );
  const actualLine = startIndexSafeText(contentLines, bestStart + firstMismatch);
  const expectedLine = searchLines[firstMismatch];

  if (actualLine === null) {
    return `Closest block starts at lines ${fileStartLine}-${fileEndLine} but is shorter than oldText; oldText line ${firstMismatch + 1} has no counterpart.`;
  }

  return `Closest block is at lines ${fileStartLine}-${fileEndLine} (${bestScore}/${searchLines.length} lines equal after whitespace normalization). First difference at oldText line ${firstMismatch + 1}: expected ${formatSnippet(expectedLine)}, file has ${formatSnippet(actualLine)}.`;
}

function startIndexSafeText(lines: readonly TextLine[], index: number): string | null {
  return index >= 0 && index < lines.length ? lines[index].text : null;
}

function formatSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const clipped = collapsed.length > 80 ? `${collapsed.slice(0, 77)}...` : collapsed;
  return JSON.stringify(clipped);
}
