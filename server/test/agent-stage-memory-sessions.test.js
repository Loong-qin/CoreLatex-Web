import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import http from 'node:http';
import express from 'express';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-agent-v2-'));
process.env.CORELATEX_DATA_DIR = dataDir;

let dbModule, db, server, baseUrl, token, projectPublicId, projectId, userId;
let createStageEngine, createTaskGraph, createOrchestrator, createOrchestrationRuntime, collaborationPolicy;
let retainVisibleReadPermissions, buildContextPacket, pruneContextImages, executeTool, buildProjectMemoryPrompt;
let activeStylePrompt, buildPromptFileTreeLines, buildToolDisplay;
let deriveChatTitleFromMessage, sanitizeAutoChatTitle, applyAutoChatTitle, touchChat, describeRetryReason;

before(async () => {
  dbModule = await import('../src/db.js');
  db = dbModule.getDb();
  ({ createStageEngine } = await import('../src/services/agent/stageEngine.js'));
  ({ createTaskGraph } = await import('../src/services/agent/taskGraph.js'));
  ({ createOrchestrator } = await import('../src/services/agent/orchestrator.js'));
  ({ createOrchestrationRuntime } = await import('../src/services/agent/orchestrationRuntime.js'));
  ({ collaborationPolicy } = await import('../src/services/agent/orchestrationPolicy.js'));
  ({ retainVisibleReadPermissions } = await import('../src/services/agent/readContext.js'));
  ({ buildContextPacket } = await import('../src/services/agent/collaborationContext.js'));
  ({ pruneContextImages } = await import('../src/services/agent/contextImages.js'));
  ({ executeTool } = await import('../src/services/agent/tools.js'));
  ({ buildProjectMemoryPrompt } = await import('../src/services/agent/projectMemory.js'));
  ({ activeStylePrompt } = await import('../src/services/agent/manuscriptStyle.js'));
  ({ buildPromptFileTreeLines } = await import('../src/services/agent/promptBuilder.js'));
  ({ buildToolDisplay } = await import('../src/services/agent/toolDisplay.js'));
  ({ deriveChatTitleFromMessage, sanitizeAutoChatTitle, applyAutoChatTitle, touchChat } = await import('../src/services/agent/chatSessions.js'));
  ({ describeRetryReason } = await import('../src/services/agent/requestRetry.js'));
  const { signToken, requireAuth } = await import('../src/auth.js');
  const { default: aiRouter } = await import('../src/routes/ai.js');

  userId = Number(db.prepare("INSERT INTO users(username,password_hash,role) VALUES('v2-owner','unused','admin')").run().lastInsertRowid);
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  token = signToken(user);
  projectPublicId = 'v2proj000001';
  projectId = Number(db.prepare('INSERT INTO projects(name,owner_id,public_id) VALUES(?,?,?)').run('CoreAgent v2 Paper', userId, projectPublicId).lastInsertRowid);
  // Make the global keys differ from the display numbers in both APIs.
  const other = db.prepare('INSERT INTO projects(name,owner_id) VALUES(?,?)').run('Other project', userId);
  db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(other.lastInsertRowid, userId);
  db.prepare('INSERT INTO project_memories(project_id,title,content) VALUES(?,?,?)').run(other.lastInsertRowid, '其他项目', '独立编号');
  fs.mkdirSync(path.join(dataDir, 'projects', String(projectId), '_workspace'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'projects', String(projectId), 'main.tex'), '\\section{Intro}\nHello.\n');

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/projects', requireAuth, aiRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message || 'server error' }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/projects/${projectPublicId}`;
});

after(async () => {
  server?.closeAllConnections?.();
  if (server) await new Promise((resolve) => server.close(resolve));
  dbModule?.resetDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function api(method, suffix, body) {
  const res = await fetch(`${baseUrl}${suffix}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('stageEngine tracks monotonic stage transitions, waiting/resume, and terminal immutability', () => {
  const emitted = [];
  const stage = createStageEngine({ onStage: (ev) => emitted.push(ev), now: () => 1000 });
  stage.enter('preparing', '初始化');
  stage.enter('planning', '分析范围');
  stage.enter('executing', '修改 main.tex');
  stage.enter('waiting', '等待用户回答');
  assert.equal(stage.current, 'waiting');
  stage.resume('继续修改');
  assert.equal(stage.current, 'executing');
  stage.enter('verifying', '审阅与编译');
  stage.finish('completed', '完成');
  assert.equal(stage.current, 'completed');
  // Terminal stage ignores subsequent non-terminal transitions.
  assert.equal(stage.enter('executing', 'late'), null);
  assert.equal(stage.current, 'completed');
  assert.equal(emitted.at(-1).stage, 'completed');
  assert.ok(emitted.at(-1).stages.length >= 6);
});

test('multi-session CRUD, isolation, pinning, renaming and single-chat backward compatibility', async () => {
  // Default GET /chat without chatId creates/loads first session cleanly.
  const first = await api('GET', '/chat');
  assert.equal(first.status, 200);
  const firstId = first.data.chatId;
  assert.ok(firstId > 0);
  assert.equal(first.data.chat.seq, 1);
  assert.notEqual(firstId, first.data.chat.seq);
  assert.equal(first.data.chats.length, 1);

  // Create a second independent session.
  const created = await api('POST', '/chats', { title: '审稿意见回复讨论' });
  assert.equal(created.status, 201);
  const secondId = created.data.chatId;
  assert.equal(created.data.chat.seq, 2);
  assert.notEqual(secondId, firstId);
  assert.equal(created.data.chats.length, 2);

  // Rename and pin the second session.
  const patched = await api('PATCH', `/chats/${secondId}`, { title: 'Major Revision R1', pinned: true });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.chat.title, 'Major Revision R1');
  assert.equal(patched.data.chat.pinned, true);
  assert.equal(patched.data.chats[0].id, secondId);
  assert.deepEqual(patched.data.chats.map(c => c.seq), [2, 1]);

  // Insert isolated messages in each session and verify GET /chat?chatId=... isolates them.
  db.prepare("INSERT INTO chat_messages(chat_id,role,content) VALUES(?,'user','FIRST_SESSION_MSG')").run(firstId);
  db.prepare("INSERT INTO chat_messages(chat_id,role,content) VALUES(?,'user','SECOND_SESSION_MSG')").run(secondId);

  const loadFirst = await api('GET', `/chat?chatId=${firstId}`);
  const loadSecond = await api('GET', `/chat?chatId=${secondId}`);
  assert.deepEqual(loadFirst.data.messages.map((m) => m.content), ['FIRST_SESSION_MSG']);
  assert.deepEqual(loadSecond.data.messages.map((m) => m.content), ['SECOND_SESSION_MSG']);

  // Delete second session and ensure first session survives intact.
  const removed = await api('DELETE', `/chats/${secondId}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.chats.length, 1);
  assert.equal(removed.data.chats[0].id, firstId);
  const missing = await api('GET', `/chat?chatId=${secondId}`);
  assert.equal(missing.status, 404);
});

test('project structured memory REST CRUD, agent tools, upsert dedup, and prompt injection', async () => {
  const c1 = await api('POST', '/memories', {
    category: 'terminology',
    title: '模型符号约定',
    content: '统一用 \\theta 表示可学习参数，\\phi 表示固定超参。',
    pinned: true,
  });
  assert.equal(c1.status, 201);
  assert.equal(c1.data.memory.pinned, true);
  assert.equal(c1.data.memory.seq, 1);
  assert.notEqual(c1.data.memory.id, c1.data.memory.seq);

  // CoreAgent save_project_memory upsert & read_project_memory tools.
  let updatedNotified = 0;
  const ctx = {
    db,
    project: { id: projectId },
    user: { id: userId },
    onMemoryUpdated: () => { updatedNotified++; },
  };
  const saved = await executeTool('save_project_memory', {
    category: 'style',
    title: '投稿格式',
    content: 'IEEE T-PAMI 双栏模板，图表标题使用 Sentence case。',
  }, ctx);
  assert.equal(saved.action, 'created');
  assert.equal(saved.memory.id, 2);
  assert.equal(updatedNotified, 1);

  // Same category + title updates in place instead of creating duplicates.
  const upserted = await executeTool('save_project_memory', {
    category: 'style',
    title: '投稿格式',
    content: 'IEEE T-PAMI 双栏模板，图表标题使用 Sentence case，图注不超过 4 行。',
  }, ctx);
  assert.equal(upserted.action, 'updated');
  assert.equal(upserted.memory.id, saved.memory.id);
  assert.equal(upserted.previous.title, '投稿格式');

  // Updating by explicit id allows renaming title & switching category in place without duplicating!
  const renamed = await executeTool('save_project_memory', {
    id: saved.memory.id,
    category: 'constraint',
    title: '目标期刊与表格硬约束',
    content: '改投 TPAMI；表格单句表题、不加表脚注、不擅自加标注符号。',
  }, ctx);
  assert.equal(renamed.action, 'updated');
  assert.equal(renamed.memory.id, saved.memory.id);
  assert.equal(renamed.memory.category, 'constraint');
  assert.equal(renamed.memory.title, '目标期刊与表格硬约束');
  assert.equal(renamed.previous.category, 'style');

  // Updating a nonexistent id returns an explicit error instead of creating a duplicate.
  const missingId = await executeTool('save_project_memory', {
    id: 999999,
    title: '不存在条目',
    content: '不应新建',
  }, ctx);
  assert.ok(missingId.error);

  const read = await executeTool('read_project_memory', { category: 'all' }, ctx);
  assert.equal(read.count, 2);

  // Prompt rendering puts pinned items first, includes [#id] & source badges, and category headings.
  const prompt = buildProjectMemoryPrompt(db, projectId);
  assert.match(prompt, /项目级共享记忆/);
  assert.match(prompt, new RegExp(`\\[#${c1.data.memory.seq}\\] \\[置顶\\] \\*\\*模型符号约定\\*\\*（作者）`));
  assert.match(prompt, new RegExp(`\\[#${saved.memory.id}\\] \\*\\*目标期刊与表格硬约束\\*\\*（CoreAgent）`));

  // Tool display includes #id for both read and save results.
  const display = buildToolDisplay('save_project_memory', { id: saved.memory.id, title: '目标期刊与表格硬约束' }, renamed);
  assert.match(display.summary, new RegExp(`#${saved.memory.id}`));

  // REST search & delete.
  const searched = await api('GET', '/memories?q=TPAMI');
  assert.equal(searched.status, 200);
  assert.equal(searched.data.memories.length, 1);
  const match = searched.data.memories[0];
  assert.equal(match.seq, saved.memory.id);
  assert.notEqual(match.id, match.seq);
  const patched = await api('PATCH', `/memories/${match.id}`, { pinned: true });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.memory.seq, match.seq);
  assert.equal(patched.data.memory.title, renamed.memory.title);

  const deleted = await api('DELETE', `/memories/${c1.data.memory.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.count, 1);
});

test('chat history remaps only legacy memory labels without rewriting messages or current numbers', async () => {
  const { data: { chatId } } = await api('POST', '/chats', {});
  const { data: { memory } } = await api('POST', '/memories', { title: '标题 #14', content: '正文 #14' });
  assert.notEqual(memory.id, memory.seq);
  const oldSave = { name: 'save_project_memory', display: {
    kind: 'memory', version: 1, summary: `已保存项目记忆 #${memory.id}`, text: memory.content,
  } };
  const steps = [
    { type: 'tool', ...oldSave },
    { type: 'tool', name: 'read_project_memory', display: { kind: 'memory', version: 1, items: [
      { label: `#${memory.id} 标题 #14` }, { label: '#999 已移除' },
    ] } },
    { type: 'tool', name: 'save_project_memory', display: buildToolDisplay('save_project_memory', {}, {
      action: 'created', memory: { id: memory.seq },
    }) },
  ];
  const stored = JSON.stringify(steps);
  const row = db.prepare("INSERT INTO chat_messages(chat_id,role,content,steps,tool_calls) VALUES(?,'assistant',?,?,?)")
    .run(chatId, oldSave.display.summary, stored, JSON.stringify([oldSave]));
  const { data } = await api('GET', `/chat?chatId=${chatId}`);
  const [message] = data.messages;
  assert.equal(message.content, oldSave.display.summary);
  assert.equal(message.steps[0].display.text, '正文 #14');
  for (const call of [message.steps[0], message.steps[2], message.toolCalls[0]]) {
    assert.equal(call.display.summary, `已保存项目记忆 #${memory.seq}`);
  }
  assert.deepEqual(message.steps[1].display.items.map(i => i.label), [`#${memory.seq} 标题 #14`, '（旧编号 #999） 已移除']);
  assert.equal(db.prepare('SELECT steps FROM chat_messages WHERE id=?').get(row.lastInsertRowid).steps, stored);
});

test('activeStylePrompt renders native Markdown with explicit priority order, and buildPromptFileTreeLines collapses _workspace bloat', () => {
  const rendered = activeStylePrompt([
    { category: 'image', name: '插图', instructions: '- 使用新罗马字体。' },
    { category: 'table', name: '紧凑学术表格', instructions: '- 表题单句。\n- 不得增加表的脚注。' },
    { category: 'text', name: '简洁学术写作', instructions: '- 直接陈述。' },
  ]);
  assert.match(rendered, /用户本轮明确要求 > 项目级共享记忆中已确认的本项目约定 > 下方已启用的论文风格 > 已加载通用 Skill/);
  assert.ok(!rendered.includes('\\n'), 'must not JSON-escape newlines');
  assert.ok(rendered.indexOf('### 文本写作（简洁学术写作）') < rendered.indexOf('### 表格制作（紧凑学术表格）'));
  assert.ok(rendered.indexOf('### 表格制作（紧凑学术表格）') < rendered.indexOf('### 图像绘制（插图）'));
  assert.ok(rendered.includes('<style_guide category="table">\n- 表题单句。\n- 不得增加表的脚注。\n</style_guide>'));

  const nodes = [
    { name: '_workspace', path: '_workspace', type: 'dir', children: [
      { name: 'uploads', path: '_workspace/uploads', type: 'dir', children: Array.from({ length: 120 }, (_, i) => ({ name: `img-${i}.png`, path: `_workspace/uploads/img-${i}.png`, type: 'file' })) },
      { name: 'probe.tex', path: '_workspace/probe.tex', type: 'file' },
    ] },
    { name: 'sections', path: 'sections', type: 'dir', children: [
      { name: 'experiments.tex', path: 'sections/experiments.tex', type: 'file' },
    ] },
    { name: 'main.tex', path: 'main.tex', type: 'file' },
  ];
  const lines = buildPromptFileTreeLines(nodes);
  assert.equal(lines.filter((l) => l.startsWith('_workspace/')).length, 1);
  assert.match(lines[0], /共 121 个工作区文件/);
  assert.ok(lines.includes('sections/experiments.tex'));
  assert.ok(lines.includes('main.tex'));

  const hugeFormal = [{ name: 'data', path: 'data', type: 'dir', children: Array.from({ length: 25 }, (_, i) => ({ name: `f${i}.csv`, path: `data/f${i}.csv`, type: 'file' })) }];
  const capped = buildPromptFileTreeLines(hugeFormal, { maxLines: 10 });
  assert.equal(capped.length, 11);
  assert.match(capped.at(-1), /另有 16 个项目条目已省略/);
});

test('taskGraph allows superset readScope expansion on un-passed reviewer without deadlocking, and executes parallel editors directly', async () => {
  let revision = 0;
  const calls = [];
  const graph = createTaskGraph({
    getRevision: () => revision,
    executeTask: async (task) => {
      calls.push({ id: task.id, role: task.role, scope: task.readScope });
      if (task.role === 'editor') {
        return { report: { verdict: 'pass', summary: '已编辑范围', findings: [] }, proposedChanges: [{ path: task.scope[0].path }], toolCount: 1 };
      }
      return { report: { verdict: revision === 0 ? 'needs_changes' : 'pass', summary: revision === 0 ? '需同步 b.tex' : '通过', findings: [] }, toolCount: 1 };
    },
  });

  // Initial reviewer inspects only a.tex and returns needs_changes.
  assert.equal(graph.plan({ tasks: [{ taskId: 'reviewer', archetype: 'reviewer', objective: '审阅', readScope: ['a.tex'], dependsOn: [] }] }).planned, true);
  assert.equal((await graph.execute({ phase: 'review' })).ready, false);

  // Repair modifies b.tex as well: expanding readScope to ['a.tex', 'b.tex'] MUST succeed!
  revision++;
  const expanded = graph.plan({ tasks: [{ taskId: 'reviewer', archetype: 'reviewer', objective: '审阅', readScope: ['a.tex', 'b.tex'], dependsOn: [] }] });
  assert.equal(expanded.planned, true);
  assert.equal((await graph.execute({ phase: 'review' })).ready, true);

  // Shrinking readScope on an un-passed task MUST still be rejected.
  revision++;
  graph.invalidate({ includeAnalysis: true });
  const shrunk = graph.plan({ tasks: [{ taskId: 'reviewer', archetype: 'reviewer', objective: '审阅', readScope: ['a.tex'], dependsOn: [] }] });
  assert.ok(shrunk.error);

  // Unified parallel editor execution runs directly on taskGraph (no legacy multiAgentGraph).
  const orchestrator = createOrchestrator({
    policy: collaborationPolicy({ collaborationTier: 'deep' }),
    requestRuntime: createOrchestrationRuntime(),
  });
  const collab = orchestrator.enableWorkers({
    executeTask: async (task) => ({ report: { verdict: 'pass', summary: 'ok', findings: [] }, proposedChanges: [], toolCount: 1 }),
  });
  const ed = await collab.executeEditors({
    tasks: [
      { id: 'e1', task: '改节1', scope: [{ path: 's1.tex' }] },
      { id: 'e2', task: '改节2', scope: [{ path: 's2.tex' }] },
    ],
  });
  assert.equal(ed.ready, true);
  assert.equal(ed.results.length, 2);
});

test('retainVisibleReadPermissions preserves shifted edit ranges after visible edit_file and revokes when read_file is dropped', () => {
  const hash = (t) => createHash('sha256').update(t).digest('hex');
  const before = 'alpha beta gamma';
  const after = 'alpha DELTA_LONG gamma';
  const readMsg = {
    role: 'toolResult',
    toolName: 'read_file',
    content: [{ type: 'text', text: before }],
    details: { readVersion: { path: 'main.tex', view: 'effective', contentHash: hash(before), startOffset: 0, endOffset: before.length, resultHash: hash(before) } },
  };
  const editMsg = {
    role: 'toolResult',
    toolName: 'edit_file',
    content: [{ type: 'text', text: '{"staged":true}' }],
    details: { editVersion: { path: 'main.tex', beforeHash: hash(before), afterHash: hash(after), offset: 6, removed: 4, inserted: 10 } },
  };
  const ctx = {
    reads: new Map([['main.tex', hash(after)]]),
    fileReads: new Map([['effective:main.tex', { hash: hash(after), ranges: [[0, after.length]], size: after.length }]]),
    readEvidence: new Map([['main.tex', { content: after }]]),
  };

  // Both read and edit visible -> permission retained with shifted range!
  assert.deepEqual(retainVisibleReadPermissions(ctx, [readMsg, editMsg]), []);
  assert.deepEqual(ctx.fileReads.get('effective:main.tex').ranges, [[0, after.length]]);

  // Original read dropped, only edit remains -> permission properly revoked!
  assert.deepEqual(retainVisibleReadPermissions(ctx, [editMsg]), ['main.tex']);
  assert.equal(ctx.reads.has('main.tex'), false);
});

test('buildContextPacket deduplicates active goal from priorUserRequirements and forwards historySummary & projectMemory', () => {
  const packet = buildContextPacket({
    task: { task: '审阅差异', readScope: ['main.tex'] },
    userRequest: '请润色摘要',
    messages: [
      { id: 1, role: 'user', content: '术语用 transformer' },
      { id: 2, role: 'assistant', content: '好的' },
      { id: 3, role: 'user', content: '请润色摘要' },
    ],
    historySummary: '先前已完成引言结构重构。',
    projectMemory: '## 项目级共享记忆\n- 符号约定',
  });
  assert.equal(packet.taskContract.userGoal, '请润色摘要');
  assert.deepEqual(packet.taskContract.priorUserRequirements.map((i) => i.text), ['术语用 transformer']);
  assert.equal(packet.referenceDataNotInstructions.historySummary, '先前已完成引言结构重构。');
  assert.match(packet.referenceDataNotInstructions.projectMemory, /符号约定/);
});

test('pruneContextImages supports multi-image comparison within maxImages and byteBudget', () => {
  const mkImg = (fill, len = 100) => ({ role: 'toolResult', content: [{ type: 'image', data: fill.repeat(len), mimeType: 'image/png' }] });
  const msgs = [mkImg('a'), mkImg('b'), mkImg('c'), mkImg('d')];
  const kept3 = pruneContextImages(msgs, { maxImages: 3, byteBudget: 10_000 });
  assert.equal(kept3[0].content[0].type, 'text');
  assert.equal(kept3[1].content[0].type, 'image');
  assert.equal(kept3[2].content[0].type, 'image');
  assert.equal(kept3[3].content[0].type, 'image');
});

test('smart chat auto-naming strips filler, refines via LLM endpoint, and never overwrites manual titles', async () => {
  assert.equal(deriveChatTitleFromMessage('请帮我核对引言第三段的符号一致性。'), '核对引言第三段的符号一致性');
  assert.equal(deriveChatTitleFromMessage('> 📎 **选中内容** · sections/intro.tex（第 1–5 行）\n\n改一下这里', { currentFile: 'sections/intro.tex' }), '修改 intro.tex');
  assert.equal(sanitizeAutoChatTitle('标题：「引言公式推导核查」。'), '引言公式推导核查');

  assert.equal(describeRetryReason({ message: 'fetch failed (ECONNRESET)' }), '连接被远端重置');
  assert.equal(describeRetryReason({ message: 'HTTP 502 Bad Gateway' }), '上游服务异常 HTTP 502');
  assert.equal(describeRetryReason({ message: '429 rate limit exceeded' }), '触发接口限流');

  // Create untitled chat & seed messages
  const created = await api('POST', '/chats', {});
  assert.equal(created.status, 201);
  const cid = created.data.chatId;
  db.prepare("INSERT INTO chat_messages(chat_id, role, content) VALUES (?, 'user', ?)").run(cid, '请帮我核查第三节消融实验表 2 的数值是否和正文一致');
  db.prepare("INSERT INTO chat_messages(chat_id, role, content) VALUES (?, 'assistant', ?)").run(cid, '已核对表 2 数值，发现第 3 行准确率与正文相差 0.4%，已修正。');

  const touched = touchChat(db, cid, { autoTitleFrom: '请帮我核查第三节消融实验表 2 的数值是否和正文一致' });
  assert.equal(touched.changed, true);
  assert.equal(touched.titleSource, 'fallback');

  // Spin up mock OpenAI chat/completions server returning semantic title
  const mockLlm = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const chunk = {
      id: 'chatcmpl-title',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-title-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: '「消融实验表 2 数值核对」' }, finish_reason: null }],
    };
    const end = {
      id: 'chatcmpl-title',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-title-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;
  try {
    db.prepare(`
      INSERT OR REPLACE INTO settings(user_id, ai_provider, ai_base_url, ai_api_key, ai_model, ai_providers)
      VALUES (?, 'openai', ?, 'sk-mock', 'mock-title-model', ?)
    `).run(userId, `http://127.0.0.1:${llmPort}/v1`, JSON.stringify({
      version: 2,
      activeModelId: 'm-title',
      providers: [{
        id: 'p-title', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        apiKey: 'sk-mock', enabled: true,
        models: [{ id: 'm-title', name: 'Mock', model: 'mock-title-model', enabled: true, contextLength: 32000 }],
      }],
    }));

    const autoRes = await api('POST', `/chats/${cid}/auto-title`, { modelId: 'm-title' });
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.data.updated, true);
    assert.equal(autoRes.data.chat.title, '消融实验表 2 数值核对');
    assert.equal(autoRes.data.chat.titleSource, 'auto');

    // Second automatic call without force is a no-op
    const noopRes = await api('POST', `/chats/${cid}/auto-title`, { modelId: 'm-title' });
    assert.equal(noopRes.status, 200);
    assert.equal(noopRes.data.updated, false);

    // Manual rename locks titleSource = 'manual' and prevents auto overwrite
    const manualRes = await api('PATCH', `/chats/${cid}`, { title: '作者自定义名称' });
    assert.equal(manualRes.status, 200);
    assert.equal(manualRes.data.chat.titleSource, 'manual');
    const blocked = applyAutoChatTitle(db, cid, '不应覆盖的名称');
    assert.equal(blocked.updated, false);
    assert.equal(db.prepare('SELECT title FROM chats WHERE id = ?').get(cid).title, '作者自定义名称');
  } finally {
    await new Promise((resolve) => mockLlm.close(resolve));
  }
});
