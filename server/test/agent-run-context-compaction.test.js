import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { api, registerAndLogin, startTestServer } from './helpers.js';

const modelId = 'compaction-fixture';
const modelName = 'fixture-qwen';
const contextLength = 65_536;
const maxTokens = 2_048;
const goal = 'Compare the readings in the supplied files and recommend a sample. ORIGINAL_TASK_SCOPE';
const followUp = 'Which sample should be carried forward? FOLLOW_UP_TASK';
const summary = 'The earlier readings ruled out amber. Keep the original comparison criteria. DURABLE_READING_FACT';
const finalAnswer = 'The recommended sample is cobalt.';
const files = Array.from({ length: 9 }, (_, index) => {
  const marker = `READING_${index}_MIDDLE`;
  return { name: `reading-${index}.txt`, marker,
    text: 'Earlier observations of the sample. '.repeat(400) + `\n${marker}\n` + 'Further observations of the sample. '.repeat(400) };
});

let app, provider, owner, db, cancelRun, fixture;

const sse = value => `data: ${JSON.stringify(value)}\n\n`;
const wireInput = payload => Math.ceil(Buffer.byteLength(JSON.stringify([payload.messages, payload.tools ?? []])) / 4);
const messageText = message => typeof message?.content === 'string' ? message.content
  : (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
const call = (project, method, suffix, body, raw) => api(app.baseUrl, method, `/api/projects/${project.publicId}${suffix}`,
  { token: owner.token, body, raw });
const chat = (project, message) => call(project, 'POST', '/agent/chat', { message, modelId }, true);

function reply(res, delta, finishReason, input, cacheRead) {
  const usage = input == null ? '' : sse({ choices: [], usage: {
    prompt_tokens: input, completion_tokens: 5, prompt_tokens_details: { cached_tokens: cacheRead },
  } });
  res.end(sse({ choices: [{ index: 0, delta }] })
    + sse({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
    + usage + 'data: [DONE]\n\n');
}

before(async () => {
  provider = http.createServer((req, res) => {
    req.setEncoding('utf8');
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const payload = JSON.parse(raw);
      const isSummary = !payload.tools?.length;
      const input = wireInput(payload);
      const cacheRead = Math.floor(input / 2);
      const request = { payload, isSummary, input, cacheRead };
      fixture.requests.push(request);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (isSummary) {
        if (fixture.holdSummary) {
          fixture.heldResponse = res;
          res.flushHeaders();
          fixture.summaryStarted.resolve();
          return;
        }
        reply(res, { content: summary }, 'stop', input, cacheRead);
        return;
      }
      if (fixture.reading < files.length && !fixture.skipReads) {
        const index = fixture.reading++;
        request.readIndex = index;
        reply(res, { tool_calls: [{ index: 0, id: `read_${index}`, type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: files[index].name }) } }] }, 'tool_calls', input, cacheRead);
        return;
      }
      reply(res, { content: finalAnswer }, 'stop', fixture.omitFinalUsage ? null : input, cacheRead);
    });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  app = await startTestServer();
  db = (await import('../src/db.js')).getDb();
  ({ cancelRun } = await import('../src/services/agent/runs.js'));
  owner = await registerAndLogin(app.baseUrl, 'run-context-owner');
  assert.ok(owner.token);
  const result = await api(app.baseUrl, 'PUT', '/api/settings/ai', { token: owner.token, body: {
    providers: [{ id: 'compaction-provider', name: 'Local compaction fixture', apiFormat: 'openai', apiKey: 'local-fixture-key',
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: [{ id: modelId, model: modelName, contextLength, maxTokens }] }],
    activeModelId: modelId,
    agentConfig: { collaborationTier: 'off', allowWebAccess: false, allowRunScripts: false },
  } });
  assert.equal(result.status, 200, result.data.error);
});

after(async () => {
  provider?.closeAllConnections();
  if (provider) await new Promise(resolve => provider.close(resolve));
  if (db && cancelRun) {
    for (const { id } of db.prepare("SELECT id FROM agent_runs WHERE state IN ('running','waiting_for_user','cancelling')").all()) {
      await cancelRun(id);
    }
  }
  app?.server.closeAllConnections();
  await app?.close();
});

async function createFixture(name, { holdSummary = false } = {}) {
  fixture = { requests: [], reading: 0, holdSummary, summaryStarted: Promise.withResolvers(), skipReads: false };
  const result = await api(app.baseUrl, 'POST', '/api/projects', { token: owner.token, body: { name } });
  assert.equal(result.status, 201);
  const project = result.data.project;
  const dir = path.join(app.dataDir, 'projects', String(project.id));
  for (const file of files) fs.writeFileSync(path.join(dir, file.name), file.text);
  return project;
}

async function readEvents(response) {
  assert.equal(response.status, 200);
  return (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
}

test('same-model tool turns compact proactively and reuse the committed summary on the next HTTP turn', { timeout: 15_000 }, async () => {
  const project = await createFixture('automatic compaction');
  const events = await readEvents(await chat(project, goal));
  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.state, 'completed');

  const { requests } = fixture;
  const summaryIndex = requests.findIndex(request => request.isSummary);
  assert.ok(summaryIndex > 2, 'several tool turns precede the automatic summary');
  const activity = events.find(event => event.type === 'activity' && event.phase === 'context_compaction');
  assert.match(activity?.text, /已压缩/);
  assert.equal(activity.beforeTokens, undefined);
  assert.equal(activity.afterTokens, undefined);
  const beforeCompaction = requests[summaryIndex - 1];
  const afterCompaction = requests.slice(summaryIndex + 1).find(request => !request.isSummary);
  assert.ok(afterCompaction, 'the coordinator resumes after the summary');
  assert.ok(requests.every(request => request.payload.model === modelName));
  assert.ok(beforeCompaction.payload.messages.some(message => message.role === 'tool' && messageText(message).includes(files[0].marker)));
  assert.ok(afterCompaction.input < beforeCompaction.input,
    `resumed input ${afterCompaction.input} should be smaller than ${beforeCompaction.input}`);
  assert.ok(afterCompaction.input + maxTokens <= contextLength);
  const resumedMessages = afterCompaction.payload.messages;
  assert.ok(resumedMessages.some(message => message.role === 'user' && messageText(message).includes(goal)));
  assert.ok(resumedMessages.some(message => messageText(message).includes(summary)));
  const latestResultIndex = resumedMessages.findIndex(message => message.role === 'tool' && messageText(message) === files[beforeCompaction.readIndex].text);
  assert.ok(latestResultIndex >= 0,
    'the latest read reaches the resumed request verbatim');
  const latestToolId = resumedMessages[latestResultIndex].tool_call_id;
  assert.ok(latestToolId && resumedMessages.slice(0, latestResultIndex).some(message =>
    message.role === 'assistant' && message.tool_calls?.some(tool => tool.id === latestToolId)),
    'the accompanying tool call precedes its result');
  assert.ok(!resumedMessages.some(message => message.role === 'tool' && messageText(message).includes(files[0].marker)),
    'the earliest raw tool result was replaced');

  const normalRequests = requests.filter(request => !request.isSummary);
  assert.ok(events.slice(0, -2).every(event => !event.contextUsage && event.type !== 'context_usage'));
  const completed = events.at(-2);
  assert.equal(completed.type, 'run');
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.contextUsage, done.contextUsage);
  assert.equal(done.contextUsage.usedTokens, normalRequests.at(-1).input,
    'occupancy measures the final coordinator input, including cache hits');
  const saved = db.prepare('SELECT chat_id, content, steps, run_context_summary FROM chat_messages WHERE id=?').get(done.messageId);
  assert.equal(saved.content, finalAnswer);
  assert.ok(saved.run_context_summary.includes(summary));
  const steps = JSON.parse(saved.steps);
  assert.ok(steps.some(step => step.type === activity.type && step.phase === activity.phase && step.text === activity.text),
    'the activity remains in the saved timeline');
  assert.deepEqual(steps.filter(step => step.type === 'tool' && step.name === 'read_file' && step.status === 'end')
    .map(step => step.input.path), files.map(file => file.name));
  const accounting = db.prepare('SELECT phase, input_tokens, cache_read_tokens FROM ai_usage WHERE chat_id=? ORDER BY id').all(saved.chat_id);
  const summaryUsage = accounting.filter(entry => ['history_compaction', 'run_compaction'].includes(entry.phase));
  assert.deepEqual(summaryUsage.map(entry => [entry.input_tokens, entry.cache_read_tokens]),
    requests.filter(request => request.isSummary).map(request => [request.input, request.cacheRead]));
  const loaded = await call(project, 'GET', '/chat');
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.data.messages.map(message => message.content), [goal, finalAnswer]);
  assert.deepEqual(loaded.data.contextUsage, done.contextUsage);

  fixture.skipReads = true;
  const followUpStart = requests.length;
  const next = await readEvents(await chat(project, followUp));
  assert.equal(next.at(-1).state, 'completed');
  const replay = requests.slice(followUpStart).find(request => !request.isSummary);
  assert.ok(replay);
  // Completed turns carry their settled final answer without re-injecting mid-run checkpoints.
  assert.ok(!replay.payload.messages.some(message => messageText(message).includes(summary)));
  assert.ok(replay.payload.messages.some(message => messageText(message).includes(finalAnswer)));
  assert.ok(replay.payload.messages.some(message => message.role === 'user' && messageText(message).includes(followUp)));
  assert.ok(!replay.payload.messages.some(message => message.role === 'tool'));

  // Interrupted/incomplete turns still replay their saved run_context_summary for continuation.
  db.prepare("UPDATE agent_runs SET state='interrupted' WHERE message_id=?").run(done.messageId);
  const interruptedStart = requests.length;
  const resumed = await readEvents(await chat(project, 'Continue from interrupted checkpoint.'));
  assert.equal(resumed.at(-1).state, 'completed');
  const interruptedReplay = requests.slice(interruptedStart).find(request => !request.isSummary);
  assert.ok(interruptedReplay);
  assert.ok(interruptedReplay.payload.messages.some(message => messageText(message).includes(summary)));
});

test('a completed turn with usage on a tool call but no usage from the final call preserves the previous measurement', async () => {
  const project = await createFixture('missing final usage');
  fixture.skipReads = true;
  const previous = (await readEvents(await chat(project, 'Record the initial recommendation.'))).at(-1).contextUsage;
  assert.ok(previous);
  fixture.requests.length = 0;
  fixture.skipReads = false;
  fixture.reading = files.length - 1;
  fixture.omitFinalUsage = true;
  const events = await readEvents(await chat(project, goal));
  const done = events.at(-1);
  assert.equal(done.state, 'completed');
  assert.equal(fixture.requests.length, 2);
  assert.ok(events.some(event => event.type === 'tool' && event.status === 'end' && event.name === 'read_file'));
  assert.ok(events.every(event => !event.contextUsage && event.type !== 'context_usage'));
  assert.equal((await call(project, 'GET', `/agent/runs/${done.runId}`)).data.run.contextUsage, undefined);
  assert.deepEqual((await call(project, 'GET', '/chat')).data.contextUsage, previous);
});

test('cancelling a same-model turn during compaction leaves the previous history and settled tools intact', { timeout: 15_000 }, async t => {
  const project = await createFixture('cancel automatic compaction', { holdSummary: true });
  const { requests } = fixture;
  t.after(() => fixture.heldResponse?.destroy());
  const prior = 'Keep the prior sample record. PRIOR_TASK';
  fixture.skipReads = true;
  const previousTurn = await readEvents(await chat(project, prior));
  assert.equal(previousTurn.at(-1).state, 'completed');
  const previous = previousTurn.at(-1).contextUsage;
  assert.ok(previous);
  fixture.skipReads = false;
  requests.length = 0;

  const receiving = readEvents(await chat(project, goal));
  await Promise.race([
    fixture.summaryStarted.promise,
    receiving.then(() => assert.fail('the run ended before requesting a summary')),
  ]);

  const active = await call(project, 'GET', '/agent/runs/active');
  const { id, messageId } = active.data.run;
  assert.equal(active.data.run.contextUsage, undefined);
  assert.deepEqual((await call(project, 'GET', '/agent/context')).data.contextUsage, previous);
  const cancelled = await call(project, 'POST', `/agent/runs/${id}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.run.state, 'cancelled');
  const events = await receiving;
  assert.equal(events.at(-1).state, 'cancelled');
  assert.ok(events.every(event => !event.contextUsage && event.type !== 'context_usage'));

  assert.equal(requests.at(-1).isSummary, true, 'the cancelled summary does not dispatch another coordinator request');
  const saved = db.prepare('SELECT chat_id, steps, run_context_summary FROM chat_messages WHERE id=?').get(messageId);
  assert.equal(saved.run_context_summary, '');
  const chatHistory = db.prepare('SELECT summary, summary_msg_id FROM chats WHERE id=?').get(saved.chat_id);
  assert.equal(chatHistory.summary, '');
  assert.equal(chatHistory.summary_msg_id, 0);
  const tools = JSON.parse(saved.steps).filter(step => step.type === 'tool' && step.name === 'read_file' && step.status === 'end');
  assert.deepEqual(tools.map(step => step.input.path), files.slice(0, fixture.reading).map(file => file.name));
  const loaded = await call(project, 'GET', '/chat');
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.data.contextUsage, previous);
  assert.deepEqual(loaded.data.messages.slice(0, 3).map(message => message.content), [prior, finalAnswer, goal]);
});
