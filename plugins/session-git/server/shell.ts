import { homedir } from 'node:os';
import { resolve } from 'node:path';

export interface ShellGitTarget {
  path: string;
  mutating: boolean;
  switchedBranch: string | null;
}

export interface ShellWorktreeAdd {
  path: string;
  branch: string | null;
}

export interface ShellBranchSwitch {
  cwd: string;
  branch: string;
}

export interface ShellAnalysis {
  cdTargets: string[];
  gitTargets: ShellGitTarget[];
  worktreeAdds: ShellWorktreeAdd[];
  localBranchSwitches: ShellBranchSwitch[];
  readOnly: boolean;
}

const READ_ONLY_COMMANDS = new Set([
  'pwd',
  'ls',
  'll',
  'la',
  'cat',
  'head',
  'tail',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'wc',
  'du',
  'df',
  'stat',
  'file',
  'which',
  'type',
  'echo',
  'printf',
  'ps',
  'sysctl',
  'uname',
  'whoami',
  'id',
  'printenv',
  'true',
  'false',
  'test',
  '[',
  'cd',
  'pushd',
  'popd',
  'set',
  'export',
  'unset',
  ':',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'for-each-ref',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'grep',
  'blame',
  'shortlog',
  'describe',
  'rev-list',
  'check-ignore',
  'cat-file',
  'name-rev',
  'merge-base',
  'diff-index',
  'diff-files',
  'diff-tree',
  'show-ref',
  'symbolic-ref',
  'verify-commit',
  'verify-tag',
  'count-objects',
  'help',
  'version',
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-c',
  '--git-dir',
  '--namespace',
  '--config-env',
  '--super-prefix',
]);

const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

function stripHeredocs(script: string): string {
  const lines = script.split(/\r?\n/);
  const kept: string[] = [];
  let pending: Array<{ delimiter: string; stripTabs: boolean }> = [];

  for (const line of lines) {
    if (pending.length > 0) {
      const current = pending[0];
      const candidate = current.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === current.delimiter) {
        pending.shift();
      }
      continue;
    }

    kept.push(line);
    pending = findHeredocDelimiters(line);
  }

  return kept.join('\n');
}

function findHeredocDelimiters(line: string): Array<{ delimiter: string; stripTabs: boolean }> {
  const delimiters: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      break;
    }
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (line[j] === '-') {
        stripTabs = true;
        j += 1;
      }
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
      let delim = '';
      if (line[j] === "'" || line[j] === '"') {
        const delimQuote = line[j];
        j += 1;
        while (j < line.length && line[j] !== delimQuote) {
          delim += line[j];
          j += 1;
        }
        j += 1;
      } else {
        while (j < line.length && /[A-Za-z0-9_.-]/.test(line[j])) {
          delim += line[j];
          j += 1;
        }
      }
      if (delim) {
        delimiters.push({ delimiter: delim, stripTabs });
      }
      i = j - 1;
    }
  }
  return delimiters;
}

interface ParsedToken {
  value: string;
  quoted: boolean;
  singleQuoted: boolean;
}

type StatementEvent =
  | { kind: 'push_subshell' }
  | { kind: 'pop_subshell' }
  | { kind: 'command'; tokens: ParsedToken[]; hasOutputRedirect: boolean };

function parseStatements(script: string): StatementEvent[] {
  const events: StatementEvent[] = [];
  let tokens: ParsedToken[] = [];
  let hasOutputRedirect = false;
  let current = '';
  let hasToken = false;
  let tokenQuoted = false;
  let tokenSingleQuoted = false;
  let quote: "'" | '"' | null = null;

  const flushToken = () => {
    if (hasToken) {
      tokens.push({
        value: current,
        quoted: tokenQuoted,
        singleQuoted: tokenSingleQuoted,
      });
      current = '';
      hasToken = false;
      tokenQuoted = false;
      tokenSingleQuoted = false;
    }
  };

  const flushCommand = () => {
    flushToken();
    if (tokens.length > 0) {
      events.push({ kind: 'command', tokens, hasOutputRedirect });
      tokens = [];
      hasOutputRedirect = false;
    }
  };

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < script.length) {
      const next = script[i + 1];
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '\r' && script[i + 2] === '\n') {
        i += 2;
        continue;
      }
      hasToken = true;
      current += next;
      i += 1;
      continue;
    }

    if (ch === "'") {
      quote = "'";
      hasToken = true;
      tokenQuoted = true;
      if (current === '') tokenSingleQuoted = true;
      continue;
    }

    if (ch === '"') {
      quote = '"';
      hasToken = true;
      tokenQuoted = true;
      tokenSingleQuoted = false;
      continue;
    }

    if (ch === '#' && !hasToken) {
      while (i < script.length && script[i] !== '\n') i += 1;
      flushCommand();
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ';') {
      flushCommand();
      continue;
    }

    if ((ch === '&' && script[i + 1] === '&') || (ch === '|' && script[i + 1] === '|')) {
      flushCommand();
      i += 1;
      continue;
    }

    if (ch === '|') {
      flushCommand();
      continue;
    }

    if (ch === '(') {
      if (hasToken && current.endsWith('$')) {
        // Command substitution $(...) — consume as part of token so it doesn't split.
        let depth = 1;
        current += ch;
        i += 1;
        while (i < script.length && depth > 0) {
          const c = script[i];
          if (c === '(') depth += 1;
          else if (c === ')') depth -= 1;
          current += c;
          i += 1;
        }
        i -= 1;
        continue;
      }
      flushCommand();
      events.push({ kind: 'push_subshell' });
      continue;
    }

    if (ch === ')') {
      flushCommand();
      events.push({ kind: 'pop_subshell' });
      continue;
    }

    if (ch === '>' && (!hasToken || /^\d+$/.test(current))) {
      const fd = hasToken ? current : '';
      if (hasToken) {
        current = '';
        hasToken = false;
        tokenQuoted = false;
        tokenSingleQuoted = false;
      }
      let op = '>';
      if (script[i + 1] === '>' || script[i + 1] === '&') {
        op += script[i + 1];
        i += 1;
      }
      // Consume redirection target word so it isn't mistaken for a command argument.
      while (i + 1 < script.length && (script[i + 1] === ' ' || script[i + 1] === '\t')) i += 1;
      let target = '';
      let targetQuote: "'" | '"' | null = null;
      while (i + 1 < script.length) {
        const next = script[i + 1];
        if (targetQuote) {
          i += 1;
          if (next === targetQuote) targetQuote = null;
          else target += next;
          continue;
        }
        if (next === "'" || next === '"') {
          i += 1;
          targetQuote = next;
          continue;
        }
        if (/[\s;|&()<>]/.test(next)) break;
        i += 1;
        target += next;
      }
      const isBenignDiscard =
        (op === '>&' && (target === '1' || target === '2')) ||
        ((op === '>' || op === '>>') && target === '/dev/null');
      if (!isBenignDiscard && !(fd === '2' && op === '>&' && target === '1')) {
        hasOutputRedirect = true;
      }
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }

    hasToken = true;
    current += ch;
  }

  flushCommand();
  return events;
}

function expandSimpleVars(token: ParsedToken, vars: ReadonlyMap<string, string>): string {
  if (token.singleQuoted) return token.value;
  return token.value.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (m, a, b) => {
      const key = (a ?? b) as string;
      const replacement = vars.get(key);
      return replacement !== undefined ? replacement : m;
    },
  );
}

function isStaticPathArg(value: string): boolean {
  if (!value || value === '-') return false;
  if (/[`$*?\r\n]/.test(value)) return false;
  return true;
}

function resolveShellPath(baseCwd: string, rawPath: string): string {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return resolve(homedir(), rawPath.slice(2));
  }
  return resolve(baseCwd, rawPath);
}

function isSimpleLiteralValue(value: string): boolean {
  return value.length > 0 && !/[$`*?()\r\n]/.test(value);
}

function isReadOnlyGitCommand(subcmd: string, args: string[]): boolean {
  if (READ_ONLY_GIT_SUBCOMMANDS.has(subcmd)) return true;
  if (subcmd === 'worktree') {
    return args[0] === 'list';
  }
  if (subcmd === 'branch') {
    const mutatingFlags = new Set([
      '-d',
      '-D',
      '--delete',
      '-m',
      '-M',
      '--move',
      '-c',
      '-C',
      '--copy',
      '-f',
      '--force',
      '--set-upstream-to',
      '-u',
      '--unset-upstream',
      '--edit-description',
    ]);
    let hasPositional = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (mutatingFlags.has(arg) || arg.startsWith('--set-upstream-to=')) return false;
      if (
        arg === '--contains' ||
        arg === '--no-contains' ||
        arg === '--merged' ||
        arg === '--no-merged' ||
        arg === '--points-at' ||
        arg === '--sort' ||
        arg === '--format' ||
        arg === '--color'
      ) {
        i += 1;
        continue;
      }
      if (!arg.startsWith('-')) hasPositional = true;
    }
    return !hasPositional;
  }
  if (subcmd === 'stash') {
    return args[0] === 'list' || args[0] === 'show';
  }
  if (subcmd === 'remote') {
    return (
      args.length === 0 ||
      args[0] === '-v' ||
      args[0] === '--verbose' ||
      args[0] === 'show' ||
      args[0] === 'get-url'
    );
  }
  if (subcmd === 'config') {
    return args.some(
      (a) =>
        a === '--get' || a === '--get-all' || a === '--list' || a === '-l' || a === '--get-regexp',
    );
  }
  if (subcmd === 'tag') {
    return args.length === 0 || args.includes('-l') || args.includes('--list');
  }
  return false;
}

function parseSwitchBranch(args: string[]): string | null {
  let createTarget: string | null = null;
  let positional: string | null = null;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (arg === '-d' || arg === '--detach' || arg === '--orphan') {
        return null;
      }
      if (arg === '-c' || arg === '-C' || arg === '--create' || arg === '--force-create') {
        createTarget = args[i + 1] ?? null;
        i += 1;
        continue;
      }
      if (arg.startsWith('--create=')) {
        createTarget = arg.slice('--create='.length) || null;
        continue;
      }
      if (arg.startsWith('--force-create=')) {
        createTarget = arg.slice('--force-create='.length) || null;
        continue;
      }
      if (arg === '--conflict' || arg === '--track') {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
    }
    if (!positional) positional = arg;
  }
  const branch = createTarget ?? positional;
  return branch && branch !== '-' && !branch.startsWith('-') && isStaticPathArg(branch)
    ? branch
    : null;
}

function parseCheckoutBranch(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') return null;
    if (arg === '-b' || arg === '-B') {
      const target = args[i + 1];
      return target && !target.startsWith('-') && isStaticPathArg(target) ? target : null;
    }
  }
  return null;
}

function parseWorktreeAdd(args: string[], gitCwd: string): ShellWorktreeAdd | null {
  let branch: string | null = null;
  let pathArg: string | null = null;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (arg === '-b' || arg === '-B') {
        branch = args[i + 1] ?? null;
        i += 1;
        continue;
      }
      if (arg === '--reason') {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
    }
    if (!pathArg) {
      pathArg = arg;
      break;
    }
  }
  if (!pathArg || !isStaticPathArg(pathArg)) return null;
  return {
    path: resolveShellPath(gitCwd, pathArg),
    branch: branch && isStaticPathArg(branch) ? branch : null,
  };
}

export function analyzeShellCommand(command: string, baseCwd: string): ShellAnalysis {
  const cleaned = stripHeredocs(command);
  const events = parseStatements(cleaned);
  const vars = new Map<string, string>();
  const cwdStack: string[] = [baseCwd];

  const cdTargets: string[] = [];
  const gitTargets: ShellGitTarget[] = [];
  const worktreeAdds: ShellWorktreeAdd[] = [];
  const localBranchSwitches: ShellBranchSwitch[] = [];
  let readOnly = true;

  for (const event of events) {
    if (event.kind === 'push_subshell') {
      cwdStack.push(cwdStack[cwdStack.length - 1]);
      continue;
    }
    if (event.kind === 'pop_subshell') {
      if (cwdStack.length > 1) cwdStack.pop();
      continue;
    }

    if (event.hasOutputRedirect) {
      readOnly = false;
    }

    const currentCwd = cwdStack[cwdStack.length - 1];
    const rawTokens = event.tokens;
    let idx = 0;

    // Leading inline env assignments or pure assignment statements.
    const assignments: Array<[string, string]> = [];
    while (idx < rawTokens.length) {
      const t = rawTokens[idx];
      if (t.quoted) break;
      const match = t.value.match(ENV_ASSIGNMENT_RE);
      if (!match) break;
      assignments.push([
        match[1],
        expandSimpleVars({ value: match[2], quoted: false, singleQuoted: false }, vars),
      ]);
      idx += 1;
    }

    if (idx >= rawTokens.length) {
      for (const [k, v] of assignments) {
        if (isSimpleLiteralValue(v)) vars.set(k, v);
      }
      continue;
    }

    // Unwrap common command wrappers (rtk, rtk proxy, env, command, builtin, time, nohup, nice, timeout).
    while (idx < rawTokens.length) {
      const word = expandSimpleVars(rawTokens[idx], vars);
      if (word === 'rtk') {
        idx += 1;
        if (idx < rawTokens.length && expandSimpleVars(rawTokens[idx], vars) === 'proxy') {
          idx += 1;
        }
        continue;
      }
      if (word === 'env') {
        idx += 1;
        while (idx < rawTokens.length) {
          const next = expandSimpleVars(rawTokens[idx], vars);
          if (next === '--') {
            idx += 1;
            break;
          }
          if (next === '-u' || next === '-C' || next === '-S') {
            idx += 2;
            continue;
          }
          if (next.startsWith('-') || ENV_ASSIGNMENT_RE.test(next)) {
            idx += 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (word === 'command' || word === 'builtin' || word === 'time' || word === 'nohup') {
        idx += 1;
        while (idx < rawTokens.length && expandSimpleVars(rawTokens[idx], vars).startsWith('-')) {
          idx += 1;
        }
        continue;
      }
      if (word === 'nice') {
        idx += 1;
        if (idx < rawTokens.length && expandSimpleVars(rawTokens[idx], vars) === '-n') {
          idx += 2;
        }
        continue;
      }
      if (word === 'timeout') {
        idx += 1;
        while (idx < rawTokens.length && expandSimpleVars(rawTokens[idx], vars).startsWith('-')) {
          const flag = expandSimpleVars(rawTokens[idx], vars);
          idx += flag === '-k' || flag === '-s' ? 2 : 1;
        }
        idx += 1; // duration argument
        continue;
      }
      break;
    }

    if (idx >= rawTokens.length) continue;

    const words = rawTokens.slice(idx).map((t) => expandSimpleVars(t, vars));
    const cmd = words[0];
    const args = words.slice(1);

    if (cmd === 'export') {
      for (const arg of args) {
        const match = arg.match(ENV_ASSIGNMENT_RE);
        if (match && isSimpleLiteralValue(match[2])) {
          vars.set(match[1], match[2]);
        }
      }
      continue;
    }

    if (cmd === 'cd' || cmd === 'pushd') {
      let target: string | null = null;
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--') {
          target = args[i + 1] ?? null;
          break;
        }
        if (
          arg === '/d' ||
          arg === '/D' ||
          arg === '-L' ||
          arg === '-P' ||
          arg === '-e' ||
          arg === '-@'
        ) {
          continue;
        }
        target = arg;
        break;
      }
      if (target && isStaticPathArg(target)) {
        const nextCwd = resolveShellPath(currentCwd, target);
        cwdStack[cwdStack.length - 1] = nextCwd;
        cdTargets.push(nextCwd);
      }
      continue;
    }

    if (cmd === 'git') {
      let gitCwd = currentCwd;
      let usedGitPath = false;
      let argIndex = 0;
      while (argIndex < args.length) {
        const arg = args[argIndex];
        if (arg === '-C') {
          const dir = args[argIndex + 1];
          if (dir && isStaticPathArg(dir)) {
            gitCwd = resolveShellPath(gitCwd, dir);
            usedGitPath = true;
          }
          argIndex += 2;
          continue;
        }
        if (arg.startsWith('-C') && arg.length > 2) {
          const dir = arg.slice(2);
          if (isStaticPathArg(dir)) {
            gitCwd = resolveShellPath(gitCwd, dir);
            usedGitPath = true;
          }
          argIndex += 1;
          continue;
        }
        if (arg === '--work-tree') {
          const dir = args[argIndex + 1];
          if (dir && isStaticPathArg(dir)) {
            gitCwd = resolveShellPath(currentCwd, dir);
            usedGitPath = true;
          }
          argIndex += 2;
          continue;
        }
        if (arg.startsWith('--work-tree=')) {
          const dir = arg.slice('--work-tree='.length);
          if (isStaticPathArg(dir)) {
            gitCwd = resolveShellPath(currentCwd, dir);
            usedGitPath = true;
          }
          argIndex += 1;
          continue;
        }
        if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
          argIndex += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          argIndex += 1;
          continue;
        }
        break;
      }

      const subcmd = args[argIndex];
      const subArgs = args.slice(argIndex + 1);
      if (!subcmd) continue;

      const isReadOnly = isReadOnlyGitCommand(subcmd, subArgs);
      if (!isReadOnly) readOnly = false;

      if (subcmd === 'worktree' && subArgs[0] === 'add') {
        const added = parseWorktreeAdd(subArgs.slice(1), gitCwd);
        if (added) worktreeAdds.push(added);
      }

      let switchedBranch: string | null = null;
      if (subcmd === 'switch') {
        switchedBranch = parseSwitchBranch(subArgs);
      } else if (subcmd === 'checkout') {
        switchedBranch = parseCheckoutBranch(subArgs);
      }

      if (usedGitPath) {
        gitTargets.push({
          path: gitCwd,
          mutating: !isReadOnly,
          switchedBranch,
        });
      } else if (switchedBranch) {
        localBranchSwitches.push({ cwd: currentCwd, branch: switchedBranch });
      }
      continue;
    }

    if (cmd === 'sed') {
      if (args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place')) {
        readOnly = false;
      }
      continue;
    }

    if (cmd === 'find') {
      if (args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok')) {
        readOnly = false;
      }
      continue;
    }

    if (!READ_ONLY_COMMANDS.has(cmd)) {
      readOnly = false;
    }
  }

  return {
    cdTargets,
    gitTargets,
    worktreeAdds,
    localBranchSwitches,
    readOnly,
  };
}
