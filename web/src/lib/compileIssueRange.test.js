import { expect, it, vi } from 'vitest';
import { Text } from '@codemirror/state';
import { locateCompileIssue } from './compileIssueRange.js';

const docOf = text => Text.of(text.split('\n'));

// Mark the exact expected span, including its occurrence among identical tokens.
function check(source, issue, approximate = false) {
  const from = source.indexOf('«'), to = source.indexOf('»') - 1;
  const doc = docOf(source.replace(/[«»]/g, ''));
  expect(locateCompileIssue(doc, issue)).toEqual({ from, to, ...(approximate && { approximate: true }) });
}

it('uses one-based columns, absolute UTF-16 offsets and an exclusive end', () => {
  check('🖋\n图📝 «bad» text', { line: 2, column: 5, endColumn: 8 });
  check('图«📝» text', { line: 1, column: 2 });
  check('图«📝» text', { line: 1, column: 3 });
  check('«图📝» text', { line: 1, column: 1, endColumn: 3 });
  check('\\good «\\bad» rest', { line: 1, column: 8 });
  check('a «bad» % note', { line: 1, column: 3, endColumn: 99 });
});

it('uses the end of TeX context, including a truncated prefix', () => {
  const issue = { line: 2, message: 'Undefined control sequence.', token: '\\bad' };
  check('文\n  «\\bad» + \\bad', { ...issue, context: '\\bad' });
  check('文\n  \\bad + «\\bad» tail', { ...issue, context: '... + \\bad' });
  check('文\n\\textbf{ok} «\\坏命令»', { ...issue, token: '\\坏命令' });
  check('文\n\\other «\\bad» \\badness', { ...issue, token: undefined, context: '\\other \\bad' });
  check('文\n«\\bad + \\bad»', { ...issue, context: '...\\bad' }, true);
  check('文\n«\\badness only» % \\bad', issue, true);
});

it.each([
  ['Undefined control sequence.', 'left «\\oops» right'],
  ['LaTeX Error: Command \\foo already defined.', '\\newcommand{«\\foo»}{x}'],
  ["Reference \x60fig:a' on page 1 undefined", '\\label{fig:a} \\autoref*{«fig:a»} \\ref{fig:ab}'],
  ["Reference 's' undefined", '\\hyperref[«s»]{s}'],
  ["Citation \x60Li:24' on page 2 undefined", '\\citep[see][p. 2]{Li:23, «Li:24», Xu:11}'],
  ['Citation “k.1” undefined', '\\ref{k.1} \\parencite{k01,«k.1»} % \\cite{k.1}'],
  ["Label \x60same' multiply defined.", '\\ref{same} \\label{«same»}'],
  ["LaTeX Error: File \x60img/图.png' not found.", '\\includegraphics[width=2cm]{«img/图.png»}'],
  ["File 'chapter.tex' not found.", '\\input{«chapter»}'],
  ["File 'plot.pdf' not found.", '\\input{plot} \\includegraphics{«plot»}'],
  ["File 'chapter.tex' not found.", '\\input «chapter.tex»'],
  ["File 'refs.bib' not found.", '\\bibliography{first,«refs»}'],
  ["File 'missing.sty' not found.", '\\usepackage[draft]{foo, «missing»}'],
  ["File 'custom.cls' not found.", '\\documentclass{«custom»}'],
  ['Option clash for package xcolor.', '\\usepackage[table]{«xcolor»}'],
  ['LaTeX Error: Environment nope undefined.', '\\begin{«nope»} text \\end{nope}'],
  ['\\begin{itemize} on input line 3 ended by \\end{foo}.', '\\end{«foo»}'],
  ['Misplaced alignment tab character &.', '\\& left «&» right % &'],
  ['Missing $ inserted.', 'a\\_b«^»2'],
  ["You can't use \x60macro parameter character #' in horizontal mode.", '\\#1 «#»2'],
  ['Unicode character 🪐 (U+1FA90)', '文字 🖋 «🪐» abc'],
])('locates %s in %s', (message, source) => {
  check('heading\n  ' + source, { line: 2, message });
});

it('locates missing files at the declaration when TeX reports the next input line', () => {
  const issue = { line: 3, message: "LaTeX Error: File 'missingxyz.sty' not found." };
  check('\\documentclass{book}\n\\usepackage{«missingxyz»}\n\\begin{document}', issue);
  check('\\documentclass{«missingxyz»}\n% note\n', { ...issue, message: "File 'missingxyz.cls' not found." });
  check('\\input{«missing»}\nother text\n\\end{document}', { ...issue, message: "File 'missing.tex' not found." });
  expect(locateCompileIssue(docOf('\\usepackage{missingxyz}\n\\usepackage{missingxyz}\n\\begin{document}'), issue)).toBeNull();
});

it('uses context to distinguish unescaped special characters', () => {
  check('x_y«_»z % _', { line: 1, message: 'Missing $ inserted.', context: 'x_y_' });
});

it('limits a line-only result to non-blank source before an unescaped comment', () => {
  check('  «50\\% text \\\\»% note  ', { line: 1, message: 'Something went wrong.' }, true);
  check(' «\\one and \\two» ', { line: 1, message: 'Undefined control sequence.' }, true);
  for (const source of ['', ' \t ', '  % \\bad']) {
    expect(locateCompileIssue(docOf(source), { line: 1, token: '\\bad' })).toBeNull();
  }
});

const shellWarning = { kind: 'warning', line: 0, message: 'Shell escape feature is not enabled.' };
it('anchors a line-less warning only to a unique declaration or matching named argument', () => {
  const issue = { ...shellWarning, packageName: 'epstopdf' };
  check('% \\usepackage{epstopdf}\n\\usepackage{a, «epstopdf»}', issue);
  check('\\RequirePackage[foo]{«epstopdf»}', issue);
  check('title\n\\documentclass{«book»}', { line: 0, className: 'book' });
  check('\\label{key}\n\\eqref{«key»}', { message: "Reference 'key' undefined" });
  check('\\includegraphics{plot}\n\\include{«plot»}', { message: "File 'plot.tex' not found." });
  check('\\usepackage{natbib}\n\\cite{«key»}', { packageName: 'natbib', message: "Citation 'key' undefined" });
  expect(locateCompileIssue(docOf('\\usepackage{graphicx}'), issue)).toBeNull();
  expect(locateCompileIssue(docOf('\\usepackage{epstopdf}\n\\RequirePackage{epstopdf}'), issue)).toBeNull();
  expect(locateCompileIssue(docOf('\\ref{a} \\ref{a}'), { message: "Reference 'a' undefined" })).toBeNull();
});

it('avoids document scans for generic messages, bad lines and line-specific diagnostics', () => {
  const doc = docOf('header\n\\usepackage{epstopdf}\n\\ref{key}');
  const line = vi.spyOn(doc, 'line');
  expect(locateCompileIssue(doc, shellWarning)).toBeNull();
  for (const number of [-1, 0.5, 4, Infinity, NaN]) {
    expect(locateCompileIssue(doc, { line: number, packageName: 'epstopdf' })).toBeNull();
  }
  expect(line).not.toHaveBeenCalled();
  locateCompileIssue(doc, { line: 3, message: "Reference 'key' undefined" });
  expect(line).toHaveBeenCalledTimes(1);
  locateCompileIssue(doc, { ...shellWarning, packageName: 'epstopdf' });
  locateCompileIssue(doc, { line: 0, message: "Reference 'key' undefined" });
  expect(line).toHaveBeenCalledTimes(1 + doc.lines);
});
