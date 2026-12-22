import test from 'node:test';
import assert from 'node:assert/strict';
import { assessExecutionClaims, splitVerifiedNarration } from '../src/services/agent/executionEvidence.js';
import { workspaceBuildLogOutcome } from '../src/services/agent/workspaceBuildClaims.js';

const workspaceCompiledPaths = ['_workspace/first/main.tex'];
const scoped = {workspaceCompiledPaths};
const issues = (message, evidence) => assessExecutionClaims(message, evidence).issues;

test('workspace receipts are scoped to the build target, not to the project', () => {
  assert.deepEqual(issues('工作区副本 _workspace/first/main.tex 编译成功。', scoped), []);
  assert.deepEqual(issues('The workspace copy compiled successfully.', scoped), []);
  assert.deepEqual(issues('_workspace/first/main.tex 已通过工作区编译。', scoped), []);
  assert.equal(issues('_workspace/first/main.tex 已通过工作区编译。', {}).length, 1);
  assert.equal(issues('工作区副本 _workspace/other/main.tex 编译成功。', scoped).length, 1);
  assert.equal(issues('当前项目已编译成功。', scoped).length, 1);
  assert.equal(issues('工作区副本已编译成功。', {compileSucceeded: true}).length, 1);
  assert.deepEqual(issues('当前项目已编译成功。', {compileSucceeded: true}), []);
});

test('compiler output only supports a qualified report of what the workspace log says', () => {
  const message = '工作区日志显示编译成功。';
  const log = {exitCode: 0, stdout: 'Latexmk: Log file says output to copy.pdf\nLatexmk: All targets () are up-to-date'};
  const evidence = {workspaceBuildLog: workspaceBuildLogOutcome(log)};
  assert.equal(evidence.workspaceBuildLog, 'reported');
  assert.deepEqual(issues(message, evidence), []);
  assert.deepEqual(issues('工作区日志显示，编译成功。', evidence), []);
  assert.deepEqual(issues('According to the workspace log, compilation succeeded.', evidence), []);
  assert.equal(issues('According to the workspace log, the project compiled successfully.', evidence).length, 1);
  assert.equal(splitVerifiedNarration(message, {final: true, evidence}).visibleText, message);
  for (const claim of ['编译成功。', '工作区副本编译成功。', '工作区日志显示正式项目编译成功。',
    '我加守卫后重编译成功且内容完全复现。', '工作区日志显示编译成功且内容完全复现。']) {
    assert.equal(issues(claim, evidence).length, 1, claim);
  }
  assert.equal(workspaceBuildLogOutcome({...log, exitCode: 1}), 'failed');
  assert.equal(workspaceBuildLogOutcome({...log, stderr: '! LaTeX Error: command undefined'}), 'failed');
  assert.equal(workspaceBuildLogOutcome({exitCode: 0, stdout: 'compile succeeded'}), null);
  assert.equal(issues(message, {workspaceBuildLog: 'failed'}).length, 1);
});

test('compiler output identifies PDF files with complete extensions', () => {
  for (const stdout of ['Output written on copy.pdf (1 page).', 'Output written on "copy.pdf".',
    'Latexmk: Log file says output to copy.pdf.', 'Latexmk: All targets (copy.pdf) are up-to-date']) {
    assert.equal(workspaceBuildLogOutcome({exitCode: 0, stdout}), 'reported', stdout);
  }
  for (const stdout of ['Output written on copy.pdf.bak (1 page).', 'Latexmk: Log file says output to copy.pdf.tmp',
    'Latexmk: All targets (copy.pdf.bak) are up-to-date']) {
    assert.equal(workspaceBuildLogOutcome({exitCode: 0, stdout}), null, stdout);
  }
});

test('workspace log attribution never certifies a formal build or another named workspace target', () => {
  const logged = {workspaceBuildLog: 'reported'};
  for (const claim of ['工作区日志显示，工作区副本和项目都编译成功。',
    'Workspace log shows that both workspace and project compiled successfully.',
    '对于工作区的 `_workspace/other/main.tex`，工作区日志显示编译成功。',
    '关于工作区的 _workspace/other/main.tex，工作区日志显示编译成功。']) {
    assert.ok(issues(claim, logged).length, claim);
  }
  assert.ok(issues('工作区日志显示正式项目编译成功。', {...logged, compileSucceeded: true}).length);
  assert.ok(issues('对于工作区的 `_workspace/other/main.tex`，工作区编译成功。', scoped).length);
  assert.deepEqual(issues('对于工作区的 `_workspace/first/main.tex`，编译成功。', scoped), []);
  assert.deepEqual(issues('工作区日志显示编译成功，正式项目也单独编译成功。', {...logged, compileSucceeded: true}), []);
});

test('every target in a workspace lead-in needs matching compile evidence', () => {
  const verified = {workspaceCompiledPaths: ['_workspace/first/main.tex', '_workspace/other/main.tex']};
  for (const claim of ['对于工作区的 _workspace/first/main.tex 和 _workspace/other/main.tex，工作区编译成功。',
    '对于工作区的 `_workspace/first/main.tex`、`_workspace/other/main.tex`，编译成功。',
    'For the workspace copy `_workspace/first/main.tex` and `_workspace/other/main.tex`, compilation succeeded.']) {
    assert.equal(issues(claim, scoped).length, 1, claim);
    assert.equal(issues(claim, {workspaceBuildLog: 'reported'}).length, 1, claim);
    assert.deepEqual(issues(claim, verified), [], claim);
  }
});

test('build success does not imply exact reproduction within the same statement or its immediate continuation', () => {
  const logged = {workspaceBuildLog: 'reported'};
  for (const [claim, evidence] of [
    ['工作区日志显示编译成功，并且内容完全复现。', logged],
    ['工作区日志显示编译成功，因此内容完全一致。', logged],
    ['项目编译成功且内容完全复现。', {compileSucceeded: true}],
    ['The workspace log shows that compilation succeeded, so the content was fully reproduced.', logged],
  ]) {
    assert.deepEqual(issues(claim, evidence).map(issue => issue.reason), ['comparison'], claim);
  }
  for (const claim of ['工作区日志显示编译成功，经逐字比对后确认内容完全一致。',
    '工作区日志显示编译成功，另外逐页核对后确认内容完全一致。',
    '工作区日志显示编译成功，另用文件哈希校验后确认字节完全一致。',
    'The workspace log shows compilation succeeded, and the checksums matched so the files are byte-identical.',
    '工作区日志显示编译成功，无法确认内容是否完全复现。', '已逐字比较，确认内容完全一致。',
    '工作区日志显示，稿件内容完全复现。']) {
    assert.deepEqual(issues(claim, logged), [], claim);
  }
});

test('a private edit is not proof that a formal manuscript was updated or applied', () => {
  const evidence = {workspacePaths: ['_workspace/notes.tex']};
  assert.equal(issues('已修改正式文件。', evidence).length, 1);
  assert.equal(issues('变更已应用到项目。', evidence).length, 1);
  assert.deepEqual(issues('变更已应用到项目。', {appliedPaths: ['main.tex']}), []);
  assert.deepEqual(issues('已写入磁盘 _workspace/notes.tex。', evidence), []);
});
