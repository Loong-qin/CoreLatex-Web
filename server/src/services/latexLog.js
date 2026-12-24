/** 规整日志中的文件路径：posix 化、去 ./ 前缀、去项目目录绝对前缀 */
function normFile(f, baseDir) {
  let p = String(f || '').trim();
  if (!p) return '';
  p = p.split('\\').join('/');
  if (baseDir) {
    const base = String(baseDir).split('\\').join('/').replace(/\/+$/, '');
    if (p.startsWith(base + '/') || (/^[A-Za-z]:\//.test(base) && p.toLowerCase().startsWith(base.toLowerCase() + '/'))) p = p.slice(base.length + 1);
  }
  while (p.startsWith('./')) p = p.slice(2);
  return p;
}

const FILE_TOKEN = /^[^()\s]+$/;
const looksLikeFile = (t) => t.length > 0 && FILE_TOKEN.test(t) && (t.includes('/') || /\.[A-Za-z]{1,8}$/.test(t));

/** 维护 TeX 日志的括号文件栈（尽力而为）。null 占位保持配平。 */
function updateStack(stack, line) {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '(') {
      // TeX can print an unquoted source path containing spaces.
      const tex = line.slice(i + 1).match(/^(?:"([^"]+\.tex)"|([^()\s][^()]*?\.tex)(?=[\s()]|$))/i);
      if (tex) {
        stack.push(tex[1] || tex[2]);
        i += tex[0].length;
        continue;
      }
      let j = i + 1;
      let token = '';
      while (j < line.length && !/[\s()]/.test(line[j])) { token += line[j]; j++; }
      stack.push(token && looksLikeFile(token) ? token : null);
      i = j - 1;
    } else if (ch === ')') {
      stack.pop();
    }
  }
}

function topFile(stack, baseDir) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] && /\.tex$/i.test(stack[i])) return normFile(stack[i], baseDir);
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]) return normFile(stack[i], baseDir);
  }
  return '';
}

const FILE_LINE_ERROR = /^((?:[A-Za-z]:)?[^\s:][^:]*\.[A-Za-z]{1,8}):(\d+):\s+(.*)$/;
const ON_INPUT_LINE = /\s+on input line (\d+)\.?\s*$/;
const WARNING_START = /^(?:LaTeX(?: Font)?|Package\s+([\w.@+-]+)|Class\s+([\w.@+-]+))\s+Warning:\s*(.*)$/;
// A new diagnostic or file boundary ends the previous entry. Parenthesized
// labels such as "(natbib)" introduce warning continuations.
const LOG_BOUNDARY = /^(?:LaTeX\b|Package\s|Class\s|Document Class:|File:|Overfull |Underfull |l\.\d|\s*\)|\s*\((?![\w.@+-]+\)))/;
const MAX_WARNING_CONT = 4;
const MAX_ERROR_CONT = 12;

// TeX splits the source at the error. The left half can start with "..."
// and therefore cannot be treated as an absolute column.
function attachContext(error, source) {
  const line = Number(source[1]);
  if (!line || (error.line && error.line !== line)) return;
  error.line = line;
  const context = source[2]?.trimEnd();
  if (!context) return;
  error.context = context;
  const token = context.match(/\\(?:[\p{L}@]+|\S)$/u)?.[0];
  if (token) error.token = token;
}

/**
 * 解析 LaTeX 编译日志 → { errors: [{file,line,message}], warnings: [{file,line,message}] }
 * 错误可带 context 和 token，警告可带 packageName 或 className。缺少行号时 line 为 0。
 * 支持 -file-line-error 风格（./a.tex:12: msg）与经典 "! msg" + "l.<n>" 风格。
 * baseDir 可选，用于把绝对路径规整为项目相对路径。
 */
export function parseLatexLog(log, baseDir) {
  const text = String(log || '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const errors = [];
  const warnings = [];
  const stack = [];
  let pending = null;
  let contextLimit = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const source = line.match(/^l\.(\d+)(?:\s(.*))?$/);
    if (source) {
      if (pending && i <= contextLimit) attachContext(pending, source);
      pending = null;
      // Parentheses in the echoed source (including the aligned right
      // half on the next line) are not file opens or closes.
      if (/^ {4}/.test(lines[i + 1])) i++;
      continue;
    }

    const fl = line.match(FILE_LINE_ERROR);
    const message = line.startsWith('! ') ? line.slice(2).trim() : '';
    if (fl || message) {
      pending = fl
        ? { file: normFile(fl[1], baseDir), line: Number(fl[2]), message: fl[3].trim() }
        : { file: topFile(stack, baseDir), line: 0, message };
      errors.push(pending);
      contextLimit = i + MAX_ERROR_CONT;
      continue;
    }

    if (pending && LOG_BOUNDARY.test(line)) pending = null;
    const wm = line.match(WARNING_START);
    if (wm) {
      let msg = wm[3];
      let lineno = 0;
      let end = i;
      let merged = msg;
      const lm0 = merged.match(ON_INPUT_LINE);
      if (lm0) {
        lineno = Number(lm0[1]);
        msg = merged.slice(0, lm0.index);
      } else {
        // 合并续行，找到 "on input line N" 才接受合并
        for (let k = i + 1; k < Math.min(i + 1 + MAX_WARNING_CONT, lines.length); k++) {
          const next = lines[k];
          if (!next.trim() || LOG_BOUNDARY.test(next) || FILE_LINE_ERROR.test(next) || next.startsWith('! ')) break;
          merged += ' ' + next.replace(/^\([\w.@+-]+\)\s+/, '').trim();
          const lm = merged.match(ON_INPUT_LINE);
          if (lm) {
            lineno = Number(lm[1]);
            msg = merged.slice(0, lm.index);
            end = k;
            break;
          }
        }
      }
      const warning = { file: topFile(stack, baseDir), line: lineno, message: msg.trim() };
      if (wm[1]) warning.packageName = wm[1];
      if (wm[2]) warning.className = wm[2];
      warnings.push(warning);
      i = end;
      continue;
    }

    updateStack(stack, line);
  }

  return { errors, warnings };
}
