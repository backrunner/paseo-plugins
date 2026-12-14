/**
 * Minimal top-level TOML string reader for extracting `sqlite_home` from `~/.codex/config.toml`
 * without pulling in a third-party TOML runtime dependency.
 */
export function readTopLevelTomlString(tomlContent: string, targetKey: string): string | undefined {
  const lines = tomlContent.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = stripLeadingWhitespace(rawLine);
    if (!trimmed || trimmed.startsWith('#')) continue;
    // Stop scanning once any table `[section]` or `[[array]]` header begins.
    if (trimmed.startsWith('[')) break;

    const eqIndex = findTopLevelEquals(trimmed);
    if (eqIndex <= 0) continue;

    const keyPart = trimmed.slice(0, eqIndex).trim();
    const unquotedKey = unquoteTomlKey(keyPart);
    if (unquotedKey !== targetKey) continue;

    const valuePart = trimmed.slice(eqIndex + 1).trim();
    return parseTomlStringLiteral(valuePart);
  }
  return undefined;
}

function stripLeadingWhitespace(value: string): string {
  return value.replace(/^[\t ]+/, '');
}

function findTopLevelEquals(line: string): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '#' && quote === null) return -1;
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '=') return i;
  }
  return -1;
}

function unquoteTomlKey(key: string): string | undefined {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  return parseTomlStringLiteral(key);
}

function parseTomlStringLiteral(raw: string): string | undefined {
  if (raw.startsWith("'''") || raw.startsWith('"""')) {
    return undefined;
  }
  if (raw.startsWith("'")) {
    const closing = raw.indexOf("'", 1);
    if (closing === -1) return undefined;
    const trailing = raw.slice(closing + 1).trim();
    if (trailing && !trailing.startsWith('#')) return undefined;
    return raw.slice(1, closing);
  }
  if (raw.startsWith('"')) {
    let out = '';
    let i = 1;
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '"') {
        const trailing = raw.slice(i + 1).trim();
        if (trailing && !trailing.startsWith('#')) return undefined;
        return out;
      }
      if (ch === '\\') {
        i += 1;
        if (i >= raw.length) return undefined;
        const esc = raw[i];
        switch (esc) {
          case 'b':
            out += '\b';
            break;
          case 't':
            out += '\t';
            break;
          case 'n':
            out += '\n';
            break;
          case 'f':
            out += '\f';
            break;
          case 'r':
            out += '\r';
            break;
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case 'u': {
            const hex = raw.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            i += 4;
            break;
          }
          case 'U': {
            const hex = raw.slice(i + 1, i + 9);
            if (!/^[0-9a-fA-F]{8}$/.test(hex)) return undefined;
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            i += 8;
            break;
          }
          default:
            return undefined;
        }
      } else {
        out += ch;
      }
      i += 1;
    }
  }
  return undefined;
}
