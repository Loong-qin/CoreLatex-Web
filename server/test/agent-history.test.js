import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AssistantMessageEventStream, getApiProvider } from '@mariozechner/pi-ai';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-history-'));
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
const { buildHistory, historyPrefixLength, readChatRunHistory, selectUserHistory, selectUserRequirements } =
  await import('../src/services/agent/chatRunHistory.js');
const { compressHistoryIfNeeded, contextCompactionBudget, prepareModelContext, summarizeRunContext } =
  await import('../src/services/agent/context.js');
const { REPLAYED_CONTEXT_MESSAGE } = await import('../src/services/agent/runCompaction.js');
const { estimateContextText, estimateRequestContext } = await import('../src/services/agent/tokenEstimation.js');
const db = getDb();
after(() => {
  resetDb();
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const modelConfig = { provider: 'openai', model: 'local-test', contextLength: 32768, maxTokens: 1024 };
const owner = db.prepare("INSERT INTO users(username,password_hash) VALUES('history','unused')").run().lastInsertRowid;
const project = db.prepare("INSERT INTO projects(name,owner_id) VALUES('history',?)").run(owner).lastInsertRowid;

function fixture() {
  const id = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project, owner).lastInsertRowid;
  const chat = () => db.prepare('SELECT * FROM chats WHERE id=?').get(id);
  const add = (role, content) => db.prepare('INSERT INTO chat_messages(chat_id,role,content) VALUES(?,?,?)')
    .run(id, role, content).lastInsertRowid;
  function run(messageId, events, state = 'completed') {
    const runId = 'test-' + messageId;
    db.prepare('INSERT INTO agent_runs(id,project_id,chat_id,user_id,state,message_id) VALUES(?,?,?,?,?,?)')
      .run(runId, project, id, owner, state, messageId);
    const write = db.prepare('INSERT INTO agent_run_events(run_id,seq,event) VALUES(?,?,?)');
    events.forEach((event, i) => write.run(runId, i + 1, JSON.stringify(event)));
  }
  const args = () => ({ db, chat: chat(), messages: buildHistory(db, chat()), modelConfig });
  return { id, chat, add, run, args };
}

function provider(t, respond) {
  const requests = [];
  function request(_model, context, options) {
    const text = context.messages[0].content[0].text;
    requests.push({ context, text, options });
    const { output = '概括完成', stopReason = 'stop' } = respond?.(requests.length) || {};
    const stream = new AssistantMessageEventStream();
    stream.push({ type: 'done', reason: stopReason, message: { role: 'assistant', stopReason,
      content: [{ type: 'text', text: output }] } });
    return stream;
  }
  for (const api of ['openai-completions', 'corelatex-openai-reasoning']) {
    t.mock.method(getApiProvider(api), 'streamSimple', request);
  }
  return requests;
}

test('bounded user excerpts keep complete opening and latest requests, never quoted files or model replies', () => {
  const rows = [
    { role: 'user', id: 1, content: '保持公式。\n\n[用户上传了 1 个附件]\nFILE' },
    { role: 'assistant', id: 2, content: 'assistant' },
    { role: 'user', id: 3, content: '继续' },
    { role: 'user', id: 4, content: '保留\n原选区文本（来自文件 a.tex）：\nFILE' },
    { role: 'user', id: 5, content: '继续\n当时的批注与讨论（节选）\nREVIEW' },
    { role: 'user', id: 6, content: '长消息'.repeat(2000) },
    { role: 'user', id: 7, content: [{ type: 'text', text: '仅检查🌲\n[用户选中的内容]\nSNAPSHOT\n[选中内容结束]' },
      { type: 'image', data: 'IMAGE' }] },
  ];
  const budget = estimateContextText(JSON.stringify(['保持公式。', '仅检查🌲']));
  const result = selectUserHistory(rows, { maxTokens: budget });
  assert.deepEqual(JSON.parse(result), ['保持公式。', '仅检查🌲']);
  assert.ok(estimateContextText(result) <= budget);
  assert.deepEqual(selectUserRequirements(rows).map(r => r.sourceMessageId), [1, 4, 5, 7]);
  assert.deepEqual(JSON.parse(selectUserHistory(rows)), ['保持公式。', '保留', '继续', '仅检查🌲']);
  assert.equal(selectUserHistory(rows, { maxTokens: 0 }), '');
});

test('manual compaction keeps the last whole exchange and rebuilds original answers after a second summary and model switch', async t => {
  const requests = provider(t, i => ({ output: '遗漏原始约束的摘要' + i }));
  const { add, run, chat, args } = fixture();
  const other = fixture();
  other.add('user', '其他会话');
  add('user', '不改图表。\n\n[用户上传了 1 个附件]\nATTACHMENT');
  const a = add('assistant', '此前进展'.repeat(100));
  const input = add('user', '保留符号 A。');
  const answer = add('user', '[回答] 模型提问一\n模型提问二\n仅第一章');
  run(a, [
    { type: 'input', inputId: 1, chatMessageId: input, message: '保留符号 A。' },
    { type: 'input_consumed', inputIds: [1] },
    { type: 'question', questionId: 'q', question: '模型提问一\n模型提问二' },
    { type: 'answer', questionId: 'q', chatMessageId: answer, answer: '仅第一章' },
  ]);
  const latest = add('user', '只检查第二章。');
  const b = add('assistant', '第二章检查记录'.repeat(90));
  const lastInput = add('user', '继续保留符号 A。');
  run(b, [{ type: 'input', inputId: 2, chatMessageId: lastInput, message: '继续保留符号 A。' },
    { type: 'input_consumed', inputIds: [2] }]);
  const first = await compressHistoryIfNeeded({ ...args(), force: true });
  assert.equal(first.compressed, true);
  assert.equal(chat().summary_msg_id, answer);
  assert.deepEqual(first.messages.map(row => row.id), [latest, lastInput, b]);
  assert.deepEqual(args().messages, first.messages);
  assert.equal(historyPrefixLength(first.messages), 0);
  assert.match(requests[0].text, /\[Assistant\]: 模型提问一\n模型提问二/);
  assert.match(requests[0].text, /\[User\]: \[回答\] 仅第一章/);
  assert.doesNotMatch(requests[0].text, /第二章/);
  assert.deepEqual(JSON.parse(first.userHistory), ['不改图表。', '保留符号 A。', '[回答] 仅第一章']);

  const next = await prepareModelContext({ ...args(), modelConfig: { ...modelConfig, model: 'another' },
    onModelChange: assert.fail });
  assert.equal(next.modelChanged, true);
  assert.equal(next.compressed, false);
  assert.equal(next.userHistory, first.userHistory);
  assert.equal(requests.length, 1);
  add('user', '继续');
  const second = await compressHistoryIfNeeded({ ...args(), force: true });
  assert.equal(chat().summary_msg_id, lastInput);
  assert.deepEqual(JSON.parse(second.userHistory),
    ['不改图表。', '保留符号 A。', '[回答] 仅第一章', '只检查第二章。', '继续保留符号 A。']);
  assert.match(requests[1].text, /<previous-summary>\n遗漏原始约束的摘要1/);
  assert.doesNotMatch(requests[1].text, /不改图表|ATTACHMENT|其他会话/);
});

test('large windows retain a long opening instruction verbatim even if the model omits it', async t => {
  provider(t);
  const { add, args } = fixture();
  const rules = '保留公式和引文。'.repeat(225);
  add('user', rules);
  add('assistant', '此前进展'.repeat(600));
  add('user', '仅检查结论。');
  const large = { ...modelConfig, contextLength: 128000 };
  const result = await compressHistoryIfNeeded({ ...args(), modelConfig: large, force: true });
  assert.deepEqual(JSON.parse(result.userHistory), [rules]);
  assert.equal(result.historySummary, '概括完成');
});

test('automatic compaction uses replay costs for CJK and images without orphaning an assistant', async t => {
  const requests = provider(t);
  const { add, args, chat } = fixture();
  const small = { ...modelConfig, contextLength: 8192 };
  const { contextWindow, settings } = contextCompactionBudget(small);
  add('user', '保留全部引文。');
  const old = add('assistant', '中'.repeat(Math.floor((contextWindow - settings.reserveTokens - 500) / 1.5)));
  add('user', '近一轮请求');
  add('assistant', '近一轮回复');
  add('user', '当前问题');
  const baseline = await compressHistoryIfNeeded({ ...args(), modelConfig: small });
  assert.equal(baseline.compressed, false);
  const options = args();
  options.messages.at(-1).content = [{ type: 'text', text: '当前问题' }, { type: 'image', data: 'PRIVATE_IMAGE' }];
  const result = await compressHistoryIfNeeded({ ...options, modelConfig: small });
  assert.equal(chat().summary_msg_id, old);
  assert.deepEqual(result.messages, options.messages.slice(2));
  assert.doesNotMatch(requests[0].text, /近一轮|当前问题|PRIVATE_IMAGE/);
});

test('pending steering submitted before the assistant stays after it, with no unsafe numeric cutoff', () => {
  const { id, add, run, args } = fixture();
  const user = add('user', '请检查');
  const pending = add('user', '还要检查引文');
  const assistant = add('assistant', '中断');
  run(assistant, [{ type: 'input', inputId: 3, chatMessageId: pending, message: '还要检查引文' }], 'cancelled');
  db.prepare("UPDATE chats SET summary='', summary_msg_id=? WHERE id=?").run(assistant, id);
  db.prepare("UPDATE chat_messages SET run_context_summary='未完成的工作' WHERE id=?").run(assistant);
  assert.deepEqual(readChatRunHistory(db, id).map(row => row.id), [user, assistant, pending]);
  const { messages } = args();
  assert.match(messages[1].content, /未完成的工作/);
  assert.equal(historyPrefixLength(messages), 0);
  add('user', '继续');
  assert.equal(historyPrefixLength(args().messages), 0);
});

test('a larger result, cancellation or concurrent change cannot replace durable history', async t => {
  const { add, args, chat, id } = fixture();
  add('user', '作者限制');
  add('assistant', '内容'.repeat(100));
  add('user', '当前问题');
  provider(t, i => i === 1 ? { output: '变长'.repeat(200) } : {});
  const options = { ...args(), force: true };
  const result = await compressHistoryIfNeeded(options);
  assert.equal(result.compressed, false);
  assert.equal(chat().summary_msg_id, 0);
  const controller = new AbortController();
  await assert.rejects(compressHistoryIfNeeded({ ...options, signal: controller.signal,
    beforePersist: () => controller.abort() }), { name: 'AbortError' });
  assert.equal(chat().summary, '');
  await assert.rejects(compressHistoryIfNeeded({ ...options, beforePersist() {
    db.prepare("UPDATE chats SET summary='其他任务已保存' WHERE id=?").run(id);
  } }), /会话历史已变化/);
  assert.equal(chat().summary, '其他任务已保存');
});

test('a failed batch preserves the old checkpoint and treats oversized prior summaries as assistant data', async t => {
  const { id, add, chat, args } = fixture();
  add('user', '只检查');
  const old = add('assistant', '旧进展');
  add('user', '当前用户请求');
  const saved = '历史摘要'.repeat(500);
  db.prepare('UPDATE chats SET summary=?,summary_msg_id=? WHERE id=?').run(saved, old, id);
  const requests = provider(t, i => i === 2 ? { stopReason: 'length' } : {});
  await assert.rejects(prepareModelContext({ ...args(), modelConfig: { ...modelConfig, contextLength: 2048 } }),
    /历史记录未省略/);
  assert.equal(requests.length, 2);
  assert.match(requests[0].text, /\[Assistant\]: [\s\S]*先前保存的历史摘要/);
  for (const req of requests) {
    assert.doesNotMatch(req.text, /\[User\]|当前用户请求/);
    assert.ok(estimateRequestContext(req.context).usedTokens + req.options.maxTokens <= 2048);
  }
  assert.equal(chat().summary, saved);
  assert.equal(chat().summary_msg_id, old);
});

test('summary requests preserve provenance and retry a length-limited reasoning response without thinking', async t => {
  const requests = provider(t, i => i === 1 ? { stopReason: 'length' } : {});
  await summarizeRunContext({ modelConfig: { ...modelConfig, reasoningLevels: ['high', 'low'], reasoningEffort: 'high' },
    messages: [
      { role: 'user', [REPLAYED_CONTEXT_MESSAGE]: true, content: '用户原话' },
      { role: 'toolResult', toolName: 'read_file', content: '文件正文' },
      { role: 'user', content: '工作流程便签' },
    ] });
  assert.deepEqual(requests.map(r => r.options.reasoning), ['low', undefined]);
  assert.equal(requests[1].text, requests[0].text);
  assert.deepEqual(requests[0].text.match(/\[User\]: .+/g), ['[User]: 用户原话']);
  assert.match(requests[0].text, /\[Assistant\]: 【read_file 工具结果】\n文件正文/);
  assert.match(requests[0].text, /\[Assistant\]: 【工作流程记录】\n工作流程便签/);
});
