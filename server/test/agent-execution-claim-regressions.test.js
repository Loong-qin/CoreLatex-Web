import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessExecutionClaims, splitVerifiedNarration } from '../src/services/agent/executionEvidence.js';

function issuesIn(text, evidence) {
  return assessExecutionClaims(text, evidence).issues.map(({ kind, path }) => path ? [kind, path] : [kind]);
}

test('a full file path with spaces is supported without a separate claim about its tail', () => {
  const examples = [
    ['I edited chapter draft.tex.', { changedPaths: ['chapter draft.tex'] }],
    ['I edited ./chapter draft.tex.', { changedPaths: ['chapter draft.tex'] }],
    ['已修改章节草稿 第一版.tex。', { changedPaths: ['章节草稿 第一版.tex'] }],
    ['I read sections\\chapter draft.tex.', { readPaths: ['sections/chapter draft.tex'] }],
    ['I edited appendix/main.tex.', { changedPaths: ['appendix/main.tex'], readPaths: ['main.tex'] }],
  ];
  for (const [text, evidence] of examples) {
    assert.deepEqual(issuesIn(text, evidence), [], text);
    assert.equal(splitVerifiedNarration(text, { final: true, evidence }).visibleText, text);
  }
});

test('a separately named file still needs its own evidence when it shares another path’s tail', () => {
  for (const path of ['chapter draft.tex', '`chapter draft.tex`']) {
    const text = `I edited ${path} and draft.tex.`;
    assert.deepEqual(issuesIn(text, { changedPaths: ['chapter draft.tex'] }), [['edit', 'draft.tex']]);
    assert.deepEqual(issuesIn(text, { changedPaths: ['chapter draft.tex', 'draft.tex'] }), []);
  }
  assert.deepEqual(issuesIn('I edited other/main.tex.', { changedPaths: ['main.tex'] }), [['edit', 'other/main.tex']]);
  assert.deepEqual(issuesIn('I edited old-chapter draft.tex.', { changedPaths: ['chapter draft.tex'] }), [['edit', 'draft.tex']]);
  assert.deepEqual(issuesIn('已修改旧章节草稿 第一版.tex。', { changedPaths: ['章节草稿 第一版.tex'] }), [['edit', '第一版.tex']]);
});

test('referenced and edited paths containing spaces retain their distinct roles', () => {
  const text = '已经根据 chapter notes.tex 的建议修改 chapter draft.tex。';
  assert.deepEqual(issuesIn(text, { readPaths: ['chapter notes.tex'], changedPaths: ['chapter draft.tex'] }), []);
  assert.deepEqual(issuesIn(text, { readPaths: ['chapter notes.tex', 'chapter draft.tex'] }), [['edit', 'chapter draft.tex']]);
});

test('explicitly labeled draft wording and writing within the reply do not claim file edits', () => {
  for (const text of [
    'I have written the answer below.',
    'I have rewritten the suggested wording in this reply.',
    'Draft reply: We have updated the manuscript to clarify the sampling procedure.',
    '**Suggested reply:** We have updated the manuscript to clarify the sampling procedure.',
    '我已经修改成下方的拟稿。',
    '下面是回复草稿：我们已更新稿件中的采样方法。',
  ]) {
    assert.deepEqual(assessExecutionClaims(text), { issues: [], hasClaims: false }, text);
    assert.equal(splitVerifiedNarration(text, { final: true }).visibleText, text);
  }
});

test('draft wording does not excuse unsupported file operations or unlabeled later statements', () => {
  assert.deepEqual(issuesIn('We have updated the manuscript to clarify the sampling procedure.'), [['edit']]);
  assert.deepEqual(issuesIn('I have written the answer below and updated main.tex.'), [['edit', 'main.tex']]);
  assert.deepEqual(issuesIn('Draft reply: We have updated main.tex.'), [['edit', 'main.tex']]);
  assert.deepEqual(issuesIn('Draft reply: I have written to the project files.'), [['edit']]);
  assert.deepEqual(issuesIn('Draft reply: Compilation succeeded.'), [['compile']]);
  assert.deepEqual(issuesIn('Draft reply: I already read the file.'), [['read']]);
  assert.deepEqual(issuesIn('回复草稿：已写入磁盘。'), [['edit']]);
  assert.deepEqual(issuesIn('回复草稿：变更集已生成。'), [['edit']]);
  assert.deepEqual(issuesIn('Draft reply: We have updated the manuscript. I edited main.tex.'), [['edit', 'main.tex']]);
});
