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
