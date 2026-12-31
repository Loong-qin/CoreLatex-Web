import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { contextModelKey } from '../src/services/agent/context.js';
import { createContextUsageTracker, estimateReplayContextTokens, readContextUsage, saveContextUsage } from '../src/services/agent/contextUsage.js';
import { estimateRequestContext } from '../src/services/agent/tokenEstimation.js';

const modelConfig = { id: 'entry-a', providerId: 'supplier-a', provider: 'openai', model: 'test-model', contextLength: 100000 };
function fixture(t) {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE chats(id INTEGER PRIMARY KEY, summary TEXT, context_usage TEXT); INSERT INTO chats VALUES(1,'','')");
  t.after(() => db.close());
  const tracker = createContextUsageTracker(modelConfig);
  const request = { requestId: 1, owner: 'coordinator', phase: 'investigation',
    context: { systemPrompt: '系统约束', tools: [{ name: 'read_file', parameters: { path: { type: 'string' } } }],
      messages: [{ role: 'user', content: '请读取文稿' }] } };
  const read = () => readContextUsage(db.prepare('SELECT * FROM chats').get(), modelConfig);
  const save = measurement => saveContextUsage(db, { id: 'completed-run', chatId: 1 }, measurement);
  const settle = (entry, usage, usageStatus = 'reported') => tracker.onRequestSettled({ entry: { ...entry, usage, usageStatus } });
  return { db, tracker, request, read, save, settle };
}

test('context counts the full reported input, includes cached prefixes, and excludes output/reasoning', t => {
  const { tracker, request, read, save, settle } = fixture(t);
  tracker.onRequestStart(request);
  assert.equal(tracker.getMeasurement(), null);
  settle(request, { input: 200, cacheRead: 70000, cacheWrite: 5000, output: 8000 });
  assert.equal(read(), null);
  const saved = save(tracker.getMeasurement());
  assert.deepEqual(read(), saved);
  assert.deepEqual(saved, {
    runId: 'completed-run', usedTokens: 75200, maxTokens: 100000, modelId: modelConfig.id,
    modelKey: contextModelKey(modelConfig), updatedAt: saved.updatedAt, estimated: false, basis: 'request',
  });
});

test('worker and summary contexts never overwrite the main conversation', t => {
  const { tracker, request, settle } = fixture(t);
  tracker.onRequestStart(request);
  settle(request, { input: 400 });
  const ignored = [{ owner: 'reviewer' }, { phase: 'history_compaction' }, { phase: 'run_compaction' }];
  for (const [index, changed] of ignored.entries()) {
    const other = { ...request, requestId: index + 2, ...changed };
    tracker.onRequestStart(other);
    settle(other, { input: 99999, output: 5 });
    assert.equal(tracker.getMeasurement().usedTokens, 400);
  }
});

test('append-only requests carry measured input forward for compaction budgets', t => {
  const { tracker, request, settle } = fixture(t);
  const ctx = request.context;
  tracker.onRequestStart(request);
  settle(request, { input: 9031 });
  const next = structuredClone(ctx);
  next.messages.push({ role: 'toolResult', content: 'result' });
  const calibrated = 9031 + estimateRequestContext(next).usedTokens - estimateRequestContext(ctx).usedTokens;
  assert.equal(tracker.getRequestEstimate(next), calibrated);
  tracker.onRequestStart({ ...request, requestId: 2, context: next });
  assert.equal(tracker.getMeasurement(), null);
  assert.equal(tracker.getRequestEstimate(next), calibrated);
  next.messages[0].content = 'compacted prefix';
  assert.equal(tracker.getRequestEstimate(next), estimateRequestContext(next).usedTokens);
});

test('the last coordinator request must supply its own input count', t => {
  const { tracker, request, settle } = fixture(t);
  tracker.onRequestStart(request);
  settle(request, { input: 10000 });
  const outcomes = [
    { usageStatus: 'unknown', usage: null },
    { usageStatus: 'partial', usage: { input: 20000 } },
    { usageStatus: 'reported', usage: { output: 200 } },
  ];
  for (const [index, outcome] of outcomes.entries()) {
    const next = { ...request, requestId: index + 2 };
    tracker.onRequestStart(next);
    settle(request, { input: 11000 });
    settle(next, outcome.usage, outcome.usageStatus);
    assert.equal(tracker.getMeasurement(), null);
  }
  const final = { ...request, requestId: 5 };
  tracker.onRequestStart(final);
  settle(final, { input: 30000 });
  assert.equal(tracker.getMeasurement().usedTokens, 30000);
});

test('estimates include system/tool schemas and Unicode, without tokenizing image base64', () => {
  const text = estimateRequestContext({ messages: [{ content: '汉字'.repeat(100) }] }).usedTokens;
  assert.ok(text >= 300);
  const image = data => estimateRequestContext({ messages: [{ content: [{ type: 'image', data }] }] }).usedTokens;
  assert.equal(image('AA=='), image('A'.repeat(1000000)));
  const base = estimateRequestContext({ messages: [{ content: 'hello' }] }).usedTokens;
  assert.ok(estimateRequestContext({ systemPrompt: 'rules'.repeat(100), tools: [{ name: 'tool' }], messages: [{ content: 'hello' }] }).usedTokens > base);
});

test('private replay budgeting estimates the compacted history after a measured turn', t => {
  const { tracker, request, read, save, settle, db } = fixture(t);
  request.context.messages.push({ role: 'toolResult', content: 'file contents'.repeat(10000) });
  tracker.onRequestStart(request);
  settle(request, { input: 60000 });
  const measurement = save(tracker.getMeasurement());
  db.prepare('UPDATE chats SET summary=? WHERE id=1').run('保留用户约束的摘要');
  const args = { chat: db.prepare('SELECT * FROM chats').get(), messages: [{ role: 'user', content: '继续' }] };
  const replayTokens = estimateReplayContextTokens(args);
  assert.ok(replayTokens > 0 && replayTokens < measurement.usedTokens / 10);
  const storedFixed = JSON.parse(args.chat.context_usage).fixedTokens;
  assert.equal(estimateReplayContextTokens({ ...args, estimateFixedTokens: () => storedFixed + 1234 }),
    replayTokens + 1234, 'updated project rules and tools override measured overhead');
  assert.deepEqual(read(), measurement);
});

test('model, provider and window changes invalidate old measurements, while labels do not', t => {
  const { tracker, request, save, settle, db } = fixture(t);
  tracker.onRequestStart(request);
  settle(request, { input: 500 });
  save(tracker.getMeasurement());
  const chat = db.prepare('SELECT * FROM chats').get();
  for (const changed of [{ id: 'b' }, { providerId: 'another' }, { model: 'other' }, { contextLength: 200000 }]) {
    assert.equal(readContextUsage(chat, { ...modelConfig, ...changed }), null);
  }
  assert.ok(readContextUsage(chat, { ...modelConfig, name: 'renamed', apiKey: 'different' }));
  assert.equal(JSON.parse(chat.context_usage).modelKey, contextModelKey(modelConfig));
});

test('cleared, malformed, or pre-completion snapshots have no public measurement', t => {
  const { tracker, request, db, read, save, settle } = fixture(t);
  tracker.onRequestStart(request);
  settle(request, { input: 300 });
  const snapshot = save(tracker.getMeasurement());
  const legacy = { ...snapshot, runId: undefined };
  for (const value of ['', 'invalid', JSON.stringify(legacy), JSON.stringify({ ...legacy, basis: 'history', estimated: true })]) {
    db.prepare('UPDATE chats SET context_usage=? WHERE id=1').run(value);
    assert.equal(read(), null);
  }
  db.prepare('DELETE FROM chats').run();
  assert.equal(save(tracker.getMeasurement()), null);
  assert.equal(read(), null);
});
