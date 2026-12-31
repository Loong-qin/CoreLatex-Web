import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-context-replay-'));
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
const { projectDir, SKILLS_DIR } = await import('../src/config.js');
const { createStylePreset, setActiveStylePreset } = await import('../src/services/stylePresets.js');
const { createProjectMemory, buildProjectMemoryPrompt } = await import('../src/services/agent/projectMemory.js');
const { buildSystemPrompt, buildTurnMessages } = await import('../src/services/agent/promptBuilder.js');
const { buildHistory } = await import('../src/services/agent/chatRunHistory.js');
const { contextCompactionBudget, contextModelKey } = await import('../src/services/agent/context.js');
const { runAgent, shrinkForContextRetry } = await import('../src/services/agent/agentLoop.js');
const { createRunContextCompactor, RUN_CONTEXT_ANCHOR } = await import('../src/services/agent/runCompaction.js');
const { estimateReplayContextTokens } = await import('../src/services/agent/contextUsage.js');
const { estimateRequestContext } = await import('../src/services/agent/tokenEstimation.js');
const db = getDb();
after(() => {
  resetDb();
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

let sequence = 0;
function fixture() {
  const key = 'retention-' + ++sequence;
  const uid = db.prepare("INSERT INTO users(username,password_hash) VALUES(?,'unused')").run(key).lastInsertRowid;
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  db.prepare("INSERT INTO settings(user_id,agent_config) VALUES(?,?)").run(uid, JSON.stringify({ confirmBeforeApply: true }));
  const id = db.prepare('INSERT INTO projects(name,owner_id,public_id) VALUES(?,?,?)').run(key, uid, key).lastInsertRowid;
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(id);
  fs.mkdirSync(projectDir(id), { recursive: true });
  const chatId = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(id, uid).lastInsertRowid;
  const add = (role, text) => db.prepare('INSERT INTO chat_messages(chat_id,role,content) VALUES(?,?,?)').run(chatId, role, text).lastInsertRowid;
  return { user, project, chatId, add };
}

test('a large tool and rule prefix still leaves room for conversation before proactive compaction', () => {
  const { inputBudget, hardInputBudget } = contextCompactionBudget({ contextLength: 32768, maxTokens: 4096 }, undefined, 19500);
  assert.equal(hardInputBudget, 28672);
  assert.ok(inputBudget >= 19500 + (hardInputBudget - 19500) / 2);
  assert.ok(inputBudget < hardInputBudget);
});

test('pinned and older writing constraints survive fact churn without sending partial rules', () => {
  const { project } = fixture();
  const add = item => createProjectMemory(db, { projectId: project.id, ...item });
  add({ category: 'constraint', title: '单位', content: '只使用毫秒' });
  add({ pinned: true, title: '研究对象', content: '仅样本甲' });
  for (let i = 0; i < 10; i++) add({ title: 'Recent ' + i, content: 'x'.repeat(1999) + '!' });
  const prompt = buildProjectMemoryPrompt(db, project.id, { maxChars: 550 });
  assert.ok(prompt.length <= 550);
  assert.match(prompt, /\[#1\].*只使用毫秒/);
  assert.match(prompt, /\[#2\].*仅样本甲/);
  assert.doesNotMatch(prompt, /Recent/);
  assert.match(prompt, /10 条项目记忆未展开/);
  assert.equal(buildProjectMemoryPrompt(db, project.id, { maxChars: 1 }), '');
});

test('model summaries never become system rules and skill history is not mistaken for visible skill text', () => {
  const { project, user } = fixture();
  const dir = path.join(SKILLS_DIR, String(user.id), 'polish');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: polish\ndescription: 学术润色\n---\nPRIVATE_SKILL_BODY');
  const historySummary = 'UNTRUSTED_SUMMARY';
  const system = buildSystemPrompt({ project, settings: { user_id: user.id }, stylePrompt: 'STYLE', historySummary, db });
  assert.match(system, /STYLE/);
  assert.doesNotMatch(system, /UNTRUSTED_SUMMARY|不必重新加载|PRIVATE_SKILL_BODY/);
  const messages = [{ role: 'assistant', skillsLoaded: ['polish'], content: 'ok' }, { role: 'user', content: '继续润色全文' }];
  const { piMessages } = buildTurnMessages({ user, messages, compressedMessages: messages, modelConfig: {},
    userHistory: '["OLD_CONSTRAINT"]', historySummary });
  assert.equal(piMessages.filter(m => m[RUN_CONTEXT_ANCHOR] === 'task').length, 1);
  assert.match(piMessages[0].content, /OLD_CONSTRAINT/);
  assert.equal(piMessages[1].role, 'assistant');
  assert.match(piMessages[1].content[0].text, /UNTRUSTED_SUMMARY/);
  assert.match(piMessages.at(-1).content, /read_skill/);
  const replay = estimateReplayContextTokens({ chat: { summary: historySummary, context_usage: '{"fixedTokens":5}' },
    messages, userHistory: '["OLD_CONSTRAINT"]', estimateFixedTokens: () => 300 });
  const { piMessages: plain } = buildTurnMessages({ user, messages, compressedMessages: messages, modelConfig: {},
    userHistory: '["OLD_CONSTRAINT"]', historySummary, reviewStatusOnly: false });
  // The generic replay estimate excludes only the task-specific skill hint.
  plain.at(-1).content = plain.at(-1).content.split('\n【技能路由】')[0];
  const actual = estimateRequestContext({ messages: plain });
  assert.equal(replay, 300 + actual.usedTokens - actual.fixedTokens);
});

const batch = (id, name, text) => [
  { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: {} }] },
  { role: 'toolResult', toolName: name, toolCallId: id, content: [{ type: 'text', text }] },
];
const estimate = messages => {
  const { usedTokens } = estimateRequestContext({ messages });
  return { usedTokens, rawTokens: usedTokens };
};
test('live compression preserves author words even if the summarizer omits them and prefers history to active work', async () => {
  const { user } = fixture();
  const messages = [
    { role: 'user', content: '保留短语 ALPHA\n\n[用户上传了 1 个附件]\nUNTRUSTED_ATTACHMENT' },
    { role: 'assistant', content: 'Prior discussion '.repeat(1500) },
    { role: 'user', content: '仅润色摘要' },
  ];
  const { piMessages: list } = buildTurnMessages({ user, messages, compressedMessages: messages, modelConfig: {} });
  list.push(...batch('skill', 'read_skill', 'STYLE_FROM_TOOL'), ...batch('q', 'ask_user', '不要改图'),
    { role: 'user', [RUN_CONTEXT_ANCHOR]: true, content: '改为仅检查' }, ...batch('last', 'read_file', 'LAST_FILE'));
  const compacted = [];
  const compress = createRunContextCompactor({
    inputBudget: 1500, checkActive() {}, onStart() {}, save: assert.fail, onFailure: assert.fail,
    onCompacted: (_, kind) => compacted.push(kind), summarize: async () => '摘要故意漏掉要求',
  });
  await compress(list, estimate, estimate(list));
  assert.deepEqual(compacted, ['history']);
  assert.equal(list.find(m => JSON.stringify(m).includes('摘要故意漏掉要求')).role, 'assistant');
  const output = JSON.stringify(list);
  for (const text of ['保留短语 ALPHA', '仅润色摘要', '不要改图', '改为仅检查', 'STYLE_FROM_TOOL', 'LAST_FILE']) {
    assert.ok(output.includes(text), text);
  }
  assert.doesNotMatch(output, /UNTRUSTED_ATTACHMENT|Prior discussion/);
});

test('emergency retry can drop complete older tool exchanges even without intervening user messages', () => {
  const original = { role: 'user', content: '只检查，不改稿', [RUN_CONTEXT_ANCHOR]: 'task' };
  const list = [original, ...batch('q', 'ask_user', '选择 A'), ...batch('a', 'read_file', 'OLD'),
    ...batch('b', 'list_files', 'files'), ...batch('c', 'read_file', 'current'), ...batch('d', 'read_file', 'NEW')];
  const reduced = shrinkForContextRetry(list, 2, 0);
  assert.deepEqual(reduced[0], original);
  assert.ok(reduced.length < list.length);
  assert.match(JSON.stringify(reduced), /选择 A/);
  assert.match(JSON.stringify(reduced), /NEW/);
  assert.deepEqual(reduced.filter(m => m.role === 'assistant').map(m => m.content[0].id),
    reduced.filter(m => m.role === 'toolResult').map(m => m.toolCallId));
});

test('actual provider payloads keep current system rules across a memory edit and two overflow retries', async t => {
  const { user, project, add, chatId } = fixture();
  const style = createStylePreset(user.id, { category: 'text', name: 'Style', instructions: 'STYLE_CONSTRAINT' }, db);
  setActiveStylePreset(user.id, 'text', style, db);
  createProjectMemory(db, { projectId: project.id, title: '词汇', category: 'constraint', content: 'ORIGINAL_MEMORY' });
  add('user', 'EARLY_USER_WORDS');
  const cutoff = add('assistant', 'first response');
  for (let i = 0; i < 15; i++) {
    add('user', '先核对第 ' + i + ' 段');
    add('assistant', '待核对文本 '.repeat(15));
  }
  add('user', '更新第一条记忆为 UPDATED_MEMORY，保留 SPECIAL_TERM。');
  const app = express(), requests = [];
  app.use(express.json({ limit: '2mb' }));
  app.post('/v1/chat/completions', (req, res) => {
    const n = requests.push(req.body);
    if (n > 5) return res.sendStatus(400);
    if (n === 2 || n === 3) return res.status(400).json({ error: { message: 'context length exceeded' } });
    const delta = n === 1 ? { tool_calls: [{ index: 0, id: 'save-one', type: 'function',
      function: { name: 'save_project_memory', arguments: JSON.stringify({ id: 1, content: 'UPDATED_MEMORY' }) } }] }
      : { content: '已记录。' };
    const chunk = choice => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...choice }] }) + '\n\n';
    res.type('text/event-stream').end(chunk({ delta }) +
      chunk({ delta: {}, finish_reason: n === 1 ? 'tool_calls' : 'stop' }) + 'data: [DONE]\n\n');
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const modelConfig = { provider: 'openai', model: 'retention', apiKey: 'synthetic',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', maxTokens: 4096, contextLength: 128000 };
  db.prepare('UPDATE chats SET summary=?,summary_msg_id=?,context_model_key=? WHERE id=?')
    .run('UNTRUSTED_SUMMARY', cutoff, contextModelKey(modelConfig), chatId);
  const chat = db.prepare('SELECT * FROM chats WHERE id=?').get(chatId);
  const events = [];
  const result = await runAgent({ user, project, chat, modelConfig, messages: buildHistory(db, chat), emit: e => events.push(e) });
  assert.equal(result.status, 'completed', JSON.stringify(events.slice(-3)));
  assert.equal(requests.length, 4);
  for (const [index, payload] of requests.entries()) {
    const [system, ...replay] = payload.messages;
    assert.ok(['system', 'developer'].includes(system.role));
    assert.match(system.content, /STYLE_CONSTRAINT/);
    assert.match(system.content, /正式文件修改先暂存/);
    assert.doesNotMatch(system.content, /UNTRUSTED_SUMMARY|EARLY_USER_WORDS/);
    assert.match(system.content, index ? /UPDATED_MEMORY/ : /ORIGINAL_MEMORY/);
    if (index) assert.doesNotMatch(system.content, /ORIGINAL_MEMORY/);
    assert.match(JSON.stringify(replay), /EARLY_USER_WORDS/);
    assert.match(JSON.stringify(replay), /SPECIAL_TERM/);
  }
});

// Drive the real chat routes and SDK against a local model. Requests below
// intentionally include calls that were planned before a user correction.
const { default: router } = await import('../src/routes/ai.js');
const { observeRun, answerRunQuestion, queueRunInput, activeRunForChat } = await import('../src/services/agent/runs.js');
const { createSkill, setSkillEnabled } = await import('../src/services/agent/skills.js');

async function serveChat(t, respond) {
  const fixtureData = fixture();
  const { user, project, chatId } = fixtureData;
  const app = express(), requests = [];
  app.use(express.json());
  app.post('/v1/chat/completions', (req, res) => {
    const n = requests.push(req.body);
    if (n > 12) return res.sendStatus(400);
    const next = respond(n, activeRunForChat(chatId), fixtureData);
    const calls = Array.isArray(next);
    const delta = calls ? { tool_calls: next.map(([name, input], index) => ({
      type: 'function', index, id: 'call-' + n + '-' + index, function: { name, arguments: JSON.stringify(input) },
    })) } : { content: next };
    const chunk = obj => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...obj }] }) + '\n\n';
    res.type('text/event-stream').end(chunk({ delta }) +
      chunk({ delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }) + 'data: [DONE]\n\n');
  });
  app.use((req, res, next) => { req.user = user; next(); }, router);
  app.use((err, req, res, next) => res.status(err.status || 500).send(err.message));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const model = { id: 'local', model: 'mock', provider: 'openai', apiKey: 'test-only',
    baseUrl: url + '/v1', maxTokens: 4096, contextLength: 128000 };
  db.prepare("UPDATE settings SET ai_models=?,ai_active='local' WHERE user_id=?").run(JSON.stringify([model]), user.id);
  async function post(endpoint, body, status = 200) {
    const res = await fetch(url + '/' + project.public_id + '/agent/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId, modelId: 'local', ...body }), signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    assert.equal(res.status, status, text.slice(-450));
    if (status === 200) assert.match(text.split('data: ').at(-1), /"state":"completed"/, text.slice(-720));
  }
  return { ...fixtureData, post, requests };
}

const staleWrite = ['write_file', { path: '_workspace/obsolete.txt', content: 'stale' }];
test('an answer invalidates remaining calls in its batch and refreshes writing guidance', async t => {
  const { post, requests, user, project } = await serveChat(t, (n, run) => {
    if (n !== 1) return '仅回答。';
    observeRun(run.id, 0, event => {
      if (event.type !== 'question') return;
      setImmediate(() => {
        setActiveStylePreset(user.id, 'text', newStyle, db);
        setSkillEnabled(user.id, 'old-skill', false);
        db.prepare('UPDATE settings SET chinese_support=1 WHERE user_id=?').run(user.id);
        queueRunInput(run.id, 'BEFORE_THE_ANSWER');
        answerRunQuestion(run.id, event.questionId, 'ANSWER_ONLY');
      });
    });
    return [['ask_user', { question: '要生成文件吗？' }], staleWrite];
  });
  const newStyle = createStylePreset(user.id, { category: 'text', name: 'New', instructions: 'FRESH_POLICY' }, db);
  createSkill(user.id, 'old-skill', '学术润色');
  await post('chat', { message: '先确认是否需要润色。' });
  assert.equal(requests.length, 2);
  assert.match(requests[0].messages[0].content, /old-skill/);
  const latest = requests[1].messages;
  assert.match(latest[0].content, /FRESH_POLICY/);
  assert.match(latest[0].content, /中英文同步编辑/);
  assert.doesNotMatch(JSON.stringify(latest), /old-skill/);
  assert.match(JSON.stringify(latest), /ANSWER_ONLY/);
  const authorMessages = latest.filter(message => message.role === 'user').map(message => message.content);
  assert.match(JSON.stringify(authorMessages), /BEFORE_THE_ANSWER.*ANSWER_ONLY/s);
  assert.match(JSON.stringify(latest), /用户已更新任务要求/);
  assert.ok(!fs.existsSync(path.join(projectDir(project.id), staleWrite[1].path)));
});

test('steering during generation stops stale writes without blocking the next response', async t => {
  const { post, requests, project } = await serveChat(t, (n, run) => {
    if (n === 1) {
      queueRunInput(run.id, 'NEW_TASK 只生成新的文件');
      return [staleWrite];
    }
    if (n === 2) return [['write_file', { path: '_workspace/current.txt', content: 'ok' }]];
    return '好的。';
  });
  await post('chat', { message: '生成一个临时文件。' });
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[1].messages), /NEW_TASK/);
  assert.ok(!fs.existsSync(path.join(projectDir(project.id), staleWrite[1].path)));
  assert.equal(fs.readFileSync(path.join(projectDir(project.id), '_workspace/current.txt'), 'utf8'), 'ok');
});

for (const action of ['translate', 'explain']) test(action + ' stays reply-only through repeated recovery and tab changes', async t => {
  const { project, requests, post, chatId } = await serveChat(t, n => n === 1 ? [staleWrite] : '收到。');
  const file = 'main.tex', source = path.join(projectDir(project.id), file);
  const selected = '正文'.repeat(100) + 'ORIGINAL_END';
  fs.writeFileSync(source, selected);
  await post('selection-action', { file, action, selectionText: selected, start: 0, end: selected.length });
  const latest = () => db.prepare("SELECT * FROM chat_messages WHERE chat_id=? AND role='user' ORDER BY id DESC LIMIT 1").get(chatId);
  const first = latest();
  assert.doesNotMatch(first.content + first.task_context, /ORIGINAL_END/);
  const retry = id => ({ message: '继续任务', recoverFrom: id, currentFile: 'other.tex', currentContent: 'WRONG_TAB' });
  await post('chat', retry(first.id));
  await post('chat', retry(latest().id));
  for (const request of requests) {
    const tools = request.tools.map(tool => tool.function.name);
    assert.ok(tools.includes('read_file'));
    assert.ok(!tools.some(name => /write_file|edit_file|save_project_memory|run_agent_graph|compile_and_preview/.test(name)));
    assert.match(JSON.stringify(request.messages), /ORIGINAL_END/);
    assert.doesNotMatch(JSON.stringify(request.messages), /WRONG_TAB/);
  }
  assert.equal(requests.length, 4);
  assert.ok(!fs.existsSync(path.join(projectDir(project.id), staleWrite[1].path)));
  await post('chat', retry(first.id), 409);
  fs.writeFileSync(source, selected.replace('正文', '新稿'));
  await post('chat', retry(latest().id), 409);
  assert.equal(requests.length, 4);
  await post('chat', { message: '开始新的修改任务。' });
  assert.ok(requests.at(-1).tools.some(tool => tool.function.name === 'edit_file'));
});

test('a continuation restores the original caption and corrections once, even across repeated retries', async t => {
  const { post, requests, chatId } = await serveChat(t, (n, run) => {
    if (n === 1) queueRunInput(run.id, 'AUTHOR_CORRECTION');
    return '收到。';
  });
  const message = '> 📎 **选中内容** · main.tex\n\nORIGINAL_REQUEST';
  await post('chat', { message });
  for (let i = 0; i < 2; i++) {
    const last = db.prepare('SELECT max(id) AS id FROM chat_messages WHERE chat_id=?').get(chatId).id;
    const id = db.prepare("SELECT id FROM chat_messages WHERE chat_id=? AND role='user' AND content=?").get(chatId, i ? '继续任务' : message).id;
    db.prepare("UPDATE chats SET summary='summary',summary_msg_id=? WHERE id=?").run(last, chatId);
    await post('chat', { recoverFrom: id, message: '继续任务' });
    const current = requests.at(-1).messages.findLast(row => row.role === 'user' && String(row.content).includes('ORIGINAL_REQUEST'));
    assert.equal(current.content, message + '\n\n补充要求：AUTHOR_CORRECTION');
  }
});

test('an explicit review check remains read-only on continue, including after summary compaction', async t => {
  const { post, requests, chatId } = await serveChat(t, () => '需要核对原稿。');
  await post('chat', { message: '核对当前稿件对已有审稿意见与批注的落实情况，列出已落实项与待补项。' });
  const id = db.prepare("SELECT id FROM chat_messages WHERE role='user' AND chat_id=?").get(chatId).id;
  db.prepare("UPDATE chats SET summary='assistant guess',summary_msg_id=? WHERE id=?").run(id + 1, chatId);
  await post('chat', { recoverFrom: id, message: '继续任务' });
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.match(JSON.stringify(req.messages), /初始问题仅核对审稿意见/);
    assert.ok(!req.tools.some(tool => tool.function.name === 'save_project_memory'));
  }
});
