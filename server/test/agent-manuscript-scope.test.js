import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manuscriptContext } from '../src/services/agent/manuscriptContext.js';
import { isManuscriptTask, manuscriptScopeError } from '../src/services/agent/manuscriptScope.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-paper-scope-'));
const projectDir = path.join(root, 'paper');
const workspaceDir = path.join(projectDir, '_workspace');
const previousData = process.env.CORELATEX_DATA_DIR;
const ctx = { project: { main_file: 'main.tex' }, projectDir, workspaceDir,
  changesetBuffer: [], reads: new Map(), manuscriptTask: () => true };
let executeTool, isReviewStatusQuestion;

before(async () => {
  process.env.CORELATEX_DATA_DIR = path.join(root, 'data');
  fs.mkdirSync(workspaceDir, { recursive: true });
  ({ executeTool } = await import('../src/services/agent/tools.js'));
  ({ isReviewStatusQuestion } = await import('../src/services/agent/deliveryPipeline.js'));
});
after(() => {
  if (previousData === undefined) delete process.env.CORELATEX_DATA_DIR;
  else process.env.CORELATEX_DATA_DIR = previousData;
  fs.rmSync(root, { recursive: true, force: true });
});

test('comments and review checks request manuscript work only', () => {
  const prompt = manuscriptContext('main.tex', null, { id: 2, comment: '补充方法' });
  assert.match(prompt, /仅在对话中说明稿件改动/);
  assert.doesNotMatch(prompt, /可供作者采用的简短回复/);
  assert.equal(isReviewStatusQuestion('请帮我核对当前稿件对已有审稿意见与批注的落实情况，列出已落实项与待补项。'), true);
  assert.equal(isReviewStatusQuestion('请核对审稿意见，修改论文。'), false);
  assert.ok(isManuscriptTask('按批注改稿'));
  assert.ok(isManuscriptTask('Revise the manuscript for reviewer 2'));
});

test('block collateral before executing tools or modifying the workspace', async () => {
  for (const [tool, input] of [
    ['write_file', { path: '_workspace/回复信.tex', content: '谢谢' }],
    ['write_file', { path: 'Response to the Reviewer - Round 2.docx' }],
    ['write_file', { path: 'notes.md' }],
    ['write_file', { path: 'report.tex' }],
    ['write_file', { path: 'extra.tex', content: '\\documentclass[12pt]{letter}' }],
    ['edit_file', { path: 'main.tex', replace: '\\section*{Response to Reviewers}' }],
    ['edit_file', { path: 'revision/cover_letter.tex', replace: 'new' }],
    ['delete_file', { path: '审稿人1意见.tex' }],
    ['delete_file', { path: '评审意见.pdf' }],
    ['copy_to_project', { workspacePath: 'tmp.pdf', targetPath: '修改清单.pdf' }],
    ['copy_to_project', { workspacePath: 'response_to_reviewers.tex', targetPath: 'extra.tex' }],
    ['run_parallel_edits', { tasks: [{ scope: [{ path: '投稿信.tex' }] }] }],
    ['run_in_workspace', { command: 'python build.py > reply.tex' }],
    ['run_skill_script', { skill: 'rebuttal', script: 'generate.py' }],
    ['save_project_memory', { title: '修改清单', content: 'R1' }],
  ]) {
    const result = await executeTool(tool, input, ctx);
    assert.equal(result?.code, 'MANUSCRIPT_SCOPE', JSON.stringify({ tool, input, result }));
  }
  assert.equal(manuscriptScopeError('mcp__files__write', { path: 'reply.tex' }, ctx).code, 'MANUSCRIPT_SCOPE');
  assert.equal(manuscriptScopeError('mcp__files__read', { path: 'reply.tex' }, ctx), null);
  assert.deepEqual(fs.readdirSync(workspaceDir), []);
  assert.deepEqual(ctx.changesetBuffer, []);
});

test('read existing letters, reject disguised edits and copies, stage manuscript changes', async () => {
  const letter = '\\documentclass{letter}\nDear Editor,\nThank you.';
  fs.writeFileSync(path.join(projectDir, 'reply.tex'), letter);
  fs.writeFileSync(path.join(projectDir, 'extra.tex'), letter);
  fs.writeFileSync(path.join(workspaceDir, 'tmp.tex'), letter);
  assert.match(await executeTool('read_file', { path: 'reply.tex' }, ctx), /Thank you/);
  await executeTool('read_file', { path: 'extra.tex' }, ctx);
  assert.equal((await executeTool('edit_file', { path: 'extra.tex', search: 'Thank', replace: 'Thanks to' }, ctx)).code, 'MANUSCRIPT_SCOPE');
  assert.equal((await executeTool('copy_to_project', { workspacePath: 'tmp.tex', targetPath: 'other.tex' }, ctx)).code, 'MANUSCRIPT_SCOPE');
  assert.equal(ctx.changesetBuffer.length, 0);
  const result = await executeTool('write_file', { path: 'main.tex', content: '\\section{Methods}\nResponse times.' }, ctx);
  assert.equal(result.staged, true, JSON.stringify(result));
  assert.deepEqual(ctx.changesetBuffer.map(file => file.path), ['main.tex']);
});

test('allow paper inputs, technical intermediates and unrelated tasks', () => {
  for (const file of ['sections/results.tex', 'figures/response.pdf', 'figures/response-time.png',
    'refs.bib', 'data/curve.txt', 'data/response_curve.tex', '_workspace/plot.py']) {
    assert.equal(manuscriptScopeError('write_file', { path: file, content: 'response-time data' }, ctx), null, file);
  }
  assert.equal(manuscriptScopeError('run_in_workspace', { command: 'python plot.py' }, ctx), null);
  assert.equal(manuscriptScopeError('write_file', { path: 'notes.txt' }, {}), null);
  assert.equal(manuscriptScopeError('save_project_memory', { title: '术语约定' }, {}), null);
});

test('read text sources can be revised in place without treating them as new deliverables', () => {
  const task = { ...ctx, reads: new Map([['notes.txt', 'read'], ['report.txt', 'read'], ['reply.md', 'read']]) };
  const check = file => manuscriptScopeError('edit_file', { path: file, replace: 'Revised text.' }, task);
  assert.equal(check('notes.txt'), null);
  assert.equal(check('report.txt')?.code, 'MANUSCRIPT_SCOPE');
  assert.equal(check('reply.md')?.code, 'MANUSCRIPT_SCOPE');
  assert.equal(manuscriptScopeError('write_file', { path: 'new.txt', content: 'new' }, task)?.code, 'MANUSCRIPT_SCOPE');
  assert.equal(manuscriptScopeError('delete_file', { path: 'notes.txt' }, task)?.code, 'MANUSCRIPT_SCOPE');
});
