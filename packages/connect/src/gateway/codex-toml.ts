import { parse as parseToml } from 'smol-toml';

export function readConfig(text: string): Record<string, unknown> {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    // Parser diagnostics may include the credential-bearing line.
    throw new Error('Invalid Codex configuration TOML.');
  }
}

interface KeyValueEntry {
  readonly kind: 'kv';
  readonly keyParts: string[];
  readonly range: [number, number];
  readonly valueRange: [number, number];
  readonly inlineValue?: InlineTableEntry;
}

interface InlineTableEntry {
  readonly kind: 'inline_table';
  readonly range: [number, number];
  readonly body: KeyValueEntry[];
}

interface TableSection {
  readonly kind: 'table' | 'array_table';
  readonly keyParts: string[];
  readonly headerKeyEnd: number;
  readonly range: [number, number];
  readonly body: KeyValueEntry[];
}

function unescapeBasicString(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/"/g, '\\"')}"`);
  } catch {
    return raw;
  }
}

class TomlSpanScanner {
  readonly text: string;
  pos = 0;

  constructor(text: string) {
    this.text = text;
  }

  eof(): boolean {
    return this.pos >= this.text.length;
  }

  skipInlineWs(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === ' ' || ch === '\t') this.pos += 1;
      else break;
    }
  }

  skipWsAndComments(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.pos += 1;
      } else if (ch === '#') {
        while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos += 1;
      } else {
        break;
      }
    }
  }

  skipLineTail(): void {
    this.skipInlineWs();
    if (this.text[this.pos] === '#') {
      while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos += 1;
    }
  }

  readQuotedString(): string {
    if (this.text.startsWith('"""', this.pos)) {
      const start = this.pos + 3;
      this.pos += 3;
      while (this.pos < this.text.length) {
        if (this.text[this.pos] === '\\') {
          this.pos += 2;
          continue;
        }
        if (this.text.startsWith('"""', this.pos)) {
          let endQuote = this.pos;
          this.pos += 3;
          while (this.text[this.pos] === '"' && this.pos - endQuote < 5) {
            this.pos += 1;
          }
          return this.text.slice(start, endQuote);
        }
        this.pos += 1;
      }
      return this.text.slice(start);
    }
    if (this.text.startsWith("'''", this.pos)) {
      const start = this.pos + 3;
      this.pos += 3;
      const closeIdx = this.text.indexOf("'''", this.pos);
      if (closeIdx === -1) {
        this.pos = this.text.length;
        return this.text.slice(start);
      }
      this.pos = closeIdx + 3;
      while (this.text[this.pos] === "'" && this.pos - closeIdx < 5) this.pos += 1;
      return this.text.slice(start, closeIdx);
    }
    const quote = this.text[this.pos]!;
    this.pos += 1;
    const start = this.pos;
    if (quote === "'") {
      const end = this.text.indexOf("'", this.pos);
      this.pos = end === -1 ? this.text.length : end + 1;
      return this.text.slice(start, end === -1 ? this.text.length : end);
    }
    let raw = '';
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      if (ch === '\\') {
        raw += this.text.slice(this.pos, this.pos + 2);
        this.pos += 2;
        continue;
      }
      if (ch === '"') {
        this.pos += 1;
        break;
      }
      raw += ch;
      this.pos += 1;
    }
    return unescapeBasicString(raw);
  }

  readDottedKey(): string[] {
    const parts: string[] = [];
    while (this.pos < this.text.length) {
      this.skipInlineWs();
      const ch = this.text[this.pos];
      if (ch === '"' || ch === "'") {
        parts.push(this.readQuotedString());
      } else {
        const start = this.pos;
        while (this.pos < this.text.length && /[A-Za-z0-9_-]/.test(this.text[this.pos]!)) {
          this.pos += 1;
        }
        parts.push(this.text.slice(start, this.pos));
      }
      this.skipInlineWs();
      if (this.text[this.pos] === '.') {
        this.pos += 1;
        continue;
      }
      break;
    }
    return parts;
  }

  readValue(): { valueRange: [number, number]; inlineTable?: InlineTableEntry } {
    this.skipInlineWs();
    const start = this.pos;
    const ch = this.text[this.pos];
    if (ch === '"' || ch === "'") {
      this.readQuotedString();
      return { valueRange: [start, this.pos] };
    }
    if (ch === '{') {
      const inlineTable = this.readInlineTable();
      return { valueRange: inlineTable.range, inlineTable };
    }
    if (ch === '[') {
      this.pos += 1;
      let depth = 1;
      while (this.pos < this.text.length && depth > 0) {
        this.skipWsAndComments();
        const cur = this.text[this.pos];
        if (!cur) break;
        if (cur === '"' || cur === "'") {
          this.readQuotedString();
        } else if (cur === '[') {
          depth += 1;
          this.pos += 1;
        } else if (cur === ']') {
          depth -= 1;
          this.pos += 1;
        } else if (cur === '{') {
          this.readInlineTable();
        } else {
          this.pos += 1;
        }
      }
      return { valueRange: [start, this.pos] };
    }
    while (this.pos < this.text.length) {
      const cur = this.text[this.pos]!;
      if (cur === '\r' || cur === '\n' || cur === '#' || cur === ',' || cur === '}') break;
      this.pos += 1;
    }
    let end = this.pos;
    while (end > start && (this.text[end - 1] === ' ' || this.text[end - 1] === '\t')) end -= 1;
    return { valueRange: [start, end] };
  }

  readInlineTable(): InlineTableEntry {
    const start = this.pos;
    this.pos += 1; // '{'
    const body: KeyValueEntry[] = [];
    while (this.pos < this.text.length) {
      this.skipWsAndComments();
      if (this.text[this.pos] === '}') {
        this.pos += 1;
        break;
      }
      const kvStart = this.pos;
      const keyParts = this.readDottedKey();
      this.skipInlineWs();
      if (this.text[this.pos] === '=') this.pos += 1;
      const { valueRange, inlineTable } = this.readValue();
      const kvEnd = valueRange[1];
      body.push({
        kind: 'kv',
        keyParts,
        range: [kvStart, kvEnd],
        valueRange,
        ...(inlineTable ? { inlineValue: inlineTable } : {}),
      });
      this.skipWsAndComments();
      if (this.text[this.pos] === ',') {
        this.pos += 1;
      }
    }
    return { kind: 'inline_table', range: [start, this.pos], body };
  }

  scanDocument(): { rootEntries: KeyValueEntry[]; sections: TableSection[] } {
    const rootEntries: KeyValueEntry[] = [];
    const sections: TableSection[] = [];
    let currentSection: {
      kind: 'table' | 'array_table';
      keyParts: string[];
      headerKeyEnd: number;
      start: number;
      body: KeyValueEntry[];
    } | null = null;

    const finalizeSection = (endPos: number) => {
      if (!currentSection) return;
      let trimmedEnd = endPos;
      while (trimmedEnd > currentSection.start && (this.text[trimmedEnd - 1] === '\n' || this.text[trimmedEnd - 1] === '\r')) {
        trimmedEnd -= 1;
      }
      sections.push({
        kind: currentSection.kind,
        keyParts: currentSection.keyParts,
        headerKeyEnd: currentSection.headerKeyEnd,
        range: [currentSection.start, trimmedEnd],
        body: currentSection.body,
      });
      currentSection = null;
    };

    while (!this.eof()) {
      this.skipWsAndComments();
      if (this.eof()) break;
      if (this.text[this.pos] === '[') {
        finalizeSection(this.pos);
        const start = this.pos;
        const isArray = this.text.startsWith('[[', this.pos);
        this.pos += isArray ? 2 : 1;
        const keyParts = this.readDottedKey();
        this.skipInlineWs();
        this.pos += isArray ? 2 : 1;
        const headerKeyEnd = this.pos;
        this.skipLineTail();
        if (this.text[this.pos] === '\r') this.pos += 1;
        if (this.text[this.pos] === '\n') this.pos += 1;
        currentSection = {
          kind: isArray ? 'array_table' : 'table',
          keyParts,
          headerKeyEnd,
          start,
          body: [],
        };
        continue;
      }
      const kvStart = this.pos;
      const keyParts = this.readDottedKey();
      this.skipInlineWs();
      if (this.text[this.pos] === '=') this.pos += 1;
      const { valueRange, inlineTable } = this.readValue();
      const entry: KeyValueEntry = {
        kind: 'kv',
        keyParts,
        range: [kvStart, valueRange[1]],
        valueRange,
        ...(inlineTable ? { inlineValue: inlineTable } : {}),
      };
      if (currentSection) currentSection.body.push(entry);
      else rootEntries.push(entry);
      this.skipLineTail();
      if (this.text[this.pos] === '\r') this.pos += 1;
      if (this.text[this.pos] === '\n') this.pos += 1;
    }
    finalizeSection(this.text.length);
    return { rootEntries, sections };
  }
}

export function parseConfig(text: string) {
  readConfig(text);
  return new TomlSpanScanner(text).scanDocument();
}

function quote(value: string) {
  return JSON.stringify(value).replace(/\u007f/g, '\\u007f');
}

function renderKey(key: string) {
  return /^[a-zA-Z0-9_-]+$/.test(key) ? key : quote(key);
}

function change(text: string, start: number, end: number, replacement: string) {
  return text.slice(0, start) + replacement + text.slice(end);
}

function removeAssignment(
  text: string,
  entry: KeyValueEntry,
  inlineParent?: InlineTableEntry,
) {
  const [start, end] = entry.range;
  if (inlineParent) {
    const idx = inlineParent.body.indexOf(entry);
    const next = inlineParent.body[idx + 1];
    const previous = inlineParent.body[idx - 1];
    if (next) {
      return change(text, start, next.range[0], '');
    }
    if (previous) {
      return change(text, previous.range[1], end, '');
    }
    return change(text, start, end, '');
  }
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', end);
  const endOfContent = lineEnd === -1 ? text.length : lineEnd;
  if (!text.slice(lineStart, start).trim() && !text.slice(end, endOfContent).trim()) {
    return change(text, lineStart, lineEnd === -1 ? endOfContent : lineEnd + 1, '');
  }
  return change(text, start, end, '');
}

// Use TOML token ranges validated by `smol-toml` so comments, dotted keys, arrays
// and multiline values outside managed provider fields survive activation & rollback.
export function setConfigValue(text: string, path: string[], value?: string): string {
  const doc = parseConfig(text);
  const targetJson = JSON.stringify(path);

  let matchedEntry: KeyValueEntry | undefined;
  let matchedInlineParent: InlineTableEntry | undefined;
  let bestInlineScope: InlineTableEntry | undefined;
  let bestTableScope: TableSection | undefined;
  let bestScopeDepth = 0;

  const isPrefix = (prefix: string[]) => prefix.every((part, idx) => path[idx] === part);

  const visitKvList = (
    entries: readonly KeyValueEntry[],
    prefix: string[],
    inlineParent?: InlineTableEntry,
  ) => {
    for (const entry of entries) {
      const fullKey = [...prefix, ...entry.keyParts];
      if (!isPrefix(fullKey)) continue;
      if (JSON.stringify(fullKey) === targetJson) {
        matchedEntry = entry;
        matchedInlineParent = inlineParent;
        return;
      }
      if (entry.inlineValue) {
        if (fullKey.length >= bestScopeDepth) {
          bestInlineScope = entry.inlineValue;
          bestTableScope = undefined;
          bestScopeDepth = fullKey.length;
        }
        visitKvList(entry.inlineValue.body, fullKey, entry.inlineValue);
        if (matchedEntry) return;
      }
    }
  };

  visitKvList(doc.rootEntries, []);
  if (!matchedEntry) {
    for (const section of doc.sections) {
      if (section.kind !== 'table' || !isPrefix(section.keyParts)) continue;
      if (section.keyParts.length >= bestScopeDepth) {
        bestTableScope = section;
        bestInlineScope = undefined;
        bestScopeDepth = section.keyParts.length;
      }
      visitKvList(section.body, section.keyParts);
      if (matchedEntry) break;
    }
  }

  if (matchedEntry) {
    const next = value === undefined
      ? removeAssignment(text, matchedEntry, matchedInlineParent)
      : change(text, matchedEntry.valueRange[0], matchedEntry.valueRange[1], quote(value));
    readConfig(next);
    return next;
  }
  if (value === undefined) return text;

  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const assignment = path.slice(bestScopeDepth).map(renderKey).join('.') + ' = ' + quote(value);
  let next: string;
  if (bestInlineScope) {
    next = change(
      text,
      bestInlineScope.range[1] - 1,
      bestInlineScope.range[1] - 1,
      (bestInlineScope.body.length ? ', ' : '') + assignment,
    );
  } else if (bestTableScope) {
    const headerEnd = text.indexOf('\n', bestTableScope.headerKeyEnd);
    next = headerEnd === -1
      ? text + newline + assignment + newline
      : change(text, headerEnd + 1, headerEnd + 1, assignment + newline);
  } else if (path.length === 1) {
    next = assignment + newline + text;
  } else {
    const tablePath = path.slice(0, -1);
    const dotted = doc.rootEntries.some((entry) =>
      tablePath.every((part, idx) => part === entry.keyParts[idx]),
    );
    if (dotted) {
      next = assignment + newline + text;
    } else {
      const header = '[' + tablePath.map(renderKey).join('.') + ']';
      const join = text && !text.endsWith('\n') ? newline + newline : '';
      next = text + join + header + newline + renderKey(path.at(-1)!) + ' = ' + quote(value) + newline;
    }
  }
  readConfig(next);
  return next;
}

export function removeEmptyProviderTable(text: string, id: string): string {
  const doc = parseConfig(text);
  const target = JSON.stringify(['model_providers', id]);
  const section = doc.sections.find(
    (s) => s.kind === 'table' && JSON.stringify(s.keyParts) === target,
  );
  if (section && section.body.length === 0) {
    const end = section.range[1];
    const trailing = text.slice(end).match(/^(?:\r?\n)+/)?.[0].length ?? 0;
    const next = change(text, section.range[0], end + trailing, '');
    readConfig(next);
    return next;
  }
  return text;
}
