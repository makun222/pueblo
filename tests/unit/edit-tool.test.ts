import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import { providerEditToolArgsSchema } from '../../src/providers/provider-adapter';
import { buildEditApprovalPreview, createEditTool } from '../../src/tools/edit-tool';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

describe('edit tool', () => {
  it('replaces one exact match inside a workspace file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma', 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'beta',
      newText: 'delta',
    });

    expect(result.status).toBe('succeeded');
    expect(fs.readFileSync(filePath, 'utf8')).toContain('delta');
    expect(fs.readFileSync(filePath, 'utf8')).not.toContain('beta');
  });

  it('points whole-file intent at write when oldText does not match', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-miss-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma', 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'text that is not there',
      newText: 'delta',
    });

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('call write once with the full content');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('alpha\nbeta\ngamma');
  });

  it('stages edits in a shadow copy and applies them after keep', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-review-keep-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma', 'utf8');
    let observedShadowPath: string | null = null;

    const editTool = createEditTool({
      getReviewHandler: () => async (review) => {
        observedShadowPath = review.shadowPath;
        expect(fs.existsSync(review.shadowPath)).toBe(true);
        expect(fs.readFileSync(review.shadowPath, 'utf8')).toContain('delta');
        return 'keep';
      },
    });
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'beta',
      newText: 'delta',
    });

    expect(result.status).toBe('succeeded');
    expect(result.output).toContain('decision: keep');
    expect(fs.readFileSync(filePath, 'utf8')).toContain('delta');
    expect(observedShadowPath).not.toBeNull();
    expect(fs.existsSync(observedShadowPath!)).toBe(false);
  });

  it('discards staged edits without mutating the workspace file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-review-discard-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma', 'utf8');

    const editTool = createEditTool({
      getReviewHandler: () => async () => 'discard',
    });
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'beta',
      newText: 'delta',
    });

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('Discarded staged edit');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('alpha\nbeta\ngamma');
  });

  it('creates a missing file when oldText is empty', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-create-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'nested', 'sample.txt');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: '',
      newText: 'alpha\nbeta',
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('Created nested');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('alpha\nbeta');
  });

  it('overwrites a non-empty existing file when oldText is empty and no line range is given', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-create-conflict-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'already here', 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: '',
      newText: 'alpha',
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('Overwrote');
    expect(result.summary).toContain('whole file');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('alpha');
  });

  it('replaces one exact match inside a specified line range', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-ranged-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  return 1;',
      '}',
    ].join('\n'), 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'return 1;',
      newText: 'return 2;',
      startLine: 5,
      endLine: 7,
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('lines 5-7');
    expect(fs.readFileSync(filePath, 'utf8')).toBe([
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  return 2;',
      '}',
    ].join('\n'));
  });

  it('replaces one exact match from the requested start line onward', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-start-only-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  return 1;',
      '}',
    ].join('\n'), 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'return 1;',
      newText: 'return 2;',
      startLine: 5,
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('line 5 onward');
    expect(fs.readFileSync(filePath, 'utf8')).toBe([
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  return 2;',
      '}',
    ].join('\n'));
  });

  it('replaces one exact match up through the requested end line', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-end-only-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'function first() {',
      '  return 1;',
      '}',
      '',
      'function second() {',
      '  return 1;',
      '}',
    ].join('\n'), 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'return 1;',
      newText: 'return 3;',
      endLine: 3,
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('lines 1-3');
    expect(fs.readFileSync(filePath, 'utf8')).toBe([
      'function first() {',
      '  return 3;',
      '}',
      '',
      'function second() {',
      '  return 1;',
      '}',
    ].join('\n'));
  });

  it('rejects ambiguous edits when the exact text appears multiple times', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-ambiguous-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'beta\nalpha\nbeta', 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'beta',
      newText: 'delta',
    });

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('ambiguous');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('beta\nalpha\nbeta');
  });

  it('rejects a line range that falls outside the target file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-range-error-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta', 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'beta',
      newText: 'delta',
      startLine: 2,
      endLine: 3,
    });

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('outside the file bounds');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('alpha\nbeta');
  });

  it('builds an approval preview with short summary and diff-style detail', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-preview-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'function alpha() {',
      '  return 1;',
      '}',
    ].join('\n'), 'utf8');

    const preview = buildEditApprovalPreview({
      cwd: tempDir,
      path: filePath,
      oldText: 'return 1;',
      newText: 'return 2;',
      startLine: 1,
      endLine: 3,
    });

    expect(preview.title).toContain('sample.ts');
    expect(preview.summary).toContain('sample.ts @ lines 1-3');
    expect(preview.summary).toContain('@@ lines 1-3 @@');
    expect(preview.summary).toContain('- return 1;');
    expect(preview.summary).toContain('+ return 2;');
    expect(preview.detail).toContain('Scope: lines 1-3');
    expect(preview.detail).toContain('Current file check: 1 match in scope (exact)');
    expect(preview.detail).toContain('@@ lines 1-3 @@');
    expect(preview.detail).toContain('- return 1;');
    expect(preview.detail).toContain('+ return 2;');
  });

  it('falls back to whitespace-normalized matching when exact match fails', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-fuzzy-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'function alpha() {',
      '    return 1;',
      '}',
    ].join('\n'), 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: '  function alpha() {\n  return 1;',
      newText: 'function alpha() {\n  return 2;',
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('whitespace-normalized');
    expect(fs.readFileSync(filePath, 'utf8')).toBe([
      'function alpha() {',
      '  return 2;',
      '}',
    ].join('\n'));
  });

  it('reports that text exists outside the requested line range', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-miss-scope-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'line one',
      'line two',
      'line three',
      'line four',
      'const target = 42;',
    ].join('\n'), 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'const target = 42;',
      newText: 'const target = 43;',
      startLine: 1,
      endLine: 2,
    });

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('exists once at lines 5-5');
    expect(result.summary).toContain('Re-run edit without startLine/endLine');
  });

  it('reports the closest block and first differing line on a miss', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-miss-close-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.ts');
    fs.writeFileSync(filePath, [
      'const alpha = 1;',
      'const beta = 2;',
      'const gamma = 3;',
    ].join('\n'), 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: filePath,
      oldText: 'const alpha = 1;\nconst beta = 9;',
      newText: 'const beta = 4;',
    });

    expect(result.status).toBe('failed');
    expect(result.summary).toContain('Closest block is at lines 1-2');
    expect(result.summary).toContain('First difference at oldText line 2');
    expect(result.summary).toContain('Read the file');
  });

  it('marks a whole-file overwrite in the approval preview', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-tool-overwrite-preview-'));
    tempDirs.push(tempDir);
    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'existing content', 'utf8');

    const preview = buildEditApprovalPreview({
      cwd: tempDir,
      path: filePath,
      oldText: '',
      newText: 'replacement',
    });

    expect(preview.detail).toContain('Scope: whole file (overwrite)');
    expect(preview.detail).toContain('file already exists and is not empty');
    expect(preview.summary).toContain('whole file (overwrite)');
  });

  it('accepts empty oldText for file creation in the provider schema', () => {
    expect(providerEditToolArgsSchema.parse({
      path: 'nested/sample.txt',
      oldText: '',
      newText: 'alpha',
    })).toEqual({
      path: 'nested/sample.txt',
      oldText: '',
      newText: 'alpha',
    });
  });

  it('automatically exports edited document attachment JSON back to the source docx file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-attachment-docx-'));
    tempDirs.push(tempDir);
    const assetPath = path.join(tempDir, 'attachment.json');
    const sourcePath = path.join(tempDir, 'notes.docx');
    const originalJson = JSON.stringify({
      attachmentId: 'att-doc',
      kind: 'document',
      source: {
        fileName: 'notes.docx',
        originalPath: sourcePath,
        extension: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
      asset: {
        jsonPath: assetPath,
        createdAt: new Date().toISOString(),
        sizeBytes: 0,
        editable: true,
        schemaVersion: 1,
      },
      summary: {
        isLarge: false,
        chunkCount: 1,
        sheetCount: null,
        rowCount: null,
        cellCount: null,
        previewText: 'Original paragraph',
      },
      content: {
        chunks: [
          { index: 0, heading: null, text: 'Original paragraph' },
        ],
      },
    }, null, 2);
    fs.writeFileSync(assetPath, originalJson, 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: assetPath,
      oldText: '"text": "Original paragraph"',
      newText: '"text": "Updated paragraph from edited JSON"',
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('Exported notes.docx');
  expect(result.fileChanges).toHaveLength(2);
  expect(result.fileChanges?.[1]?.absolutePath).toBe(sourcePath);
  expect(result.fileChanges?.[1]?.currentContent).toContain('Updated paragraph from edited JSON');
    expect(fs.existsSync(sourcePath)).toBe(true);

    const extracted = await mammoth.extractRawText({ path: sourcePath });
    expect(extracted.value).toContain('Updated paragraph from edited JSON');
  });

  it('automatically exports edited spreadsheet attachment JSON back to the source xlsx file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-attachment-xlsx-'));
    tempDirs.push(tempDir);
    const assetPath = path.join(tempDir, 'spreadsheet.json');
    const sourcePath = path.join(tempDir, 'budget.xlsx');
    const originalJson = JSON.stringify({
      attachmentId: 'att-xlsx',
      kind: 'spreadsheet',
      source: {
        fileName: 'budget.xlsx',
        originalPath: sourcePath,
        extension: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      asset: {
        jsonPath: assetPath,
        createdAt: new Date().toISOString(),
        sizeBytes: 0,
        editable: true,
        schemaVersion: 1,
      },
      summary: {
        isLarge: false,
        chunkCount: null,
        sheetCount: 1,
        rowCount: 1,
        cellCount: 1,
        previewText: 'Sheet1: A1=Alpha',
      },
      content: {
        sheets: [
          {
            name: 'Sheet1',
            rows: [
              {
                rowIndex: 1,
                cells: [
                  { column: 'A', address: 'A1', value: 'Alpha' },
                ],
              },
            ],
          },
        ],
      },
    }, null, 2);
    fs.writeFileSync(assetPath, originalJson, 'utf8');

    const editTool = createEditTool();
    const result = await editTool({
      cwd: tempDir,
      path: assetPath,
      oldText: '"value": "Alpha"',
      newText: '"value": "Updated Alpha"',
    });

    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('Exported budget.xlsx');
  expect(result.fileChanges).toHaveLength(2);
  expect(result.fileChanges?.[1]?.absolutePath).toBe(sourcePath);
  expect(result.fileChanges?.[1]?.currentContent).toContain('Sheet1!A1 = Updated Alpha');
    expect(fs.existsSync(sourcePath)).toBe(true);

    const workbook = XLSX.readFile(sourcePath);
    expect(workbook.Sheets.Sheet1?.A1?.v).toBe('Updated Alpha');
  });

  it('rejects ranged create-file edits in the provider schema', () => {
    expect(() => providerEditToolArgsSchema.parse({
      path: 'nested/sample.txt',
      oldText: '',
      newText: 'alpha',
      startLine: 1,
      endLine: 2,
    })).toThrow('startLine and endLine are not supported when oldText is empty');
  });

  it('accepts single-sided line bounds in the provider schema for non-create edits', () => {
    expect(providerEditToolArgsSchema.parse({
      path: 'nested/sample.txt',
      oldText: 'alpha',
      newText: 'beta',
      startLine: 5,
    })).toEqual({
      path: 'nested/sample.txt',
      oldText: 'alpha',
      newText: 'beta',
      startLine: 5,
    });

    expect(providerEditToolArgsSchema.parse({
      path: 'nested/sample.txt',
      oldText: 'alpha',
      newText: 'beta',
      endLine: 3,
    })).toEqual({
      path: 'nested/sample.txt',
      oldText: 'alpha',
      newText: 'beta',
      endLine: 3,
    });
  });

  describe('line mode', () => {
    it('replaces a single line with empty oldText + startLine + endLine', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-line-'));
      tempDirs.push(tempDir);
      const filePath = path.join(tempDir, 'sample.txt');
      fs.writeFileSync(filePath, 'line1\nline2\nline3');

      const editTool = createEditTool();
      const result = await editTool({
        cwd: tempDir,
        path: 'sample.txt',
        oldText: '',
        newText: 'replaced',
        startLine: 2,
        endLine: 2,
      });

      expect(result.status).toBe('succeeded');

      const content = fs.readFileSync(filePath, 'utf-8');
      expect(content).toBe('line1\nreplaced\nline3');
    });

    it('replaces multiple lines with empty oldText + startLine + endLine', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-line-'));
      tempDirs.push(tempDir);
      const filePath = path.join(tempDir, 'sample.txt');
      fs.writeFileSync(filePath, 'line1\nline2\nline3\nline4');

      const editTool = createEditTool();
      const result = await editTool({
        cwd: tempDir,
        path: 'sample.txt',
        oldText: '',
        newText: 'new2\nnew3',
        startLine: 2,
        endLine: 3,
      });

      expect(result.status).toBe('succeeded');

      const content = fs.readFileSync(filePath, 'utf-8');
      expect(content).toBe('line1\nnew2\nnew3\nline4');
    });

    it('replaces from startLine to end of file when endLine is omitted', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-line-'));
      tempDirs.push(tempDir);
      const filePath = path.join(tempDir, 'sample.txt');
      fs.writeFileSync(filePath, 'line1\nline2\nline3');

      const editTool = createEditTool();
      const result = await editTool({
        cwd: tempDir,
        path: 'sample.txt',
        oldText: '',
        newText: 'replaced2\nreplaced3',
        startLine: 2,
      });

      expect(result.status).toBe('succeeded');

      const content = fs.readFileSync(filePath, 'utf-8');
      expect(content).toBe('line1\nreplaced2\nreplaced3');
    });

    it('replaces from start of file when only endLine is provided', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-line-'));
      tempDirs.push(tempDir);
      const filePath = path.join(tempDir, 'sample.txt');
      fs.writeFileSync(filePath, 'line1\nline2\nline3');

      const editTool = createEditTool();
      const result = await editTool({
        cwd: tempDir,
        path: 'sample.txt',
        oldText: '',
        newText: 'replaced',
        endLine: 2,
      });

      expect(result.status).toBe('succeeded');

      const content = fs.readFileSync(filePath, 'utf-8');
      expect(content).toBe('replaced\nline3');
    });

    it('handles out-of-bounds startLine gracefully with an error', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-line-'));
      tempDirs.push(tempDir);
      const filePath = path.join(tempDir, 'sample.txt');
      fs.writeFileSync(filePath, 'line1\nline2');

      const editTool = createEditTool();
      const result = await editTool({
        cwd: tempDir,
        path: 'sample.txt',
        oldText: '',
        newText: 'x',
        startLine: 999,
        endLine: 999,
      });

      expect(result.status).toBe('failed');
    });

    it('fails gracefully when using line mode on a non-existent file', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pueblo-edit-line-'));
      tempDirs.push(tempDir);

      const editTool = createEditTool();
      const result = await editTool({
        cwd: tempDir,
        path: 'nonexistent.txt',
        oldText: '',
        newText: 'content',
        startLine: 1,
        endLine: 1,
      });

      expect(result.status).toBe('failed');
    });
  });
});