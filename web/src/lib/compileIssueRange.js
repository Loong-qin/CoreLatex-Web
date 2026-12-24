// The log names a value, often without quoting the command that used it.
// Keep these roles separate: \label{x}, \ref{x} and \cite{x} are distinct.
function targetFor(issue) {
  const message = issue.message || '';
  const key = message.match(/\b(Reference|Citation|Label)\s+[\x60'"‘“]([^\x60'"’”]+)['"’”]/i);
  if (key) return [key[1].toLowerCase(), key[2]];

  const file = message.match(/\bFile\s+[\x60'"‘“]([^\x60'"’”]+)['"’”]/i)?.[1];
  if (file) {
    if (file.endsWith('.sty')) return ['package', file.slice(0, -4)];
    if (file.endsWith('.cls')) return ['class', file.slice(0, -4)];
    return ['file', file.replace(/^\.\//, '')];
  }
  const end = message.match(/ended by \\end\{([^{}]+)\}/);
  if (end) return ['end', end[1]];
  const env = message.match(/\bEnvironment\s+(\S+) undefined/i);
  if (env) return ['begin', env[1]];
  const clash = message.match(/Option clash for (package|class) ([\w.@+-]+)/i);
  if (clash) return [clash[1].toLowerCase(), clash[2].replace(/\.$/, '')];
  if (/Missing \$ inserted/.test(message)) return ['symbol', '_^'];
  if (/Double subscript/.test(message)) return ['symbol', '_'];
  if (/Double superscript/.test(message)) return ['symbol', '^'];
  if (/alignment tab character &/.test(message)) return ['symbol', '&'];
  if (/macro parameter character #/.test(message)) return ['symbol', '#'];
  if (/Extra \}|Too many \}/.test(message)) return ['symbol', '}'];
  const unicode = message.match(/Unicode character\s+(\S)\s+\(U\+/u);
  if (unicode) return ['unicode', unicode[1]];

  const command = issue.token || message.match(/(?:Command|Undefined control sequence)[:.]?\s*[\x60'"]?(\\[\p{L}@]+)/iu)?.[1];
  if (command) return ['command', command];
  if (/Undefined control sequence/i.test(message)) return ['command'];
  if (issue.packageName) return ['package', issue.packageName];
  if (issue.className) return ['class', issue.className];
  return [];
}

function argumentType(name) {
  if (/^(?:ref|eqref|pageref|autoref|nameref|cref|cpageref|vref|hyperref)$/i.test(name)) return 'reference';
  if (/^(?:cite[a-z]*|(?:no|auto|paren|text|foot|super|full|smart)cite)$/i.test(name)) return 'citation';
  if (/^(?:input|include|includegraphics|subfile|bibliography|addbibresource)$/.test(name)) return 'file';
  if (name === 'usepackage' || name === 'RequirePackage') return 'package';
  if (name === 'documentclass' || name === 'LoadClass') return 'class';
  if (name === 'begin' || name === 'end' || name === 'label') return name;
}

function sourceText(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++; // \% is literal, \\% starts a comment.
    else if (text[i] === '%') return text.slice(0, i);
  }
  return text;
}

function* tokens(text) {
  for (const match of text.matchAll(/\\(?:[\p{L}@]+|.)|[_^&#}]/gu)) {
    const [value] = match;
    const from = match.index, to = from + value.length;
    if (!value.startsWith('\\')) {
      yield { type: 'symbol', value, from, to };
      continue;
    }
    yield { type: 'command', value, from, to };
    const name = value.slice(1), type = argumentType(name);
    if (!type) continue;
    const tail = text.slice(to);
    let arg = name === 'hyperref'
      ? tail.match(/^\s*\[([^\]]+)\]/)
      : tail.match(/^\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}]+)\}/);
    if (!arg && name === 'input') arg = tail.match(/^\s+([^\s{}\\]+)/);
    if (!arg) continue;
    let offset = to + arg[0].lastIndexOf(arg[1]);
    const list = type === 'citation' || type === 'package' || type === 'reference' || name === 'bibliography';
    for (const part of list ? arg[1].split(',') : [arg[1]]) {
      const item = part.trim(), start = offset + part.indexOf(item);
      offset += part.length + 1;
      if (!item) continue;
      const path = type === 'file' ? item.replace(/^\.\//, '') : item;
      const span = { type, value: path, from: start, to: start + item.length };
      yield span;
      // TeX can append an extension. A chapter and a graphic can share a stem.
      if (type === 'file' && !/\.[^/]+$/.test(path)) {
        const suffixes = name === 'includegraphics' ? ['pdf', 'png', 'jpg', 'jpeg', 'eps']
          : name === 'bibliography' || name === 'addbibresource' ? ['bib'] : ['tex'];
        for (const ext of suffixes) yield { ...span, value: path + '.' + ext };
      }
    }
  }
}

// CodeMirror Text is immutable. Index it lazily, only for named diagnostics
// without a line. A duplicate is ambiguous, even if both uses are on one line.
const indexes = new WeakMap();

function uniqueInDocument(doc, type, value) {
  if (!value || type === 'symbol' || type === 'unicode') return null;
  let index = indexes.get(doc);
  if (!index) {
    index = new Map();
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n);
      if (!line.text.includes('\\')) continue;
      for (const token of tokens(sourceText(line.text))) {
        if (token.type === 'symbol') continue;
        const key = token.type + ':' + token.value;
        index.set(key, index.has(key) ? null : { from: line.from + token.from, to: line.from + token.to });
      }
    }
    indexes.set(doc, index);
  }
  return index.get(type + ':' + value) ?? null;
}

// TeX's l.N context ends at the offending token. Long prefixes can be elided.
function contextEnd(text, context) {
  const prefix = context?.trim();
  if (!prefix) return -1;
  const fragment = prefix.replace(/^\.\.\./, '');
  const start = text.indexOf(fragment);
  if (!fragment || start < 0) return -1;
  if (fragment === prefix && !text.slice(0, start).trim()) return start + fragment.length;
  return start === text.lastIndexOf(fragment) ? start + fragment.length : -1;
}

/** Both line and column are one-based. endColumn and the returned to are exclusive. */
export function locateCompileIssue(doc, issue) {
  const number = Number(issue.line ?? 0);
  if (!Number.isInteger(number) || number < 0 || number > doc.lines) return null;
  const [type, value] = targetFor(issue);
  if (!number) return uniqueInDocument(doc, type, value);

  const line = doc.line(number), text = sourceText(line.text).trimEnd();
  // TeX often reports a missing package at the next command it tried to
  // read. Only an explicit file name can override its input line this way.
  const namedFile = ['package', 'class', 'file'].includes(type)
    && /\bFile\s+.+not found/i.test(issue.message);
  if (!text) return namedFile ? uniqueInDocument(doc, type, value) : null;
  const range = (from, to) => ({ from: line.from + from, to: line.from + to });
  let col = issue.column - 1, end = issue.endColumn - 1;
  if (Number.isInteger(col) && col >= 0 && col < text.length && !/\s/.test(text[col])) {
    // Do not bisect a surrogate pair if a compiler column falls inside it.
    if (text.codePointAt(col - 1) > 0xffff) col--;
    if (Number.isInteger(end) && end > col) {
      if (text.codePointAt(end - 1) > 0xffff) end++;
      return range(col, Math.min(end, text.length));
    }
    for (const s of tokens(text)) if (s.from <= col && col < s.to) return range(s.from, s.to);
    return range(col, col + (text.codePointAt(col) > 0xffff ? 2 : 1));
  }
  if (type === 'unicode') {
    const start = text.indexOf(value);
    if (start >= 0 && start === text.lastIndexOf(value)) return range(start, start + value.length);
  }
  const point = contextEnd(text, issue.context);
  if (type || point >= 0) {
    const matches = [...tokens(text)].filter(s => {
      if (!type) return s.type === 'command' && s.to === point;
      if (s.type !== type) return false;
      return !value || (type === 'symbol' ? value.includes(s.value) : s.value === value);
    });
    const hit = matches.find(s => s.to === point) || (matches.length === 1 && matches[0]);
    if (hit) return range(hit.from, hit.to);
  }
  if (namedFile) return uniqueInDocument(doc, type, value);
  return { ...range(text.search(/\S/), text.length), approximate: true };
}
