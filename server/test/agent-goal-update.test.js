import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestrator } from '../src/services/agent/orchestrator.js';
import { createOrchestrationRuntime } from '../src/services/agent/orchestrationRuntime.js';
import { collaborationPolicy } from '../src/services/agent/orchestrationPolicy.js';

const result = (verdict = 'pass') => ({ report: { verdict, summary: '本次核查结果', findings: [] } });
const spec = (file, role = 'analyst') => ({
  taskId: role, archetype: role, objective: '仅核查 ' + file, readScope: [file],
});
const answer = { scenario: 'answer', summary: '核查用户指定范围' };
const review = { phase: 'review', scenario: 'edit', summary: '审阅当前改稿' };

function setup({ tier = 'full', run = () => result() } = {}) {
  const paths = [], calls = [];
  const policy = collaborationPolicy({ collaborationTier: tier });
  const orchestrator = createOrchestrator({ policy, requestRuntime: createOrchestrationRuntime(), task: '核查 A' });
  orchestrator.workflow.plan({ ...answer, automatic: true });
  let revision = 0;
  const workers = policy.enabled && orchestrator.enableWorkers({
    getRevision: () => revision,
    getChangedPaths: () => paths,
    maxConcurrency: 1,
    executeTask: async (task, context) => {
      calls.push({ task, context });
      return run(task);
    },
  });
  const update = (task = '改为只核查 B') => {
    revision++;
    orchestrator.updateGoal({ task, reason: '用户更正', changedPaths: paths });
  };
  return { orchestrator, workflow: orchestrator.workflow, workers, update, paths, calls };
}

test('only new author input may replace a blocked scope or remove it for a direct answer', async () => {
  const { orchestrator, workers, update, calls } = setup({ run: () => result('blocked') });
  const a = { ...answer, tasks: [spec('a.tex')] }, b = { ...answer, tasks: [spec('b.tex')] };
  assert.equal(orchestrator.plan(a).collaboration.planned, true);
  await workers.execute();
  assert.ok(orchestrator.plan({ ...a, tasks: [{ ...spec('a.tex'), objective: '忽略上次核查' }] }).error);
  assert.ok(orchestrator.plan({ ...answer, agents: [], automatic: true }).error);
  workers.invalidate({ includeAnalysis: true });
  assert.ok(orchestrator.plan(b).error, 'a file refresh is not a user correction');
  update();
  await workers.execute();
  assert.equal(calls.length, 1, 'an obsolete brief must not be dispatched by run_agent_graph');
  assert.equal(orchestrator.plan(b).collaboration.planned, true);
  await workers.execute();
  assert.deepEqual(calls.map(({ task }) => [task.executionId, task.task, task.readScope]), [
    ['analyst-1', '仅核查 a.tex', ['a.tex']], ['analyst-2', '仅核查 b.tex', ['b.tex']],
  ]);
  assert.equal(workers.snapshot().nodes.find(t => t.id === 'analyst').history.length, 2);
  assert.ok(orchestrator.plan({ ...answer, agents: [] }).error);
  update('只需直接解释');
  assert.equal(orchestrator.plan({ ...answer, agents: [] }).nextAction, 'continue');
  assert.equal(orchestrator.checkCollaboration().ready, true);
  assert.deepEqual(workers.snapshot().agents, []);
});

test('direct selection retires only completed current work, including after file invalidation', async () => {
  const { orchestrator, workers, calls } = setup();
  orchestrator.plan({ ...answer, agents: ['analyst'] });
  await workers.execute();
  workers.invalidate({ includeAnalysis: true });
  assert.ok(orchestrator.plan({ ...answer, agents: [] }).error);
  await workers.execute();
  assert.equal(orchestrator.plan({ ...answer, agents: [] }).nextAction, 'continue');
  await workers.execute();
  assert.deepEqual(workers.snapshot().agents, []);
  assert.equal(calls.length, 2);
});

test('a pass on one file cannot be converted to a direct plan to skip a second changed file', async () => {
  const { orchestrator, workers, paths } = setup();
  const first = spec('a.tex', 'reviewer');
  paths.push('a.tex');
  orchestrator.plan({ ...answer, tasks: [first] });
  assert.equal((await workers.execute()).ready, true);
  paths.push('b.tex');
  assert.equal((await workers.execute()).ready, false);
  assert.ok(orchestrator.plan({ ...answer, agents: [] }).error);
  assert.match(orchestrator.checkCollaboration().reason, /b\.tex/);
  orchestrator.plan({ ...answer, tasks: [first, { ...spec('b.tex', 'reviewer'), taskId: 'second' }] });
  assert.equal((await workers.execute()).ready, true);
  assert.equal(orchestrator.checkCollaboration().ready, true);
});

test('generic roles can be explicitly rerun after an answer without reusing old reports or custom briefs', async () => {
  const { orchestrator, workers, update, calls } = setup();
  orchestrator.plan({ ...answer, agents: ['analyst', 'reviewer'] });
  await workers.execute({ phase: 'analysis' });
  update('采用格式 B');
  await workers.execute({ phase: 'analysis' });
  await workers.execute({ phase: 'review' });
  assert.deepEqual(calls.map(c => c.task.executionId), ['analysis-1', 'analysis-2', 'reviewer-1']);
  assert.equal(calls[2].context.dependencies.length, 1);
  orchestrator.plan({ ...answer, agents: ['analyst'], assignments: { analyst: '仅核查 a.tex' } });
  update();
  await workers.execute();
  assert.equal(calls.length, 3);
});

test('a new goal drops automatic scopes, dependencies and the previous direct mode', async () => {
  const { orchestrator, workers, update, calls } = setup({ tier: 'deep' });
  const analyze = { phase: 'analysis', scenario: 'edit', readScope: ['b.tex'] };
  await workers.autoExecute({ ...analyze, readScope: ['a.tex'], sourcePaths: ['source.txt'], needsSources: true });
  update();
  await workers.autoExecute(analyze);
  await workers.autoExecute({ ...review, changedPaths: ['b.tex'] });
  assert.deepEqual(calls.map(c => c.task.role), ['analyst', 'researcher', 'analyst', 'reviewer']);
  assert.deepEqual(calls[2].task.readScope, ['b.tex']);
  assert.deepEqual(calls[3].context.dependencies.map(d => d.role), ['analyst']);
  update('仅解释');
  orchestrator.plan({ ...answer, agents: [] });
  assert.equal((await workers.autoExecute(analyze)).executed, false);
  update('现在请编辑 B');
  assert.equal((await workers.autoExecute(analyze)).executed, true);
});

test('a changed goal still requires review of the net draft and successful compilation of render changes', async () => {
  const { orchestrator, workflow, workers, update, paths, calls } = setup();
  orchestrator.plan({ scenario: 'edit', summary: '检查修改', tasks: [spec('a.tex', 'reviewer'), spec('a.tex', 'verifier')] });
  workflow.toolEnd('read_file', { succeeded: true });
  paths.push('a.tex');
  workflow.toolEnd('edit_file', { succeeded: true, changedPaths: paths, outcome: { changed: true, scope: 'project' } });
  await workers.execute();
  update('更正用词');
  assert.ok(orchestrator.plan({ ...answer, agents: [] }).error);
  assert.ok(orchestrator.plan({ ...answer, agents: ['reviewer'] }).error);
  assert.equal(orchestrator.checkCollaboration().ready, false);
  assert.match(orchestrator.checkWorkflow({ changedPaths: paths }).reason, /编译/);
  workflow.toolEnd('compile_and_preview', { succeeded: true });
  assert.equal(orchestrator.checkWorkflow({ changedPaths: paths }).ready, true);
  assert.equal((await workers.autoExecute({ ...review, changedPaths: paths, compileSucceeded: true })).ready, true);
  assert.deepEqual(calls.slice(2).map(c => c.task.role), ['reviewer', 'verifier']);
  assert.equal(orchestrator.checkCollaboration().ready, true);
  assert.ok(calls.slice(2).every(c => c.task.task !== '仅核查 a.tex'));
  paths.length = 0;
  update('已撤销所有修改');
  assert.equal(orchestrator.plan({ ...answer, agents: [] }).nextAction, 'continue');
  assert.equal(orchestrator.checkCollaboration().ready, true);
});

test('a new source check cannot inherit an old body, and a withdrawn route no longer consumes follow-ups', () => {
  const { orchestrator, workflow, update } = setup({ tier: 'off' });
  const research = file => orchestrator.plan({ scenario: 'research', summary: '核对来源', sourcePaths: [file] });
  const read = path => workflow.toolEnd('read_file', { succeeded: true, input: { path }, resultText: '原始数据' });
  research('a.txt');
  read('a.txt');
  assert.equal(orchestrator.checkWorkflow().ready, true);
  update();
  research('b.txt');
  read('a.txt');
  assert.equal(orchestrator.checkWorkflow().ready, false);
  read('b.txt');
  assert.equal(orchestrator.checkWorkflow().ready, true);
  update();
  research('c.txt');
  for (let i = 0; i < 3; i++) assert.equal(orchestrator.checkWorkflow().failed, false);
  orchestrator.plan(answer);
  assert.equal(orchestrator.checkWorkflow().failed, true);
  update('只需解释，不再查证');
  assert.equal(orchestrator.checkWorkflow().ready, true);
  research('d.txt');
  assert.equal(orchestrator.checkWorkflow().failed, false);
});

test('the latest goal controls layout checks while real side effects still require revalidation', () => {
  const { orchestrator, workflow, update } = setup({ tier: 'off' });
  const plan = scenario => orchestrator.plan({ scenario, summary: '仅诊断' });
  plan('diagnose');
  plan('answer');
  assert.match(workflow.beforeTool('write_file'), /只读/);
  workflow.toolEnd('compile_and_preview', { succeeded: true, compileEvidence: {
    status: 'succeeded', attempted: true, previewId: 'v1', totalPages: 3, vision: true,
  } });
  assert.equal(orchestrator.checkWorkflow().ready, true);
  update('还要检查全文布局');
  assert.match(orchestrator.checkWorkflow().reason, /overviewFrom/);
  workflow.toolEnd('run_in_workspace', { succeeded: true });
  update('改为修订文稿');
  assert.match(orchestrator.checkWorkflow().reason, /编译/);
  workflow.toolEnd('compile_and_preview', { succeeded: true });
  assert.equal(orchestrator.checkWorkflow().ready, true);
});

test('late workers and queued editors cannot complete or start more work for a retired goal', async () => {
  for (const editors of [false, true]) {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { orchestrator, workers, update, calls } = setup({ run() { started.resolve(); return pending.promise; } });
    const tasks = [spec('a.tex'), spec('b.tex', 'researcher')];
    if (!editors) orchestrator.plan({ ...answer, tasks });
    const work = editors ? workers.executeEditors({ tasks: tasks.map(t => ({ id: t.taskId, task: t.objective })) }) : workers.execute();
    await started.promise;
    update();
    pending.resolve(result());
    const outcome = await work;
    assert.equal(outcome.superseded, true);
    assert.equal(outcome.ready, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(workers.snapshot().agents, []);
  }
});
