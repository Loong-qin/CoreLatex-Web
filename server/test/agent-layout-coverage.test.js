import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestrationRuntime } from '../src/services/agent/orchestrationRuntime.js';
import { pruneContextImages } from '../src/services/agent/contextImages.js';
import { createWorkflowGraph } from '../src/services/agent/workflowGraph.js';

function batch(id, ranges) {
  return {
    role: 'toolResult', toolName: 'compile_and_preview',
    details: { compileEvidence: { status: 'succeeded', attempted: true, previewStatus: 'succeeded',
      previewId: id, overviewStarted: true, overview: { sheets: ranges.length }, totalPages: 20, previewRanges: ranges } },
    content: ranges.map(() => ({ type: 'image', data: 'a'.repeat(200_000) })),
  };
}
async function send(runtime, messages, input = ['text', 'image'], stopReason = 'stop') {
  const settle = await runtime.beginRequest({ model: { input }, context: { messages }, options: {} });
  settle({ stopReason });
}

test('keep the newest sheet batch together and retire earlier sheets on the next preview', () => {
  const a = batch('paper', [[1, 4], [5, 8], [9, 12]]);
  const b = batch('paper', [[13, 16], [17, 20]]);
  for (const budget of [384, 512]) {
    const options = { maxImages: 3, byteBudget: budget * 1024 };
    const first = pruneContextImages([a], options);
    assert.equal(first[0].content.filter(p => p.type === 'image').length, 3);
    const second = pruneContextImages([a, b], options);
    assert.ok(second[0].content.every(p => p.type === 'text'));
    assert.ok(second[1].content.every(p => p.type === 'image'));
    assert.ok(a.content.every(p => p.type === 'image'));
  }
});

test('workflow fills the first real gap, independent of grouping and without trusting old snapshots', async () => {
  const runtime = createOrchestrationRuntime();
  const graph = createWorkflowGraph({ layoutCoverage: runtime.layoutCoverage, task: '检查全文布局' });
  graph.plan({ scenario: 'diagnose', summary: '检查全文布局' });
  const check = msg => {
    graph.toolEnd('compile_and_preview', { succeeded: true, compileEvidence: msg.details.compileEvidence });
    return graph.prepareCompletion({}, { consumeCorrection: false });
  };
  const a = batch('a', [[1, 5], [6, 10]]), b = batch('a', [[13, 20]]), c = batch('a', [[10, 13]]);
  assert.match(check(a).reason, /overviewFrom:1\}/);
  await send(runtime, [a]);
  await send(runtime, [b]);
  assert.match(check(b).reason, /overviewFrom:11\}/);
  await send(runtime, [c]);
  assert.equal(check(c).ready, true);
  const details = batch('a', [[8, 8]]);
  delete details.details.compileEvidence.overview;
  assert.equal(check(details).ready, true);
  const newVersion = batch('b', [[11, 20]]);
  await send(runtime, [newVersion]);
  assert.match(check(newVersion).reason, /overviewFrom:1\}/);
});

test('only successful image-bearing model requests contribute coverage, explicit local work stays local', async () => {
  const runtime = createOrchestrationRuntime();
  const msg = batch('paper', [[1, 10], [11, 20]]);
  const proof = msg.details.compileEvidence;
  await send(runtime, [msg], ['text']);
  await send(runtime, [msg], ['image'], 'error');
  await send(runtime, [{ ...msg, content: msg.content.slice(1) }]);
  assert.match(runtime.layoutCoverage.missing(proof), /overviewFrom:1\}/);
  const detail = { ...proof, overviewStarted: false, overview: undefined };
  assert.equal(runtime.layoutCoverage.missing(detail, '检查第 1 页的版面'), '');
  assert.match(runtime.layoutCoverage.missing(detail, '检查整篇论文的版面'), /overviewFrom:1\}/);
  await send(runtime, [msg]);
  assert.equal(runtime.layoutCoverage.missing(proof), '');
  assert.ok(runtime.layoutCoverage.missing({ ...proof, previewId: 'another-worker' }));
});

function detail(id, page = 11, totalPages = 21) {
  const msg = batch(id, [[page, page]]);
  Object.assign(msg.details.compileEvidence, { totalPages, overviewStarted: false, overview: undefined });
  return msg;
}

test('a local correction requires every page of the final layout, even without layout keywords', async () => {
  const runtime = createOrchestrationRuntime();
  const graph = createWorkflowGraph({ layoutCoverage: runtime.layoutCoverage, task: '请把表格里的 417 改为 983。' });
  graph.plan({ scenario: 'edit', summary: '核对数值' });
  graph.toolEnd('read_file', { succeeded: true });
  const edits = { changedPaths: ['main.tex'], renderChangedPaths: ['main.tex'] };
  const check = async (msg, facts = edits) => {
    msg.details.compileEvidence.totalPages = 21;
    graph.toolEnd('compile_and_preview', { succeeded: true, compileEvidence: msg.details.compileEvidence });
    await send(runtime, [msg]);
    return graph.prepareCompletion(facts, { consumeCorrection: false });
  };
  const local = detail('old');
  assert.equal((await check(local, { ...edits, renderChangedPaths: [] })).ready, true, 'comments only');
  assert.match((await check(local)).reason, /overviewFrom:1\}/);
  assert.match((await check(batch('old', [[1, 10], [12, 21]]))).reason, /overviewFrom:11\}/);
  assert.equal((await check(batch('old', [[11, 11]]))).ready, true);
  assert.equal((await check(local)).ready, true, 'later detail does not reset current sheets');
  graph.toolEnd('edit_file', { succeeded: true, outcome: { changed: true, scope: 'project' }, changedPaths: edits.changedPaths });
  assert.match(graph.prepareCompletion(edits).reason, /尚未验证/);
  assert.match((await check(detail('final'))).reason, /overviewFrom:1\}/);
  const invalid = detail('final');
  invalid.details.compileEvidence.previewStatus = 'failed';
  assert.match((await check(invalid)).reason, /overviewFrom:1\}/);
  assert.equal((await check(batch('final', [[1, 16], [17, 21]]))).ready, true);
  assert.match(graph.snapshot().nodes.find(n => n.id === 'verify').detail, /21 页/);
});

test('continued progress on one PDF does not exhaust corrections, but repeated gaps do', async () => {
  const runtime = createOrchestrationRuntime();
  const graph = createWorkflowGraph({ layoutCoverage: runtime.layoutCoverage, maxCorrections: 1 });
  graph.plan({ scenario: 'answer', summary: '更新表格' });
  const check = async (first) => {
    const msg = batch('same', [[first, first + 1]]);
    graph.toolEnd('compile_and_preview', { succeeded: true, compileEvidence: msg.details.compileEvidence });
    await send(runtime, [msg]);
    return graph.prepareCompletion({ changedPaths: ['figures/data.csv'] });
  };
  for (const first of [1, 3, 5, 7, 9]) assert.equal((await check(first)).failed, false);
  assert.equal((await check(9)).limitReached, true);
});

test('single-page edits need no duplicate sheet, unavailable visual checks are disclosed', async () => {
  const runtime = createOrchestrationRuntime();
  const graph = createWorkflowGraph({ layoutCoverage: runtime.layoutCoverage });
  graph.plan({ scenario: 'answer', summary: '修改正文' });
  const local = detail('one', 1, 1);
  const check = proof => {
    graph.toolEnd('compile_and_preview', { succeeded: true, compileEvidence: proof });
    return graph.prepareCompletion({ changedPaths: ['main.tex'] });
  };
  await send(runtime, [local]);
  assert.equal(check(local.details.compileEvidence).ready, true);
  const proof = detail('many').details.compileEvidence;
  assert.match(check({ ...proof, vision: false }).layoutNotice, /不支持图像/);
  assert.match(check({ ...proof, totalPages: 0 }).layoutNotice, /未取得/);
});
