import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileVersion, inspectFile } from './paths';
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
  suffix: string;
  startLine: number;
  endLine: number;
}

function closingQuoteIndex(segment: string, quote: string): number {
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
      return i;
    }
  }
  return -1;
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

    let tail = rest;
    const quote = rest[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      let segment = rest.slice(1);
      let end = closingQuoteIndex(segment, quote);
      while (end < 0 && endLine + 1 < rawLines.length) {
        segment = rawLines[++endLine];
        end = closingQuoteIndex(segment, quote);
      }
      if (end < 0) throw new Error('Unterminated quoted value in target .env file.');
      tail = segment.slice(end + 1);
      if (tail.trim() && !tail.trimStart().startsWith('#')) {
        throw new Error('Unexpected content after a quoted .env value.');
      }
    }
    const comment = tail.indexOf('#');
    const suffix = comment < 0 ? '' : ' ' + tail.slice(comment);
    entries.push({ key, prefix, suffix, startLine: i, endLine });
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
      outputLines.push(`${span.prefix}${span.key}=${formatted}${span.suffix}`);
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
    if (!Object.hasOwn(cursor, seg)) {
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
  if (Object.hasOwn(cursor, leaf) && cursor[leaf] !== null && typeof cursor[leaf] === 'object') {
    return { exists: true, conflictError: 'Cannot replace a JSON object or array with a secret.' };
  }
  return { exists: Object.hasOwn(cursor, leaf) };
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
    const { conflictError } = inspectJsonPath(root, segments);
    if (conflictError) throw new Error(conflictError);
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

export class TargetChangedError extends Error {
  constructor() {
    super('Target changed since preview. Request a new preview before writing.');
  }
}

async function readForMerge(
  targetPath: string,
  expectedVersion?: string | null,
  signal?: AbortSignal,
): Promise<string> {
  const file = await open(
    targetPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat({ bigint: true });
    if (
      !info.isFile() ||
      (expectedVersion !== undefined && fileVersion(info) !== expectedVersion)
    ) {
      throw new TargetChangedError();
    }
    const bytes = await file.readFile({ signal });
    if (bytes.includes(0)) throw new Error('Cannot merge a binary file.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    await file.close();
  }
}

export async function prepareWritePreview(
  input: SecureWriteToolInput,
  plan: ValidatedTargetPlan,
  resolvedPath: string,
  fileExists: boolean,
  expectedVersion?: string | null,
): Promise<PreparedWritePreview> {
  const existingContent =
    fileExists && (input.mode === 'dotenv' || input.mode === 'json')
      ? await readForMerge(resolvedPath, expectedVersion)
      : '';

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

interface WriteOptions {
  newFileMode: NewFileMode;
  signal?: AbortSignal;
  expectedVersion?: string | null;
  beforeCommit?: () => void;
}

async function writeFileAtomically(
  targetPath: string,
  content: string,
  options: WriteOptions & { createDirectories: boolean; version: string | null; mode: number },
): Promise<void> {
  const dir = path.dirname(targetPath);
  if (options.signal?.aborted) throw new Error('Write aborted.');
  if (options.createDirectories) await mkdir(dir, { recursive: true });
  if (options.expectedVersion !== undefined && (await realpath(dir)) !== dir) {
    throw new TargetChangedError();
  }

  const tmpPath = path.join(dir, `.secure-write-${randomBytes(16).toString('hex')}.tmp`);
  const tmp = await open(tmpPath, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      await tmp.writeFile(content, { encoding: 'utf8', signal: options.signal });
      await tmp.chmod(options.mode);
    } finally {
      await tmp.close();
    }
    if (options.expectedVersion !== undefined && (await realpath(dir)) !== dir) {
      throw new TargetChangedError();
    }
    const current = await inspectFile(targetPath);
    if ((current ? fileVersion(current) : null) !== options.version) throw new TargetChangedError();
    if (options.signal?.aborted) throw new Error('Write aborted.');
    options.beforeCommit?.();
    if (options.version === null) {
      // Publish a complete new file without replacing a file created after the check.
      try {
        await link(tmpPath, targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new TargetChangedError();
        throw error;
      }
    } else {
      await rename(tmpPath, targetPath);
      renamed = true;
    }
  } finally {
    if (!renamed) await unlink(tmpPath).catch(() => {});
  }
}

export async function executeSecureWrite(
  input: SecureWriteToolInput,
  plan: ValidatedTargetPlan,
  resolvedPath: string,
  values: Readonly<Record<string, string>>,
  options: WriteOptions,
): Promise<SecureWriteOutcome> {
  const createDirectories = input.createDirectories !== false;
  const info = await inspectFile(resolvedPath);
  const fileExists = info !== null;
  const version = info ? fileVersion(info) : null;
  if (
    info?.isDirectory() ||
    (options.expectedVersion !== undefined && options.expectedVersion !== version)
  ) {
    throw new TargetChangedError();
  }
  const existingContent =
    fileExists && (input.mode === 'dotenv' || input.mode === 'json')
      ? await readForMerge(resolvedPath, version, options.signal)
      : '';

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

  await writeFileAtomically(resolvedPath, nextContent, {
    ...options,
    createDirectories,
    version,
    mode: info ? Number(info.mode & 0o777n) : Number.parseInt(options.newFileMode, 8),
  });

  return {
    createdFile: !fileExists,
    fieldsWritten: targetsWritten.length,
    targetsWritten,
  };
}
