import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  NewFileMode,
  PreviewEntry,
  SecureWriteToolInput,
  ValidatedTargetPlan,
} from '../shared/contracts';

export interface PreparedWritePreview {
  previewEntries: PreviewEntry[];
  templatePreview: string | null;
  willOverwrite: boolean;
}

export interface SecureWriteOutcome {
  createdFile: boolean;
  fieldsWritten: number;
  targetsWritten: string[];
}

const SAFE_BARE_DOTENV_RE = /^[A-Za-z0-9_./:@+-]+$/;
const DOTENV_ASSIGNMENT_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=)(.*)$/;

export function formatDotenvValue(value: string): string {
  if (value.length === 0) return '""';
  if (SAFE_BARE_DOTENV_RE.test(value)) return value;
  const hasNewline = value.includes('\n') || value.includes('\r');
  if (!hasNewline && (value.includes('$') || value.includes('`')) && !value.includes("'")) {
    return `'${value}'`;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

interface DotenvEntrySpan {
  key: string;
  prefix: string;
  startLine: number;
  endLine: number;
}

function endsUnescapedQuote(segment: string, quote: '"' | "'"): boolean {
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (ch === quote) {
      return true;
    }
  }
  return false;
}

export function scanDotenvEntries(content: string): {
  eol: '\r\n' | '\n';
  lines: string[];
  hasTrailingNewline: boolean;
  entries: DotenvEntrySpan[];
} {
  const eol: '\r\n' | '\n' = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  const normalized = content.replace(/\r\n/g, '\n');
  const rawLines = normalized.length === 0 ? [] : normalized.split('\n');
  if (hasTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const entries: DotenvEntrySpan[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const match = DOTENV_ASSIGNMENT_RE.exec(rawLines[i]);
    if (!match) continue;
    const prefix = match[1];
    const key = match[2];
    const rest = match[4].trimStart();
    let endLine = i;

    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quote = rest[0] as '"' | "'";
      let closed = endsUnescapedQuote(rest.slice(1), quote);
      while (!closed && endLine + 1 < rawLines.length) {
        endLine++;
        closed = endsUnescapedQuote(rawLines[endLine], quote);
      }
    }

    entries.push({ key, prefix, startLine: i, endLine });
    i = endLine;
  }

  return { eol, lines: rawLines, hasTrailingNewline, entries };
}

export function applyDotenvUpdates(
  existingContent: string,
  updates: ReadonlyArray<{ key: string; value: string }>,
): string {
  const { eol, lines, entries } = scanDotenvEntries(existingContent);
  const updateMap = new Map(updates.map((u) => [u.key, u.value]));
  const updatedKeys = new Set<string>();

  const spansByStart = new Map<number, DotenvEntrySpan>();
  for (const span of entries) {
    spansByStart.set(span.startLine, span);
  }

  const outputLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const span = spansByStart.get(i);
    if (span && updateMap.has(span.key)) {
      const formatted = formatDotenvValue(updateMap.get(span.key)!);
      outputLines.push(`${span.prefix}${span.key}=${formatted}`);
      updatedKeys.add(span.key);
      i = span.endLine;
      continue;
    }
    outputLines.push(lines[i]);
  }

  for (const { key, value } of updates) {
    if (!updatedKeys.has(key)) {
      outputLines.push(`${key}=${formatDotenvValue(value)}`);
    }
  }

  return `${outputLines.join(eol)}${eol}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function detectJsonIndent(content: string): string | number {
  const match = /\n([ \t]+)"/.exec(content);
  if (!match) return 2;
  const indent = match[1];
  if (indent.startsWith('\t')) return '\t';
  return Math.min(8, Math.max(1, indent.length));
}

function inspectJsonPath(
  root: Record<string, unknown>,
  segments: readonly string[],
): { exists: boolean; conflictError?: string } {
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!(seg in cursor)) {
      return { exists: false };
    }
    const next = cursor[seg];
    if (!isPlainObject(next)) {
      return {
        exists: false,
        conflictError: `Cannot traverse JSON path "${segments.join('.')}": "${segments.slice(0, i + 1).join('.')}" is not an object.`,
      };
    }
    cursor = next;
  }
  const leaf = segments[segments.length - 1];
  return { exists: Object.prototype.hasOwnProperty.call(cursor, leaf) };
}

export function applyJsonUpdates(
  existingContent: string,
  updates: ReadonlyArray<{ segments: readonly string[]; value: string }>,
): string {
  const trimmed = existingContent.trim();
  let root: unknown = {};
  if (trimmed.length > 0) {
    try {
      root = JSON.parse(trimmed);
    } catch {
      throw new Error('Target JSON file contains invalid JSON and cannot be updated safely.');
    }
  }
  if (!isPlainObject(root)) {
    throw new Error('Target JSON root must be an object.');
  }

  const indent = trimmed.length > 0 ? detectJsonIndent(existingContent) : 2;
  for (const { segments, value } of updates) {
    let cursor: Record<string, unknown> = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!Object.prototype.hasOwnProperty.call(cursor, seg)) {
        const child: Record<string, unknown> = {};
        cursor[seg] = child;
        cursor = child;
      } else {
        const existing = cursor[seg];
        if (!isPlainObject(existing)) {
          throw new Error(
            `Cannot set JSON path "${segments.join('.')}": "${segments.slice(0, i + 1).join('.')}" is not an object.`,
          );
        }
        cursor = existing;
      }
    }
    cursor[segments[segments.length - 1]] = value;
  }

  return `${JSON.stringify(root, null, indent)}\n`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Single-pass template substitution so user secret values containing `{{otherField}}`
 * or `$&` / `$$` replacement patterns are never interpreted or cross-substituted.
 */
export function applyTemplateSubstitution(
  template: string,
  fieldValues: Readonly<Record<string, string>>,
  fieldIds: readonly string[],
): string {
  const tokens = new Map<string, string>();
  const patterns: string[] = [];
  for (const id of fieldIds) {
    const token = `{{${id}}}`;
    tokens.set(token, fieldValues[id] ?? '');
    patterns.push(escapeRegExp(token));
  }
  if (patterns.length === 0) return template;
  const matcher = new RegExp(patterns.join('|'), 'g');
  return template.replace(matcher, (match) => tokens.get(match) ?? match);
}

export function applyRawContent(value: string, trailingNewline: boolean): string {
  if (!trailingNewline || value.length === 0 || value.endsWith('\n')) {
    return value;
  }
  return `${value}\n`;
}

export async function prepareWritePreview(
  input: SecureWriteToolInput,
  plan: ValidatedTargetPlan,
  resolvedPath: string,
  fileExists: boolean,
): Promise<PreparedWritePreview> {
  const existingContent = fileExists ? await readFile(resolvedPath, 'utf8') : '';

  if (input.mode === 'dotenv') {
    const existingKeys = new Set(scanDotenvEntries(existingContent).entries.map((e) => e.key));
    const previewEntries: PreviewEntry[] = input.fields.map((field) => {
      const key = plan.targets[field.id];
      return {
        fieldId: field.id,
        key,
        label: field.label,
        action: existingKeys.has(key) ? 'update' : 'add',
      };
    });
    return { previewEntries, templatePreview: null, willOverwrite: false };
  }

  if (input.mode === 'json') {
    const trimmed = existingContent.trim();
    let root: unknown = {};
    if (trimmed.length > 0) {
      try {
        root = JSON.parse(trimmed);
      } catch {
        throw new Error('Target JSON file contains invalid JSON and cannot be updated safely.');
      }
    }
    if (!isPlainObject(root)) {
      throw new Error('Target JSON root must be a JSON object.');
    }

    const previewEntries: PreviewEntry[] = [];
    for (const field of input.fields) {
      const segments = plan.jsonSegments[field.id];
      const check = inspectJsonPath(root, segments);
      if (check.conflictError) {
        throw new Error(check.conflictError);
      }
      previewEntries.push({
        fieldId: field.id,
        key: plan.targets[field.id],
        label: field.label,
        action: check.exists ? 'update' : 'add',
      });
    }
    return { previewEntries, templatePreview: null, willOverwrite: false };
  }

  if (input.mode === 'template') {
    if (fileExists && !input.overwrite) {
      throw new Error(
        'Target file already exists. Pass `overwrite: true` if you intentionally want to replace it with a template, or use `dotenv`/`json` mode to update keys in place.',
      );
    }
    const previewEntries: PreviewEntry[] = input.fields.map((field) => ({
      fieldId: field.id,
      key: plan.targets[field.id],
      label: field.label,
      action: 'replace',
    }));
    return {
      previewEntries,
      templatePreview: input.template ?? '',
      willOverwrite: fileExists,
    };
  }

  // raw mode
  if (fileExists && !input.overwrite) {
    throw new Error(
      'Target file already exists. Pass `overwrite: true` if you intentionally want to replace it in `raw` mode.',
    );
  }
  const field = input.fields[0];
  return {
    previewEntries: [
      {
        fieldId: field.id,
        key: plan.targets[field.id],
        label: field.label,
        action: fileExists ? 'replace' : 'write',
      },
    ],
    templatePreview: null,
    willOverwrite: fileExists,
  };
}

export function redactSecretValues(
  message: string,
  values: Readonly<Record<string, string>>,
): string {
  let sanitized = message;
  for (const val of Object.values(values)) {
    if (val && val.length >= 4 && sanitized.includes(val)) {
      sanitized = sanitized.split(val).join('[REDACTED]');
    }
  }
  return sanitized;
}

export async function writeFileAtomically(
  targetPath: string,
  content: string,
  options: {
    createDirectories: boolean;
    newFileMode: NewFileMode;
    signal?: AbortSignal;
  },
): Promise<{ createdFile: boolean }> {
  const dir = path.dirname(targetPath);
  if (options.createDirectories) {
    await mkdir(dir, { recursive: true });
  }

  let existingMode: number | null = null;
  let createdFile = true;
  try {
    const info = await stat(targetPath);
    if (info.isDirectory()) {
      throw new Error('Target path is a directory, not a file.');
    }
    existingMode = info.mode & 0o777;
    createdFile = false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }

  const desiredMode = existingMode ?? Number.parseInt(options.newFileMode, 8);
  const tmpName = `.${path.basename(targetPath)}.secure-write-${randomBytes(8).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let renamed = false;

  try {
    await writeFile(tmpPath, content, {
      encoding: 'utf8',
      mode: desiredMode,
      flag: 'wx',
      signal: options.signal,
    });
    await chmod(tmpPath, desiredMode);
    await rename(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await unlink(tmpPath).catch(() => {});
    }
  }

  return { createdFile };
}

export async function executeSecureWrite(
  input: SecureWriteToolInput,
  plan: ValidatedTargetPlan,
  resolvedPath: string,
  values: Readonly<Record<string, string>>,
  options: {
    newFileMode: NewFileMode;
    signal?: AbortSignal;
  },
): Promise<SecureWriteOutcome> {
  const createDirectories = input.createDirectories !== false;
  let existingContent = '';
  let fileExists = false;
  try {
    existingContent = await readFile(resolvedPath, {
      encoding: 'utf8',
      signal: options.signal,
    });
    fileExists = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }

  let nextContent: string;
  const targetsWritten: string[] = [];

  if (input.mode === 'dotenv') {
    const updates: Array<{ key: string; value: string }> = [];
    for (const field of input.fields) {
      const rawVal = values[field.id] ?? '';
      if (rawVal.length === 0 && field.required === false) {
        continue;
      }
      const key = plan.targets[field.id];
      updates.push({ key, value: rawVal });
      targetsWritten.push(key);
    }
    nextContent = applyDotenvUpdates(existingContent, updates);
  } else if (input.mode === 'json') {
    const updates: Array<{ segments: readonly string[]; value: string }> = [];
    for (const field of input.fields) {
      const rawVal = values[field.id] ?? '';
      if (rawVal.length === 0 && field.required === false) {
        continue;
      }
      updates.push({ segments: plan.jsonSegments[field.id], value: rawVal });
      targetsWritten.push(plan.targets[field.id]);
    }
    nextContent = applyJsonUpdates(existingContent, updates);
  } else if (input.mode === 'template') {
    if (fileExists && !input.overwrite) {
      throw new Error('Target file appeared before write and overwrite is false.');
    }
    const fieldIds = input.fields.map((f) => f.id);
    for (const field of input.fields) {
      targetsWritten.push(plan.targets[field.id]);
    }
    nextContent = applyTemplateSubstitution(input.template ?? '', values, fieldIds);
  } else {
    if (fileExists && !input.overwrite) {
      throw new Error('Target file appeared before write and overwrite is false.');
    }
    const field = input.fields[0];
    targetsWritten.push(plan.targets[field.id]);
    nextContent = applyRawContent(values[field.id] ?? '', input.trailingNewline !== false);
  }

  const { createdFile } = await writeFileAtomically(resolvedPath, nextContent, {
    createDirectories,
    newFileMode: options.newFileMode,
    signal: options.signal,
  });

  return {
    createdFile,
    fieldsWritten: targetsWritten.length,
    targetsWritten,
  };
}
