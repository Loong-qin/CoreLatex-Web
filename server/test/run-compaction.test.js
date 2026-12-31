import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { retainVisibleReadPermissions } from '../src/services/agent/readContext.js';
import { createRunContextCompactor, REPLAYED_CONTEXT_MESSAGE, retainContextForRetry,
  RUN_CONTEXT_ANCHOR, shortenOversizedToolResults } from '../src/services/agent/runCompaction.js';
import { estimateRequestContext } from '../src/services/agent/tokenEstimation.js';

function toolBatch(id, text, name = 'read_file') {
  return [
    { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: {} }] },
    { role: 'toolResult', toolName: name, toolCallId: id, content: [{ type: 'text', text }] },
  ];
}

const estimate = messages => {
  const rawTokens = estimateRequestContext({ messages }).usedTokens;
  return { rawTokens, usedTokens: rawTokens };
};

function compactor(inputBudget, summarize) {
  const saved = [], completed = [], failures = [];
  const compact = createRunContextCompactor({ inputBudget, summarize, checkActive() {}, onStart() {},
    save: summary => saved.push(summary), onCompacted: (_, kind, usage) => completed.push({ kind, ...usage }),
    onFailure: error => failures.push(error) });
  return { compact, saved, completed, failures };
}

test('at the input threshold old complete tool groups become a rolling summary', async () => {
  const task = { role: 'user', content: 'Complete the draft', [RUN_CONTEXT_ANCHOR]: 'task' };
  const old = toolBatch('old', 'first tool evidence '.repeat(1000));
  const latest = toolBatch('latest', 'latest full result '.repeat(1000));
  const answer = toolBatch('answer', 'Keep this exact answer', 'ask_user');
  const steering = { role: 'user', [RUN_CONTEXT_ANCHOR]: true, content: 'Keep this exact steering message' };
  const messages = [task, ...old, ...answer, steering, ...latest];
  const before = estimate(messages);
  const summaries = [];
  const { compact, saved, completed } = compactor(before.usedTokens, params => {
    summaries.push(params);
    return summaries.length === 1 ? 'First tool evidence.' : 'First and latest tool evidence.';
  });

  assert.equal(await compact(messages, estimate, before), true);
  assert.deepEqual(summaries[0].messages, old);
  assert.deepEqual(saved, ['First tool evidence.']);
  assert.equal(completed[0].beforeTokens, before.usedTokens);
  assert.ok(completed[0].afterTokens < before.usedTokens);
  assert.deepEqual(messages.slice(2), [...answer, steering, ...latest]);
  assert.deepEqual(retainContextForRetry(messages, task), messages);

  const lastBatch = toolBatch('third', 'new tool evidence '.repeat(1500));
  messages.push(...lastBatch);
  assert.equal(await compact(messages, estimate, estimate(messages)), true);
  assert.equal(summaries[1].priorSummary, saved[0]);
  assert.deepEqual(summaries[1].messages, latest);
  assert.deepEqual(messages.slice(-2), lastBatch);
  const summariesInContext = messages.filter(m => m.content?.[0]?.text?.includes('【本轮工作摘要】'));
  assert.equal(summariesInContext.length, 1);
  assert.equal(summariesInContext[0].role, 'assistant');
});

test('older replay is compressed for this request without saving it as new work', async () => {
  const old = { role: 'user', content: 'an earlier answer '.repeat(1500), [REPLAYED_CONTEXT_MESSAGE]: true };
  const task = { role: 'user', content: 'Carry on', [RUN_CONTEXT_ANCHOR]: 'task', [REPLAYED_CONTEXT_MESSAGE]: true };
  const messages = [old, task];
  const before = estimate(messages);
  const { compact, saved, completed } = compactor(before.usedTokens, params => {
    assert.deepEqual(params.messages, [old]);
    return 'Earlier established facts.';
  });
  assert.equal(await compact(messages, estimate, before), true);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0][RUN_CONTEXT_ANCHOR], 'history');
  assert.equal(messages[1].role, 'assistant');
  assert.match(messages[1].content[0].text, /较早对话摘要/);
  assert.equal(messages[2], task);
  assert.deepEqual(saved, []);
  assert.equal(completed[0].kind, 'history');
});

test('losing provider calibration cannot make a longer summary look smaller', async () => {
  const old = toolBatch('old', 'file text '.repeat(200));
  const latest = toolBatch('latest', 'short result');
  const messages = [...old, ...latest];
  const calibratedEstimate = list => {
    const { rawTokens } = estimate(list);
    return { rawTokens, usedTokens: rawTokens + (list.includes(old[1]) ? 5000 : 0) };
  };
  let calls = 0;
  const { compact, saved, failures } = compactor(1000, () => {
    calls++;
    return 'longer summary '.repeat(400);
  });
  assert.equal(await compact(messages, calibratedEstimate, calibratedEstimate(messages)), true);
  assert.equal(await compact(messages, calibratedEstimate, calibratedEstimate(messages)), false);
  assert.deepEqual(messages, [...old, ...latest]);
  assert.deepEqual(saved, []);
  assert.equal(calls, 1);
  assert.match(failures[0].message, /未能缩小请求/);
});

test('an oversized current tool batch stays paired and shortened reads cannot authorize edits', () => {
  const original = 'FILE_START' + '甲'.repeat(20_000) + 'FILE_END';
  const [call, result] = toolBatch('oversized', original);
  result.details = { readVersion: { path: 'paper.tex', view: 'effective', startOffset: 0, endOffset: original.length,
    contentHash: 'source-hash', resultHash: createHash('sha256').update(original).digest('hex') } };
  const [ask, answer] = toolBatch('answer', 'user answer '.repeat(500), 'ask_user');
  const messages = [ask, answer, call, result];
  const hardInputBudget = 4000;
  const shorter = shortenOversizedToolResults(messages, hardInputBudget, estimate(messages), estimate);
  assert.ok(estimate(shorter).usedTokens <= hardInputBudget);
  assert.equal(shorter[1], answer);
  assert.equal(shorter[2], call);
  assert.equal(shorter[3].toolCallId, call.content[0].id);
  assert.match(shorter[3].content[0].text, /^FILE_START[\s\S]+FILE_END$/);
  assert.equal(result.content[0].text, original);

  const ctx = { fileReads: new Map([['effective:paper.tex', { hash: 'source-hash', ranges: [[0, original.length]] }]]),
    reads: new Map([['paper.tex', 'source-hash']]) };
  assert.deepEqual(retainVisibleReadPermissions(ctx, shorter), ['paper.tex']);
  assert.equal(ctx.fileReads.size, 0);
  assert.equal(ctx.reads.size, 0);
});

test('shortenOversizedToolResults condenses older tool results first so the latest full read_file keeps edit permissions', () => {
  const olderBody = 'OLD_LOG_LINE '.repeat(2500);
  const freshFile = 'FRESH_START\n' + 'body line\n'.repeat(300) + 'FRESH_END';
  const [oldCall, oldResult] = toolBatch('old-log', olderBody, 'run_in_workspace');
  const [readCall, readResult] = toolBatch('fresh-read', freshFile, 'read_file');
  readResult.details = {
    readVersion: {
      path: 'paper.tex',
      view: 'effective',
      startOffset: 0,
      endOffset: freshFile.length,
      contentHash: 'fresh-hash',
      resultHash: createHash('sha256').update(freshFile).digest('hex'),
    },
  };
  const messages = [oldCall, oldResult, readCall, readResult];
  const fullEstimate = estimate(messages);
  const olderCondensedOnly = [oldCall, { ...oldResult, content: [{ type: 'text', text: olderBody.slice(0, 4000) + '\n…\n' + olderBody.slice(-1000) }] }, readCall, readResult];
  const hardInputBudget = estimate(olderCondensedOnly).usedTokens + 100;
  assert.ok(fullEstimate.usedTokens > hardInputBudget);

  const shorter = shortenOversizedToolResults(messages, hardInputBudget, fullEstimate, estimate);
  assert.ok(shorter);
  assert.ok(estimate(shorter).usedTokens <= hardInputBudget);
  assert.notEqual(shorter[1].content[0].text, olderBody, 'older tool output should be condensed');
  assert.equal(shorter[3].content[0].text, freshFile, 'latest read_file must stay verbatim');

  const ctx = {
    fileReads: new Map([['effective:paper.tex', { hash: 'fresh-hash', ranges: [[0, freshFile.length]], size: freshFile.length }]]),
    reads: new Map([['paper.tex', 'fresh-hash']]),
  };
  assert.deepEqual(retainVisibleReadPermissions(ctx, shorter), []);
  assert.deepEqual(ctx.fileReads.get('effective:paper.tex').ranges, [[0, freshFile.length]]);
});
