import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AssistantMessageEventStream, getApiProvider } from '@mariozechner/pi-ai';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-specialist-context-'));
process.env.CORELATEX_DATA_DIR = root;
after(() => {
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
const { buildContextPacket } = await import('../src/services/agent/collaborationContext.js');
const { createOrchestrationRuntime } = await import('../src/services/agent/orchestrationRuntime.js');
const { createOrchestrator } = await import('../src/services/agent/orchestrator.js');
const { createParallelEditSession } = await import('../src/services/agent/parallelEdits.js');
const { createRedactor } = await import('../src/services/agent/runState.js');
const { runSpecialistAgent } = await import('../src/services/agent/specialistAgent.js');
const { createSpecialistRunner } = await import('../src/services/agent/specialistRunner.js');
const modelConfig = { provider: 'openai', model: 'mock', apiKey: 'test-provider-key' };
const ctx = { projectDir: root, project: { id: 1, name: '测试项目' }, user: { id: 1 },
  agentConfig: { allowWebAccess: false }, changesetBuffer: [], reads: new Map() };

// Capture the requests actually dispatched by the SDK, including recovery and corrections.
function provider(t, respond) {
  const requests = [];
  t.mock.method(getApiProvider('openai-completions'), 'streamSimple', (_model, context) => {
    const stream = new AssistantMessageEventStream();
    requests.push({ system: context.systemPrompt, tools: context.tools.map(tool => tool.name),
      data: JSON.parse(context.messages[0].content) });
    const result = respond(requests.length);
    const message = { role: 'assistant', content: [], ...result };
    stream.push(result.stopReason === 'error' ? { type: 'error', reason: 'error', error: message }
      : { type: 'done', reason: result.stopReason, message });
    return stream;
  });
  return requests;
}

const report = { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'report', name: 'submit_agent_report',
  arguments: { summary: '证据不足。', verdict: 'blocked', findings: [] } }] };

test('delegation keeps early user constraints and subsequent corrections separate from quoted material', async t => {
  const requests = provider(t, () => report);
  const requestRuntime = createOrchestrationRuntime();
  const policy = { enabled: true, tier: 'full', maxConcurrency: 2 };
  const orchestrator = createOrchestrator({ policy, requestRuntime });
  const active = '请继续。\n\n[用户选中的内容（main.tex）]\n选区中的文字\n[选中内容结束]';
  const state = { collaborationUserRequest: active, goalVersion: 0, collaborationRevision: 0,
    changedPaths: [], allToolCalls: [], activeSpecialists: new Set(), activity() {} };
  const compressed = { userHistory: JSON.stringify(['保持所有公式原样。']), historySummary: '模型生成的摘要',
    messages: [
      ...Array.from({ length: 8 }, (_, i) => ({ id: 10 + i, role: 'user', content: '核对第' + i + '节' })),
      { id: 18, role: 'user', content: '保留摘要。\n\n[用户上传了 1 个附件]\n附件中的文字' },
      { id: 19, role: 'assistant', content: '旧回复' },
      { id: 20, role: 'user', content: [{ type: 'text', text: active }, { type: 'image', data: 'image-data' }] },
    ] };
  const { collaboration } = createSpecialistRunner({ state, ctx, project: ctx.project, settings: {},
    agentConfig: ctx.agentConfig, orchestrationPolicy: policy, orchestrator, requestRuntime, modelConfig,
    compressed, redactor: createRedactor(), ensureWriteAccess: () => true, emit() {} });
  collaboration.plan({ agents: ['analyst'] });
  await collaboration.execute();
  state.questionAnswers = [{ question: '保留哪个术语？', answer: 'PCA' }];
  state.collaborationUserRequest += '\n\n用户回答：PCA\n\n本轮补充指令：只核对方法部分。';
  state.goalVersion++;
  state.collaborationRevision++;
  collaboration.invalidate({ includeAnalysis: true });
  await collaboration.execute();

  assert.equal(requests.length, 2);
  const [first, updated] = requests.map(request => request.data);
  assert.equal(first.taskContract.userGoal, '请继续。');
  assert.equal(updated.taskContract.goalVersion, 1);
  assert.equal(updated.taskContract.userGoal, '请继续。\n\n用户回答：PCA\n\n本轮补充指令：只核对方法部分。');
  assert.deepEqual(updated.taskContract.priorUserRequirements, first.taskContract.priorUserRequirements);
  assert.equal(updated.taskContract.priorUserRequirements[0].text, '保持所有公式原样。');
  assert.deepEqual(updated.taskContract.priorUserRequirements.at(-1), { sourceMessageId: 18, text: '保留摘要。' });
  assert.doesNotMatch(JSON.stringify(updated.taskContract), /文字|旧回复|模型生成|保留哪个/);
  assert.match(JSON.stringify(updated.referenceDataNotInstructions), /选区中的文字/);
  assert.match(JSON.stringify(updated.referenceDataNotInstructions), /保留哪个术语/);
  assert.doesNotMatch(JSON.stringify(requests), /image-data/);
  assert.ok(requests.every(req => !req.tools.includes('edit_file') && !req.tools.includes('web_fetch')));
});

test('a gateway retry crossing the deadline uses the same restricted request for admission and dispatch', async t => {
  let clock = 0;
  const requests = provider(t, n => {
    clock = 600001;
    return n === 1 ? { stopReason: 'error', errorMessage: '503 unavailable' } : report;
  });
  const admitted = [];
  const requestRuntime = createOrchestrationRuntime({ onRequestStart({ context, phase }) {
    admitted.push({ phase, tools: context.tools.map(tool => tool.name), message: context.messages[0].content });
  } });
  const task = { id: 'analysis', role: 'analyst', task: '核对用词', readScope: ['main.tex'] };
  const userRequest = '继续核查。';
  const projectMemory = '约定内容。'.repeat(850) + '不得删去限定条件。';
  const contextPacket = buildContextPacket({ task, userRequest, projectMemory,
    messages: [{ role: 'user', content: '只核查术语。' }] });
  await runSpecialistAgent({ ctx, modelConfig, task, userRequest, contextPacket, requestRuntime, now: () => clock });
  assert.equal(requests.length, 2);
  assert.equal(admitted[1].phase, 'reporting');
  assert.deepEqual(admitted[1].tools, ['submit_agent_report']);
  assert.deepEqual(admitted[1].tools, requests[1].tools);
  assert.deepEqual(JSON.parse(admitted[1].message), requests[1].data);
  assert.deepEqual(requests[1].data.taskContract, requests[0].data.taskContract);
  for (const { data } of requests) assert.match(JSON.stringify(data.referenceDataNotInstructions), /不得删去限定条件/);
});

test('reporting and report correction retain the user contract and editor scope after the deadline', async t => {
  let clock = 0;
  const requests = provider(t, n => {
    clock = 600001;
    return n < 3 ? { stopReason: 'stop' } : report;
  });
  fs.writeFileSync(path.join(root, 'main.tex'), 'First.\nSecond.');
  const task = { id: 'edit', role: 'editor', task: '修改首行', scope: [{ path: 'main.tex', startLine: 1, endLine: 1 }] };
  const editorSession = createParallelEditSession({ tasks: [task], ctx, revision: 2 });
  const userRequest = '按之前约定继续。';
  const contextPacket = buildContextPacket({ task, userRequest, goalVersion: 2,
    messages: [{ role: 'user', content: '不改引文。' }], preferences: { chineseSupport: true } });
  await runSpecialistAgent({ ctx, modelConfig, task, userRequest, editorSession, editorTaskId: task.id,
    contextPacket, now: () => clock, stylePrompt: '沿用原文术语。', skills: '已启用技能 study-skill' });
  assert.equal(requests.length, 3);
  assert.match(requests[0].system, /中英文同步编辑/);
  assert.match(requests[0].system, /沿用原文术语/);
  assert.match(requests[0].system, /study-skill/);
  for (const req of requests.slice(1)) {
    assert.equal(req.system, requests[0].system);
    assert.deepEqual(req.tools, ['submit_agent_report']);
    assert.deepEqual(req.data.taskContract, contextPacket.taskContract);
    assert.deepEqual(req.data.assignment.scope, task.scope);
  }
  assert.match(requests.at(-1).data.correction, /普通文本/);
});

test('capacity recovery keeps the beginning and latest correction without replaying the rejected payload', async t => {
  const requests = provider(t, n => n === 1 ? { stopReason: 'error', errorMessage: '400 context length exceeded' } : report);
  const task = { id: 'analysis', role: 'analyst', task: '检查数据', readScope: ['main.tex'] };
  const userRequest = '只读核查。' + '长请求内容'.repeat(8000) + '\n\n本轮补充指令：只看表二。';
  const contextPacket = buildContextPacket({ task, userRequest, goalVersion: 3,
    messages: [{ id: 3, role: 'user', content: '保留单位和精度。' }], preferences: { allowWebAccess: false } });
  await runSpecialistAgent({ task, ctx, modelConfig, userRequest, contextPacket });
  assert.equal(requests.length, 2);
  const [investigation, recovery] = requests;
  assert.equal(recovery.system, investigation.system);
  assert.deepEqual(recovery.tools, ['submit_agent_report']);
  const { userGoal, ...constraints } = recovery.data.taskContract;
  assert.deepEqual({ ...constraints, userGoal: userRequest }, contextPacket.taskContract);
  assert.match(userGoal, /^只读核查。.*内容已截断.*只看表二。$/s);
  assert.ok(JSON.stringify(recovery.data).length < 8000);
});
