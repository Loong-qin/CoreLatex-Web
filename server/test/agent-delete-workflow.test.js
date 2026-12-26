import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkflowGraph } from '../src/services/agent/workflowGraph.js';
import { createTaskGraph } from '../src/services/agent/taskGraph.js';
import { createExecutionGraph } from '../src/services/agent/executionGraph.js';
import { validateReviewerReport } from '../src/services/agent/reviewerPolicy.js';
import { assessExecutionClaims, splitVerifiedNarration } from '../src/services/agent/executionEvidence.js';
import { toolDigest } from '../src/services/agent/toolDigest.js';
import { isWorkspaceEdit } from '../src/services/agent/editTools.js';

// The prompt only needs to look up the file tree and enabled skills. Keep both empty.
process.env.CORELATEX_DATA_DIR = join(tmpdir(), 'cl-delete-prompt-' + randomUUID());
const { buildSystemPrompt } = await import('../src/services/agent/promptBuilder.js');
const { createRunState, createRedactor } = await import('../src/services/agent/runState.js');
const { createOrchestrationRuntime } = await import('../src/services/agent/orchestrationRuntime.js');
const { createOrchestrator } = await import('../src/services/agent/orchestrator.js');
const { buildToolDisplay } = await import('../src/services/agent/toolDisplay.js');
const { createTurnHandlers, coordinatorToolAvailable, EDIT_TOOLS, COLLABORATION_WRITE_TOOLS } = await import('../src/services/agent/turnGate.js');
const name = 'delete_file', path = 'figures/old.pdf';

test('deletion always needs explicit file intent and user approval, including auto-apply mode', () => {
  for (const confirmBeforeApply of [false, true]) {
    const prompt = buildSystemPrompt({
      project: { id: 'delete-prompt-test', main_file: 'paper.tex' }, settings: { user_id: 'delete-prompt-test' },
      stylePrompt: '', projectMemoryPrompt: 'No memory', confirmBeforeApply, canAskUser: confirmBeforeApply,
    });
    assert.match(prompt, /用户明确要求删除整个文件.*主智能体.*delete_file/);
    assert.match(prompt, /删除段落.*edit_file/);
    assert.match(prompt, /引用和编译依赖/);
    assert.match(prompt, /删除正式文件必须经用户逐项或批量审核确认.*不得声称文件已删除/);
    assert.match(prompt, /工作区.*删除直接生效.*_workspace\/.*原始资料.*明确删除授权.*applied=true/);
    assert.match(prompt, /SVG.*PDF.*二进制.*新增或替换.*逐项或批量审核确认.*原图和新图/);
    assert.match(prompt, /项目主文件.*paper\.tex/);
    assert.equal(prompt.includes('ask_user'), confirmBeforeApply);
    assert.equal(coordinatorToolAvailable(name, { confirmBeforeApply }, {}), true);
  }
});

test('read-only diagnosis, status inquiries and pending analysis all block deletion', async () => {
  assert.ok(EDIT_TOOLS.has(name) && COLLABORATION_WRITE_TOOLS.has(name));
  const workflow = createWorkflowGraph();
  workflow.plan({ scenario: 'diagnose', summary: '仅核对编译' });
  workflow.observeToolIntent(name);
  assert.match(workflow.beforeTool(name), /只读/);
  const tasks = createTaskGraph({ executeTask: async () => ({}) });
  tasks.plan({ tasks: [{ taskId: 'check', archetype: 'analyst', objective: '核对引用', readScope: [path] }] });
  assert.match(tasks.beforeTool(name), /先完成/);
  const { beforeToolCall } = createTurnHandlers({
    state: { reviewStatusOnly: true }, orchestrator: { workflow }, ensureWriteAccess: () => true,
  });
  for (const target of [path, '_workspace/temp.pdf']) {
    const blocked = await beforeToolCall({ assistantMessage: {}, toolCall: { name }, args: { path: target } });
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /只询问/);
  }
});

test('a staged binary deletion counts as an edit and invalidates an earlier compile', () => {
  const workflow = createWorkflowGraph();
  workflow.plan({ scenario: 'answer', automatic: true, summary: '处理当前请求' });
  workflow.observeToolIntent(name);
  assert.match(workflow.beforeTool(name), /本轮上下文/);
  workflow.toolEnd('list_files', { succeeded: true });
  assert.equal(workflow.beforeTool(name), null);
  workflow.toolEnd('compile_and_preview', { succeeded: true });
  workflow.toolEnd(name, { succeeded: true, outcome: { scope: 'project', changed: true }, changedPaths: [path] });
  assert.equal(workflow.prepareCompletion({ changedPaths: [path] }).ready, false);
  workflow.toolEnd('compile_and_preview', { succeeded: true });
  workflow.toolEnd(name, { succeeded: true, outcome: { scope: 'project', changed: false }, changedPaths: [path] });
  assert.equal(workflow.prepareCompletion({ changedPaths: [path] }).ready, true);
  const graph = createExecutionGraph();
  graph.toolStart({ name, toolCallId: 'delete', summary: toolDigest(name, { path }) });
  const stage = graph.snapshot().nodes.find(node => node.phase === 'edit');
  assert.equal(stage.label, '提请删除文件');
  assert.equal(stage.tools[0].summary, path);
});

test('a reviewer can flag a broken dependency on a deleted asset using actual source evidence', () => {
  const evidence = { source: 'main.tex', quote: '\\includegraphics{figures/old.pdf}' };
  const finding = { category: 'conflict', path, side: 'before', line: null, evidence };
  const validate = (file, item) => validateReviewerReport({ verdict: 'needs_changes', findings: [item] }, {
    changes: [file], sources: [{ source: 'main.tex', text: evidence.quote }],
  });
  for (const file of [{ path, before: 'YQ==', after: null, encoding: 'base64' }, { path, before: '', after: null }]) {
    assert.equal(validate(file, finding), '');
    assert.ok(validate(file, { ...finding, side: 'after' }));
    assert.ok(validate(file, { ...finding, evidence: null }));
    assert.ok(validate(file, { ...finding, suggestedFix: { path } }));
  }
});

test('pending deletions support review claims but cannot prove a file was deleted', () => {
  const ctx = { changesetBuffer: [] };
  const state = createRunState({ ctx });
  ctx.changesetBuffer.push({ path, before: 'YQ==', after: null, encoding: 'base64' },
    { path: 'main.tex', before: 'one\ntwo', after: 'one' });
  state.updateRunChanges();
  const evidence = state.evidence();
  assert.deepEqual(evidence.pendingDeletionPaths, [path]);
  assert.deepEqual(evidence.renderChangedPaths, [path, 'main.tex']);
  for (const text of ['已删除 `figures/old.pdf`。', '已从项目中删除 figures/old.pdf。', '文件已删除。', '已删除。', 'I removed figures/old.pdf.', 'The file has been deleted.']) {
    assert.equal(assessExecutionClaims(text, evidence).issues[0]?.reason, 'applied', text);
    assert.notEqual(splitVerifiedNarration(text, { final: true, evidence }).visibleText, text);
  }
  for (const text of ['已暂存 `figures/old.pdf` 的删除提案，等待审核。', '已提交删除提案。', '文件尚未删除。', '已删除段落。',
    '已删除 `main.tex` 中对 `figures/old.pdf` 的引用。', '已将 figures/old.pdf 的删除提交审核。', 'The file can be deleted once you approve it.']) {
    assert.deepEqual(assessExecutionClaims(text, evidence).issues, [], text);
  }
});

test('only canonical workspace targets skip analysis, even when copying from a workspace file', () => {
  for (const name of ['write_file', 'edit_file', 'delete_file', 'copy_to_project']) {
    const classify = target => isWorkspaceEdit(name, { path: target, workspacePath: '_workspace/from.png',
      ...(name === 'copy_to_project' && { targetPath: target }) });
    assert.ok(classify('_workspace/plots/test.png'));
    for (const path of ['plots/test.png', '_workspace/', '_workspace/../plot.png', '_workspace/..\\plot.png',
      '_workspace//plot.png', '_workspace/./plot.png', '_workspace/../_workspace/a.png', '_workspace2/tmp.png']) {
      assert.equal(classify(path), false, path);
    }
  }
  assert.equal(isWorkspaceEdit('copy_to_project', { path: '_workspace/tmp.png', targetPath: 'figure.png' }), false);
  assert.equal(isWorkspaceEdit('run_parallel_edits', { path: '_workspace/temp.tex' }), false);
});

test('only an applied workspace deletion proves cleanup and it leaves project review and compilation alone', async () => {
  const ctx = { changesetBuffer: [], toolDisplays: new Map(), reads: new Map() };
  const requestRuntime = createOrchestrationRuntime(), policy = { tier: 'off' };
  const orchestrator = createOrchestrator({ requestRuntime, policy });
  const common = { ctx, requestRuntime, db: { prepare: () => ({ run() {} }) }, emit() {}, redactor: createRedactor() };
  const state = createRunState(common);
  orchestrator.workflow.plan({ scenario: 'answer', automatic: true, summary: '清理临时文件' });
  const target = '_workspace/temp.pdf', input = { path: target };
  state.compileSucceeded = true;
  state.readPaths.add(target);
  state.workspacePaths.add(target);
  state.workspaceCompiledPaths.set('_workspace/test.tex', 'abc');
  let writable = false;
  const { beforeToolCall, handleLoopEvent } = createTurnHandlers({
    ...common, state, orchestrator, orchestrationPolicy: policy, user: { id: 1 }, project: { id: 1 },
    ensureWriteAccess: () => writable, takeOverSpecialistResources: () => null,
    collaboration: { beforeTool: () => null, autoExecute: () => assert.fail('workspace cleanup triggered a project review') },
  });
  const call = { assistantMessage: {}, toolCall: { name }, args: input };
  assert.match((await beforeToolCall(call)).reason, /权限/);
  writable = true;
  requestRuntime.requireCompileRepair({ status: 'failed', attempted: true, code: 'LATEX_ERROR', inputKey: 'draft-v1' });
  assert.equal(await beforeToolCall(call), undefined);
  const toolCallId = 'clean', event = { toolName: name, toolCallId };
  const outcome = { ...input, scope: 'workspace', operation: 'delete', changed: true, staged: false, applied: true };
  handleLoopEvent({ ...event, type: 'tool_execution_start', args: input });
  handleLoopEvent({ ...event, type: 'tool_execution_end', result: {
    content: [{ type: 'text', text: JSON.stringify(outcome) }], details: { display: buildToolDisplay(name, input, outcome) },
  } });
  const evidence = state.evidence();
  assert.deepEqual([...evidence.workspaceDeletionPaths], [target]);
  assert.deepEqual([...evidence.workspacePaths], []);
  assert.equal(assessExecutionClaims('已写入磁盘 `_workspace/temp.pdf`。', evidence).issues[0]?.reason, 'applied');
  assert.equal(evidence.workspaceCompiledPaths.size, 0);
  assert.equal(evidence.readPaths.has(target), false);
  assert.equal(evidence.compileSucceeded, true);
  assert.equal(state.collaborationRevision, 0);
  assert.equal(state.successfulEdits, 0);
  assert.equal(requestRuntime.snapshot().repair.pending, true);
  assert.equal(requestRuntime.snapshot().repair.used, 0);
  assert.deepEqual(evidence.changedPaths, []);
  assert.deepEqual(evidence.pendingDeletionPaths, []);
  assert.equal(orchestrator.checkWorkflow(evidence).ready, true);
  assert.equal(state.steps.at(-1).display.outcome, 'applied');
  for (const text of ['已删除工作区文件。', '已删除 `_workspace/temp.pdf`。', 'I deleted _workspace/temp.pdf.']) {
    assert.deepEqual(assessExecutionClaims(text, { ...evidence, pendingDeletionPaths: [path] }).issues, [], text);
    assert.equal(assessExecutionClaims(text, { ...evidence, workspaceDeletionPaths: [] }).issues[0]?.reason, 'applied', text);
  }
  assert.equal(assessExecutionClaims('已删除正式文件。', { ...evidence, pendingDeletionPaths: [path] }).issues[0]?.reason, 'applied');
  const copy = { workspacePath: '_workspace/a.pdf', targetPath: target };
  assert.equal(await beforeToolCall({ assistantMessage: {}, toolCall: { name: 'copy_to_project' }, args: copy }), undefined);
  const next = { toolName: 'copy_to_project', toolCallId: 'restore' };
  handleLoopEvent({ ...next, type: 'tool_execution_start', args: copy });
  handleLoopEvent({ ...next, type: 'tool_execution_end', result: { content: [{ type: 'text',
    text: JSON.stringify({ path: target, scope: 'workspace', changed: true, applied: true }) }] } });
  assert.equal(state.workspaceDeletionPaths.size, 0);
  assert.equal(state.workspacePaths.has(target), true);
  assert.equal(state.successfulEdits, 0);
  assert.equal(requestRuntime.snapshot().repair.pending, true);
  assert.equal(assessExecutionClaims('已删除 `_workspace/temp.pdf`。', state.evidence()).issues[0]?.reason, 'applied');
});

test('resource proposals cannot substantiate claims of applied additions or replacements', () => {
  const ctx = { changesetBuffer: [] };
  const state = createRunState({ ctx });
  ctx.changesetBuffer.push(
    { path: 'figures/new.svg', before: null, after: '<svg/>' },
    { path: 'cover.pdf', before: 'YQ==', after: 'Yg==', encoding: 'base64' },
    { path: 'data.bin', before: '', after: 'Yg==', encoding: 'base64' },
    { path: 'main.tex', before: 'old', after: 'new' },
  );
  state.updateRunChanges();
  const evidence = state.evidence();
  assert.deepEqual(evidence.pendingAssetPaths, ['figures/new.svg', 'cover.pdf', 'data.bin']);
  assert.deepEqual(evidence.pendingDeletionPaths, []);
  for (const text of ['已替换 `cover.pdf`。', '已新增 `figures/new.svg`。', '图片已替换。', 'I replaced cover.pdf.',
    '已更新 data.bin。', '已将 _workspace/cover.pdf 复制到 cover.pdf。']) {
    assert.equal(assessExecutionClaims(text, evidence).issues[0]?.reason, 'applied', text);
    assert.notEqual(splitVerifiedNarration(text, { final: true, evidence }).visibleText, text);
  }
  for (const text of ['已暂存 `cover.pdf` 的替换提案，等待审核。', '已暂存新增资源，等待审核。', '已修改 main.tex。',
    '已更新正文中对 `cover.pdf` 的引用。', 'The file will be replaced after approval.']) {
    assert.deepEqual(assessExecutionClaims(text, evidence).issues, [], text);
  }
});
