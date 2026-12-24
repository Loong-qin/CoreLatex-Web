import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLatexLog } from '../src/services/latexLog.js';

test('file-line errors keep distinct source fragments for repeated commands', () => {
  const log = [
    'c:\\Work\\chapters\\a.tex:7: Undefined control sequence.',
    'l.7 ...text \\bad',
    '                {} then \\bad',
    './chapters/a.tex:7: Undefined control sequence.',
    'l.7 ...text \\bad{} then \\bad',
    './chapters/a.tex:8: Missing $ inserted.',
    '<inserted text>',
    '                $',
    'l.8 a_',
    '      2',
  ].join('\r\n');
  const { errors } = parseLatexLog(log, 'C:\\Work');
  const common = { file: 'chapters/a.tex', line: 7, message: 'Undefined control sequence.', token: '\\bad' };
  assert.deepEqual(errors, [
    { ...common, context: '...text \\bad' },
    { ...common, context: '...text \\bad{} then \\bad' },
    { file: 'chapters/a.tex', line: 8, message: 'Missing $ inserted.', context: 'a_' },
  ]);
});

test('classic errors ignore parentheses in echoed source and restore the parent file', () => {
  const { errors, warnings } = parseLatexLog([
    '(./main.tex (./chapters/my chapter.tex',
    '! Undefined control sequence.',
    'l.4 Text (\\oops',
    '               (more',
    'LaTeX Warning: Undefined reference on input line 5.',
    ')',
    'Class article Warning: The document',
    '(article)              needs attention on input line 12.',
  ].join('\n'));
  assert.deepEqual(errors, [{
    file: 'chapters/my chapter.tex', line: 4, message: 'Undefined control sequence.',
    context: 'Text (\\oops', token: '\\oops',
  }]);
  assert.deepEqual(warnings, [
    { file: 'chapters/my chapter.tex', line: 5, message: 'Undefined reference' },
    { file: 'main.tex', line: 12, className: 'article', message: 'The document needs attention' },
  ]);
});

test('line-less diagnostics never borrow a neighboring line number or context', () => {
  const { errors, warnings } = parseLatexLog([
    '(./main.tex (./tex/epstopdf-base.sty',
    'Package epstopdf Warning: Shell escape feature is not enabled.',
    'Package natbib Warning: Missing citation on input line 9.',
    ')',
    '! Emergency stop.',
    '! Undefined control sequence.',
    'l.11 \\oops',
    './main.tex:12: Another error.',
    'l.13 \\unrelated',
  ].join('\n'));
  assert.deepEqual(warnings, [
    { file: 'main.tex', line: 0, message: 'Shell escape feature is not enabled.', packageName: 'epstopdf' },
    { file: 'main.tex', line: 9, message: 'Missing citation', packageName: 'natbib' },
  ]);
  assert.deepEqual(errors, [
    { file: 'main.tex', line: 0, message: 'Emergency stop.' },
    { file: 'main.tex', line: 11, message: 'Undefined control sequence.', token: '\\oops', context: '\\oops' },
    { file: 'main.tex', line: 12, message: 'Another error.' },
  ]);
});
