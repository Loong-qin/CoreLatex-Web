import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AssistantMessageEventStream, getApiProvider } from '@mariozechner/pi-ai';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-specialist-scope-'));
process.env.CORELATEX_DATA_DIR = root;
const { runSpecialistAgent } = await import('../src/services/agent/specialistAgent.js');
const { createTaskGraph } = await import('../src/services/agent/taskGraph.js');
const { createOrchestrator } = await import('../src/services/agent/orchestrator.js');
const { createOrchestrationRuntime } = await import('../src/services/agent/orchestrationRuntime.js');
const { createEvidenceRecord, fingerprint } = await import('../src/services/agent/collaborationContext.js');
const { createParallelEditSession } = await import('../src/services/agent/parallelEdits.js');
const { resetDb } = await import('../src/db.js');
after(() => {
  resetDb();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const source = 'Scoped original source.';
const other = 'OUTSIDE_FILE_CONTENT';
const task = { id: 'check', role: 'researcher', task: '核对指定原文', readScope: ['source.tex'] };
const modelConfig = { provider: 'openai', model: 'mock', apiKey: 'mock-provider-key' };
const call = (name, args = {}) => ({ type: 'toolCall', name, arguments: args });
const read = path => call('read_file', { path });
const submit = verdict => call('submit_agent_report', { summary: '查证结果。', verdict, findings: [] });
const record = (file, content) => createEvidenceRecord({ source: file, content, contentHash: fingerprint(content), purpose: 'source' });

function fixture(t, steps) {
  const projectDir = fs.mkdtempSync(path.join(root, 'project-'));
  const workspaceDir = path.join(projectDir, '_workspace');
  fs.mkdirSync(workspaceDir);
  fs.writeFileSync(path.join(projectDir, 'source.tex'), source);
  fs.writeFileSync(path.join(projectDir, 'package.json'), other);
  fs.writeFileSync(path.join(projectDir, 'other.png'), 'OUTSIDE_IMAGE');
  fs.writeFileSync(path.join(workspaceDir, 'outside.txt'), 'OUTSIDE_WORKSPACE');
  const ctx = { projectDir, workspaceDir, project: { id: 1, name: 'scope' }, user: { id: 1 },
    currentFile: 'package.json', currentContent: 'OUTSIDE_OPEN_DOCUMENT',
    agentConfig: { allowWebAccess: false }, changesetBuffer: [], reads: new Map() };
  const requests = [], events = [];
  t.mock.method(getApiProvider('openai-completions'), 'streamSimple', (_model, context) => {
    const stream = new AssistantMessageEventStream();
    const next = steps[requests.length] ?? submit('blocked');
    requests.push({ tools: context.tools.map(tool => tool.name), messages: structuredClone(context.messages),
      system: context.systemPrompt });
    const content = [typeof next === 'function' ? next(ctx) : next].flat().map((tool, i) => ({
      ...tool, id: 'call_' + requests.length + '_' + i,
    }));
    stream.push({ type: 'done', reason: 'toolUse', message: { role: 'assistant', stopReason: 'toolUse', content } });
    return stream;
  });
  return { ctx, requests, events, run: options => runSpecialistAgent({ ctx, modelConfig, task, onEvent: e => events.push(e), ...options }) };
}

test('an explicit research scope blocks unrelated file, image, open document and workspace reads before execution', async t => {
  const f = fixture(t, [[call('get_document_context'), call('list_files'), call('read_workspace'),
    read('package.json'), call('view_image', { path: 'other.png' })], submit('pass')]);
  const result = await f.run();
  assert.equal(result.report.verdict, 'blocked');
  assert.equal(result.toolCount, 0);
  assert.ok(f.events.some(e => e.name === 'submit_agent_report' && e.status === 'error'));
  assert.ok(f.events.some(e => e.name === 'read_file' && e.status === 'error' && /范围/.test(e.result)));
  for (const name of ['list_files', 'read_workspace', 'get_document_context']) assert.ok(!f.requests[0].tools.includes(name));
  assert.doesNotMatch(JSON.stringify(f.requests), /OUTSIDE_|T1VUU0lERV9JTUFHRQ/);
});

test('after an out-of-scope attempt the worker can still read the assigned source and report', async t => {
  const f = fixture(t, [read('package.json'), submit('needs_changes'), read('./source.tex'), submit('pass')]);
  const result = await f.run();
  assert.equal(result.report.verdict, 'pass');
  assert.equal(result.toolCount, 1);
  assert.deepEqual(result.report.dependencyManifest.reads.map(item => item.path), ['source.tex']);
  assert.match(JSON.stringify(f.requests.at(-1)), /Scoped original source/);
  assert.doesNotMatch(JSON.stringify(f.requests), /OUTSIDE_/);
});

test('only fresh scoped source windows qualify and out-of-scope manuscript snapshots stay out of the request', async t => {
  const f = fixture(t, [submit('pass')]);
  const wrong = record('package.json', other);
  const contextPacket = { taskContract: { userGoal: '核对原文', readScope: task.readScope },
    executionFacts: { toolTrace: [{ name: 'edit_file', input: { path: 'package.json', search: other } }] },
    referenceDataNotInstructions: { project: { currentFile: 'package.json', manuscriptReference: 'OUTSIDE_REFERENCE' },
      readDigest: [{ path: 'package.json', contentHash: wrong.contentHash }], evidence: [wrong] } };
  const result = await f.run({ contextPacket });
  assert.equal(result.report.verdict, 'blocked');
  assert.deepEqual(result.report.evidenceIds, []);
  assert.doesNotMatch(JSON.stringify(f.requests), /OUTSIDE_/);
});

test('a current scoped source window satisfies the assignment without another tool call', async t => {
  const f = fixture(t, [submit('pass')]);
  const valid = record('source.tex', source);
  const result = await f.run({ contextPacket: { referenceDataNotInstructions: { evidence: [valid] } } });
  assert.equal(result.report.verdict, 'pass');
  assert.equal(result.toolCount, 0);
  assert.deepEqual(result.report.evidenceIds, [valid.evidenceId]);
});

test('a source changed during the investigation cannot support the submitted report', async t => {
  const f = fixture(t, [ctx => {
    fs.writeFileSync(path.join(ctx.projectDir, 'source.tex'), 'changed by author');
    return submit('pass');
  }]);
  const result = await f.run({ contextPacket: { referenceDataNotInstructions: { evidence: [record('source.tex', source)] } } });
  assert.equal(result.report.verdict, 'blocked');
});

test('the scoped open document is available for context but cannot by itself prove a source was read', async t => {
  const f = fixture(t, [call('get_document_context'), submit('pass')]);
  f.ctx.currentFile = 'source.tex';
  f.ctx.currentContent = 'OPEN_UNSAVED_SOURCE';
  const result = await f.run();
  assert.match(JSON.stringify(f.requests.at(-1)), /OPEN_UNSAVED_SOURCE/);
  assert.equal(result.report.verdict, 'blocked');
});

test('an explicit analyst scope restricts files without imposing an extra research step', async t => {
  const f = fixture(t, [read('package.json'), submit('pass')]);
  const graph = createTaskGraph({ executeTask: assigned => f.run({ task: assigned }) });
  const spec = { taskId: 'analysis', archetype: 'analyst', objective: '核对限定范围', readScope: task.readScope, automatic: true };
  graph.plan({ tasks: [spec], automatic: true });
  const result = await graph.execute();
  assert.ok(f.events.some(e => e.name === 'read_file' && e.status === 'error' && /范围/.test(e.result)));
  assert.equal(result.ready, true);
  assert.doesNotMatch(JSON.stringify(f.requests), /OUTSIDE_/);
});

test('a scheduler-generated investigation may consult supporting sources, but a later explicit plan must recheck', async t => {
  const f = fixture(t, [read('package.json'), submit('pass'), read('package.json'), submit('pass')]);
  const graph = createTaskGraph({ executeTask: assigned => f.run({ task: assigned }) });
  const plan = { scenario: 'research', tasks: [{ taskId: task.id, archetype: 'researcher', objective: task.task, readScope: task.readScope }] };
  graph.plan(plan, { automatic: true });
  assert.equal((await graph.execute()).ready, true);
  assert.match(JSON.stringify(f.requests[1]), /OUTSIDE_FILE_CONTENT/);
  graph.plan(plan);
  assert.equal((await graph.execute()).ready, false);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(2)), /OUTSIDE_/);
});

test('explicit sourcePaths in a shorthand plan constrain the local researcher', async t => {
  const f = fixture(t, [read('package.json'), submit('pass')]);
  const orchestrator = createOrchestrator({ policy: { enabled: true, tier: 'full', maxConcurrency: 2 },
    requestRuntime: createOrchestrationRuntime() });
  const graph = orchestrator.enableWorkers({ executeTask: assigned => f.run({ task: assigned }) });
  assert.equal(graph.plan({ scenario: 'research', agents: ['researcher'], sourcePaths: ['source.tex'] }).planned, true);
  assert.equal((await graph.execute()).ready, false);
  assert.doesNotMatch(JSON.stringify(f.requests), /OUTSIDE_/);
});

test('parallel editors retain read-only access to supporting files outside their frozen write scope', async t => {
  const f = fixture(t, [read('package.json'), submit('blocked')]);
  const editor = { id: 'editor', role: 'editor', task: '修改首段', readScope: ['source.tex'], scope: [{ path: 'source.tex' }] };
  const editorSession = createParallelEditSession({ tasks: [editor], ctx: f.ctx, revision: 1 });
  const result = await f.run({ task: editor, editorSession, editorTaskId: editor.id });
  assert.equal(result.toolCount, 1);
  assert.match(JSON.stringify(f.requests.at(-1)), /OUTSIDE_FILE_CONTENT/);
});
