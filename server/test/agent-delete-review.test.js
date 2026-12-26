import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-delete-review-'));
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
const { projectDir } = await import('../src/config.js');
const { default: router } = await import('../src/routes/ai.js');
const changes = await import('../src/services/agent/changesets.js');
const { getPiTools } = await import('../src/services/agent/tools.js');
const { openAgentDraft, publishInterruptedDrafts } = await import('../src/services/agent/draftPersistence.js');
const { publishRunChangeset } = await import('../src/services/agent/deliveryPipeline.js');
const db = getDb();
const account = name => {
  const { lastInsertRowid } = db.prepare("INSERT INTO users(username,password_hash) VALUES(?,'unused')").run(name);
  return db.prepare('SELECT * FROM users WHERE id=?').get(lastInsertRowid);
};
const owner = account('delete-owner'), viewer = account('delete-viewer');
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = req.headers.viewer ? viewer : owner; next(); });
app.use('/api/projects', router);
app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(async () => {
  await new Promise(resolve => server.close(resolve));
  resetDb();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
let sequence = 0;
function fixture(files) {
  const key = 'delete-' + ++sequence;
  const id = db.prepare("INSERT INTO projects(name,owner_id,public_id) VALUES('Review',?,?)").run(owner.id, key).lastInsertRowid;
  db.prepare("INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,'viewer')").run(id, viewer.id);
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(id);
  const chatId = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(id, owner.id).lastInsertRowid;
  const dir = projectDir(id);
  const abs = name => path.join(dir, name);
  fs.mkdirSync(abs('_workspace'), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(abs(name)), { recursive: true });
    fs.writeFileSync(abs(name), contents);
  }
  const ctx = { user: owner, db, project, projectDir: dir, workspaceDir: abs('_workspace'), chatId,
    changesetBuffer: [], reads: new Map(), agentConfig: {} };
  const draft = openAgentDraft(ctx);
  const tools = getPiTools(ctx);
  const propose = name => tools.find(tool => tool.name === 'delete_file').execute('delete-' + name, { path: name });
  const copy = (workspacePath, targetPath) => tools.find(tool => tool.name === 'copy_to_project')
    .execute('copy-' + targetPath, { workspacePath, targetPath });
  const publish = (options = {}) => publishRunChangeset({ draft, ensureWriteAccess: () => true, ...options }).changeset;
  const request = async (route, body, status = 200, readOnly = false) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/projects/' + key + '/' + route,
      { headers: { 'content-type': 'application/json', ...(readOnly && { viewer: '1' }) },
        method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, route + ' ' + JSON.stringify(data));
    return data;
  };
  const send = (cid, action, ...args) => request('changesets/' + cid + '/' + action, ...args);
  const batch = (...args) => request('review/resolve-batch', ...args);
  const diff = (cid, file) => send(cid, 'diff?file=' + encodeURIComponent(file));
  const approve = async (cid, filePath) => {
    const { proposalRevision, reviewedContentHash } = await diff(cid, filePath);
    return { filePath, expectedRevision: proposalRevision, reviewedContentHash, confirmDeletion: true };
  };
  const preview = async (cid, file, side, info, status = 200) => {
    const query = new URLSearchParams({ file, side, revision: info.proposalRevision, hash: info.reviewedContentHash });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${key}/changesets/${cid}/preview?${query}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, status);
    if (status === 200) {
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('content-security-policy'), /sandbox/);
      assert.equal(res.headers.get('content-disposition'), 'attachment');
    }
    return { bytes, type: res.headers.get('content-type') };
  };
  return { id, abs, draft, ctx, propose, copy, publish, send, batch, diff, approve, preview };
}

const fileDecision = (filePath, info) => ({ filePath, confirmFile: true,
  expectedRevision: info.proposalRevision, reviewedContentHash: info.reviewedContentHash });

test('add, replace and delete expose only their real snapshot sides, even after the workspace changes', async () => {
  const old = Buffer.from([137, 80, 78, 71, 0, 2]);
  const next = Buffer.from([137, 80, 78, 71, 255, 1]);
  const pdf = Buffer.from('%PDF-1.4\nsource\n%%EOF');
  const name = '图/Fig 1+#.PNG', added = 'appendix/new.pdf';
  const f = fixture({ [name]: old, 'unused.png': old, 'notes.txt': 'v1',
    '_workspace/new.png': next, '_workspace/new.pdf': pdf });
  await f.copy('new.png', name);
  await f.copy('new.pdf', added);
  await f.propose('unused.png');
  f.ctx.changesetBuffer.push({ path: 'notes.txt', before: 'v1', after: 'v2' });
  f.draft.checkpoint();
  const cs = f.publish();
  assert.deepEqual(cs.files.map(r => r.fileReview), ['replace', 'add', 'delete', undefined]);
  assert.deepEqual(cs.files.map(r => r.applied), [false, false, false, true]);
  assert.deepEqual(fs.readFileSync(f.abs(name)), old);
  assert.equal(fs.existsSync(f.abs(added)), false);
  assert.equal(fs.readFileSync(f.abs('notes.txt'), 'utf8'), 'v2');
  fs.writeFileSync(f.abs('_workspace/new.png'), 'substituted');
  const replace = await f.diff(cs.id, name), create = await f.diff(cs.id, added), remove = await f.diff(cs.id, 'unused.png');
  assert.equal(replace.before, null);
  assert.equal(replace.after, null);
  assert.deepEqual(await f.preview(cs.id, name, 'before', replace), { bytes: old, type: 'image/png' });
  assert.deepEqual(await f.preview(cs.id, name, 'after', replace), { bytes: next, type: 'image/png' });
  assert.deepEqual(await f.preview(cs.id, added, 'after', create), { bytes: pdf, type: 'application/pdf' });
  await f.preview(cs.id, added, 'before', create, 404);
  assert.deepEqual((await f.preview(cs.id, 'unused.png', 'before', remove)).bytes, old);
  await f.preview(cs.id, 'unused.png', 'after', remove, 404);
  await f.preview(cs.id, name, 'after', create, 409);
  await f.preview(cs.id, name, 'other', replace, 400);
  await f.preview(cs.id, name, 'after', { ...replace, proposalRevision: 4 }, 409);
  await fixture({}).preview(cs.id, name, 'after', replace, 404);
  const decision = fileDecision(name, replace);
  await f.send(cs.id, 'apply', {}, 409);
  await f.send(cs.id, 'accept', {}, 409);
  await f.send(cs.id, 'apply', decision, 409);
  await f.send(cs.id, 'accept', decision, 403, true);
  for (const change of [{ confirmFile: false }, { confirmDeletion: true }, { filePath: added },
    { expectedRevision: undefined }, { reviewedContentHash: null }, { filePath: undefined }]) {
    await f.send(cs.id, 'accept', { ...decision, ...change }, 409);
  }
  await f.send(cs.id, 'accept', decision);
  assert.deepEqual(fs.readFileSync(f.abs(name)), next);
  await f.preview(cs.id, name, 'after', replace, 409);
  await f.send(cs.id, 'accept', decision, 409);
  await f.send(cs.id, 'accept', fileDecision(added, create));
  assert.deepEqual(fs.readFileSync(f.abs(added)), pdf);
  assert.deepEqual(fs.readFileSync(f.abs('unused.png')), old);
  assert.equal(openAgentDraft({ ...f.ctx, changesetBuffer: [] }).resumed, false);
});

test('the agent can clean up its workspace immediately without changing the replacement under review', async () => {
  const name = 'results.svg', working = '_workspace/' + name;
  const original = '<svg><title>Original</title></svg>';
  const proposed = '<svg><title>Revised</title></svg>';
  const f = fixture({ [name]: original, [working]: proposed });
  await f.copy(working, name);
  await f.propose(working);
  assert.equal(fs.existsSync(f.abs(working)), false);
  assert.equal(f.draft.version, 1);
  const cs = f.publish({ aborted: true });
  assert.deepEqual(cs.files.map(row => [row.filePath, row.fileReview, row.applied]), [[name, 'replace', false]]);
  assert.equal(fs.readFileSync(f.abs(name), 'utf8'), original);
  const info = await f.diff(cs.id, name);
  assert.equal((await f.preview(cs.id, name, 'before', info)).bytes.toString(), original);
  assert.equal((await f.preview(cs.id, name, 'after', info)).bytes.toString(), proposed);
  await f.send(cs.id, 'accept', fileDecision(name, info));
  assert.equal(fs.readFileSync(f.abs(name), 'utf8'), proposed);
});

test('a continuation keeps unapproved manuscript and figure snapshots together without installing them', async () => {
  const image = Buffer.from([0, 255, 1]);
  const f = fixture({ 'main.tex': 'disk source', '_workspace/new.png': image });
  f.ctx.changesetBuffer.push({ path: 'main.tex', before: 'disk source', after: 'proposed source' });
  f.draft.checkpoint();
  await f.copy('new.png', 'figure.png');
  const cs = f.publish({ confirmBeforeApply: true });
  const resumed = { ...f.ctx, changesetBuffer: [] };
  assert.equal(openAgentDraft(resumed).resumed, true);
  assert.deepEqual(resumed.changesetBuffer.map(item => item.after), ['proposed source', image.toString('base64')]);
  assert.equal(fs.existsSync(f.abs('figure.png')), false);
  const first = await f.diff(cs.id, 'figure.png');
  resumed.changesetBuffer[1].after = Buffer.from([0, 255, 2]).toString('base64');
  resumed.checkpointDraft();
  const revised = openAgentDraft({ ...f.ctx, changesetBuffer: [] });
  assert.equal(revised.publish().id, cs.id);
  await f.preview(cs.id, 'figure.png', 'after', first, 409);
  await f.send(cs.id, 'accept', fileDecision('figure.png', first), 409);
  assert.equal(fs.existsSync(f.abs('figure.png')), false);
});

test('restart cannot install a proposed image and a failed replacement restores the original', async () => {
  const name = 'plot.png';
  const original = Buffer.from([0, 1, 2]);
  const f = fixture({ [name]: original, '_workspace/new.png': Buffer.from([0, 3, 4]) });
  await f.copy('new.png', name);
  publishInterruptedDrafts(db);
  const [cs] = changes.listChangesets(f.id);
  assert.equal(cs.files[0].fileReview, 'replace');
  assert.equal(cs.files[0].applied, false);
  const decision = fileDecision(name, await f.diff(cs.id, name));
  db.exec(`CREATE TEMP TRIGGER fail_replace BEFORE UPDATE OF status ON changeset_files
    WHEN OLD.changeset_id=${cs.id} BEGIN SELECT RAISE(ABORT, 'reject replacement'); END`);
  try {
    const response = await f.send(cs.id, 'accept', decision, 500);
    assert.match(response.error, /reject replacement/);
  } finally { db.exec('DROP TRIGGER fail_replace'); }
  assert.deepEqual(fs.readFileSync(f.abs(name)), original);
  assert.equal(changes.getChangeset(cs.id).status, 'pending');
});

test('changed targets block file approval, and declining never overwrites current bytes', async () => {
  const f = fixture({ 'old.png': '', '_workspace/copy.png': Buffer.from([0, 1, 254]) });
  await f.copy('copy.png', 'old.png');
  await f.copy('copy.png', 'new.png');
  const cs = f.publish({ confirmBeforeApply: true });
  for (const path of ['old.png', 'new.png']) {
    const info = await f.diff(cs.id, path);
    assert.equal(info.fileReview, path === 'old.png' ? 'replace' : 'add');
    assert.equal(info.beforeBytes, 0);
    fs.writeFileSync(f.abs(path), 'human');
    await f.send(cs.id, 'accept', fileDecision(path, info), 409);
    const stale = await f.diff(cs.id, path);
    assert.equal(stale.conflict, true);
    assert.equal(stale.reviewedContentHash, undefined);
    await f.send(cs.id, 'revert', { filePath: path, expectedRevision: 0 });
    assert.equal(fs.readFileSync(f.abs(path), 'utf8'), 'human');
  }
});

test('text-encoded SVG and older applied binary proposals use the same side-by-side file review', async () => {
  const a = '<svg><title>before</title></svg>', b = '<svg><title>after</title></svg>';
  const f = fixture({ 'old.svg': a, 'past.png': 'new' });
  f.ctx.changesetBuffer.push({ path: 'old.svg', before: a, after: b, encoding: 'utf8' });
  f.draft.checkpoint();
  const cs = f.publish();
  const info = await f.diff(cs.id, 'old.svg');
  assert.equal(info.fileReview, 'replace');
  assert.equal(info.binary, true);
  assert.equal(fs.readFileSync(f.abs('old.svg'), 'utf8'), a);
  assert.deepEqual(await f.preview(cs.id, 'old.svg', 'after', info), { bytes: Buffer.from(b), type: 'image/svg+xml' });
  await f.send(cs.id, 'accept', fileDecision('old.svg', info));
  assert.equal(fs.readFileSync(f.abs('old.svg'), 'utf8'), b);
  const legacy = changes.createChangeset({ projectId: f.id, chatId: f.ctx.chatId,
    files: [{ path: 'past.png', before: Buffer.from('old').toString('base64'), after: Buffer.from('new').toString('base64'), encoding: 'base64' }] });
  db.prepare('UPDATE changeset_files SET applied=1 WHERE changeset_id=?').run(legacy.id);
  const pair = await f.diff(legacy.id, 'past.png');
  assert.equal((await f.preview(legacy.id, 'past.png', 'before', pair)).bytes.toString(), 'old');
  assert.equal((await f.preview(legacy.id, 'past.png', 'after', pair)).bytes.toString(), 'new');
  await f.send(legacy.id, 'revert', { filePath: 'past.png', expectedRevision: 0 });
  assert.equal(fs.readFileSync(f.abs('past.png'), 'utf8'), 'old');
});

test('keeping an installed legacy attachment retires only older installed versions of that project file', async () => {
  const name = 'plot.png';
  const f = fixture({ [name]: 'C', 'other.png': 'B' });
  const other = fixture({ [name]: 'B' });
  function proposal(project, path, before, after, applied) {
    const { id } = changes.createChangeset({ projectId: project.id, chatId: project.ctx.chatId,
      files: [{ path, before: Buffer.from(before).toString('base64'), after: Buffer.from(after).toString('base64'), encoding: 'base64' }] });
    if (applied) db.prepare('UPDATE changeset_files SET applied=1 WHERE changeset_id=?').run(id);
    return id;
  }
  const earlier = proposal(f, name, 'A', 'B', true);
  const unrelated = proposal(f, 'other.png', 'A', 'B', true);
  const elsewhere = proposal(other, name, 'A', 'B', true);
  const pending = proposal(f, name, 'C', 'D', false);
  const latest = proposal(f, name, 'B', 'C', true);
  assert.equal((await f.diff(earlier, name)).conflict, true);
  assert.equal((await f.diff(pending, name)).conflict, true);
  const original = fs.statSync(f.abs(name));
  await f.send(latest, 'accept', fileDecision(name, await f.diff(latest, name)));
  assert.equal(changes.getChangeset(latest).status, 'accepted');
  assert.equal(changes.getChangeset(earlier).status, 'reverted');
  for (const id of [unrelated, elsewhere, pending]) assert.equal(changes.getChangeset(id).status, 'pending');
  assert.ok((await f.diff(pending, name)).reviewedContentHash);
  assert.equal(fs.readFileSync(f.abs(name), 'utf8'), 'C');
  assert.equal(fs.statSync(f.abs(name)).ino, original.ino);
});

test('undoing installed legacy attachments still rolls back one version at a time', async () => {
  const filePath = 'plot.svg';
  const f = fixture({ [filePath]: 'C' });
  const ids = ['AB', 'BC'].map(([before, after]) => {
    const { id } = changes.createChangeset({ projectId: f.id, chatId: f.ctx.chatId,
      files: [{ path: filePath, before, after, encoding: 'utf8' }] });
    db.prepare('UPDATE changeset_files SET applied=1 WHERE changeset_id=?').run(id);
    return id;
  });
  for (const [id, original] of [[ids[1], 'B'], [ids[0], 'A']]) {
    assert.ok((await f.diff(id, filePath)).reviewedContentHash);
    await f.send(id, 'revert', { filePath, expectedRevision: 0 });
    assert.equal(fs.readFileSync(f.abs(filePath), 'utf8'), original);
  }
});

test('the real agent advertises delete_file, emits a review request and leaves the project intact', async () => {
  const { runAgent } = await import('../src/services/agent/agentLoop.js');
  const filePath = 'old.bin';
  const original = Buffer.from([0, 255, 128, 12, 1, 7]);
  const f = fixture({ [filePath]: original });
  const events = [];
  let calls = 0, advertised = false;
  app.post('/v1/chat/completions', (req, res) => {
    if (++calls > 4) return res.sendStatus(400);
    advertised ||= req.body.tools?.some(tool => tool.function.name === 'delete_file');
    const tool = calls === 1 ? { name: 'list_files', arguments: '{}' }
      : { name: 'delete_file', arguments: JSON.stringify({ path: filePath }) };
    const delta = calls <= 2
      ? { tool_calls: [{ index: 0, id: 'request-' + calls, type: 'function', function: tool }] }
      : { content: '已提交 old.bin 的删除提案，等待你确认。' };
    const chunk = choice => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...choice }] }) + '\n\n';
    res.type('text/event-stream').end(chunk({ delta }) +
      chunk({ delta: {}, finish_reason: calls <= 2 ? 'tool_calls' : 'stop' }) + 'data: [DONE]\n\n');
  });
  const content = '请删除正式项目文件 old.bin，提交给我审核。';
  const id = db.prepare("INSERT INTO chat_messages(chat_id,role,content) VALUES(?,'user',?)").run(f.ctx.chatId, content).lastInsertRowid;
  const result = await runAgent({ user: owner, project: f.ctx.project,
    chat: db.prepare('SELECT * FROM chats WHERE id=?').get(f.ctx.chatId),
    messages: [{ id, role: 'user', content }], emit: event => events.push(event),
    modelConfig: { provider: 'openai', model: 'delete-review', apiKey: 'synthetic',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', maxTokens: 8192, contextLength: 256000 } });
  assert.ok(advertised);
  const reply = db.prepare('SELECT content FROM chat_messages WHERE id=?').get(result.messageId);
  assert.equal(result.status, 'completed', reply?.content || JSON.stringify(events.slice(-3)));
  assert.equal(result.changeset.applied, false);
  assert.ok(events.some(e => e.type === 'changeset' && e.changeset.files[0].deletion));
  assert.match(reply.content, /待删除审核/);
  assert.deepEqual(fs.readFileSync(f.abs(filePath)), original);
});

test('real tool checkpoints text and binary removals, with independent explicit approval, rejection and exact undo', async () => {
  const image = Buffer.from([137, 80, 78, 71, 0, 255, 2, 41]);
  const name = '图表/Fig 5.png';
  const f = fixture({ [name]: image, 'old.tex': '原稿\r\n', 'empty.txt': '' });
  for (const filename of [name, 'old.tex', 'empty.txt']) await f.propose(filename);
  assert.equal(f.draft.version, 3);
  const cs = f.publish();
  assert.equal(cs.applied, false);
  assert.equal(cs.files.length, 3);
  assert.ok(cs.files.every(row => row.deletion && !row.applied && row.status === 'pending'));
  assert.deepEqual(fs.readFileSync(f.abs(name)), image);
  assert.equal(fs.readFileSync(f.abs('old.tex'), 'utf8'), '原稿\r\n');
  assert.equal((await f.diff(cs.id, 'old.tex')).before, '原稿\r\n');
  assert.equal((await f.diff(cs.id, 'empty.txt')).beforeBytes, 0);
  const binary = await f.diff(cs.id, name);
  assert.equal(binary.deletion, true);
  assert.equal(binary.beforeBytes, image.length);
  assert.equal(binary.before, null);
  const decision = await f.approve(cs.id, name);
  assert.ok(decision.reviewedContentHash);
  await f.send(cs.id, 'apply', {}, 409);
  await f.send(cs.id, 'apply', { filePath: name }, 409);
  await f.send(cs.id, 'accept', {}, 409);
  for (const change of [{ confirmDeletion: undefined }, { reviewedContentHash: null }, { expectedRevision: undefined },
    { expectedRevision: 1 }, { filePath: 'old.tex' }, { filePath: undefined }]) {
    await f.send(cs.id, 'accept', { ...decision, ...change }, 409);
  }
  await f.send(cs.id, 'accept', decision, 403, true);
  assert.deepEqual(fs.readFileSync(f.abs(name)), image);
  await f.send(cs.id, 'revert', { filePath: 'old.tex', expectedRevision: 0 });
  assert.equal(fs.readFileSync(f.abs('old.tex'), 'utf8'), '原稿\r\n');
  const { changeset } = await f.send(cs.id, 'accept', decision);
  assert.equal(changeset.status, 'pending');
  assert.equal(fs.existsSync(f.abs(name)), false);
  assert.equal(fs.existsSync(f.abs('empty.txt')), true);
  await f.send(cs.id, 'accept', decision, 409);
  await f.send(cs.id, 'restore', decision, 403, true);
  await f.send(cs.id, 'accept', await f.approve(cs.id, 'empty.txt'));
  assert.equal(fs.existsSync(f.abs('empty.txt')), false);
  assert.equal(changes.getChangeset(cs.id).status, 'accepted');
  await f.send(cs.id, 'restore', decision);
  assert.deepEqual(fs.readFileSync(f.abs(name)), image);
  await f.send(cs.id, 'restore', decision, 409);
  await f.send(cs.id, 'restore', { filePath: 'empty.txt', expectedRevision: 0 });
  assert.equal(fs.readFileSync(f.abs('empty.txt')).length, 0);
  assert.equal(changes.getChangeset(cs.id).status, 'reverted');
});

async function batchFiles(f, cs, action) {
  return Promise.all(cs.files.filter(row => row.fileReview).map(async ({ filePath, fileReview: kind, applied }) => {
    const entry = { id: cs.id, filePath, kind, applied, expectedRevision: cs.proposalRevision };
    if (action === 'revert' && !applied) return entry;
    const info = await f.diff(cs.id, filePath);
    assert.ok(info.reviewedContentHash);
    return { ...entry, reviewedContentHash: info.reviewedContentHash,
      ...(kind === 'delete' ? { confirmDeletion: true } : { confirmFile: true }) };
  }));
}

function assertBatchResults(result, body, status) {
  assert.deepEqual(result.fileResults, body.fileReviews.map(({ id, filePath, kind, expectedRevision }) =>
    ({ id, filePath, kind, expectedRevision, status })));
  assert.deepEqual(result.proposalResults, (body.proposals || []).map(entry => ({ ...entry, status })));
  assert.deepEqual(result.changesets, []);
}

test('batch approval deletes text, binary and empty files together and each deletion remains independently restorable', async () => {
  const originals = { '图/Fig 5.png': Buffer.from([0, 255, 12]), 'old.tex': '手稿\r\n', 'empty.txt': '' };
  const f = fixture(originals);
  for (const file of Object.keys(originals)) await f.propose(file);
  const cs = f.publish();
  const duplicate = changes.createChangeset({ projectId: f.id, files: [{ path: 'old.tex', before: originals['old.tex'], after: null }] });
  const body = { action: 'accept', files: [], fileReviews: await batchFiles(f, cs, 'accept') };
  await f.batch(body, 403, true);
  const result = await f.batch(body);
  assertBatchResults(result, body, 'accepted');
  assert.deepEqual(result.results, []);
  assert.equal(changes.getChangeset(duplicate.id).status, 'reverted');
  assert.ok(changes.getChangeset(cs.id).files.every(row => row.applied && row.status === 'accepted'));
  for (const file of Object.keys(originals)) assert.equal(fs.existsSync(f.abs(file)), false);
  await f.batch(body, 409);
  for (const { filePath, expectedRevision } of body.fileReviews) {
    await f.send(cs.id, 'restore', { filePath, expectedRevision });
    assert.deepEqual(fs.readFileSync(f.abs(filePath)), Buffer.from(originals[filePath]));
  }
  assert.equal(changes.getChangeset(cs.id).status, 'reverted');
});

const oldPlot = Buffer.from([0, 255, 1]), newPlot = Buffer.from([0, 255, 2, 3]);
async function mixedBatch(action) {
  const f = fixture({ 'main.tex': 'draft\n', 'notes.txt': 'notes', 'old.bib': 'entry',
    'plot.png': oldPlot, '_workspace/new.png': newPlot });
  await f.propose('old.bib');
  await f.copy('new.png', 'plot.png');
  await f.copy('new.png', 'figures/new.png');
  f.ctx.changesetBuffer.push({ path: 'main.tex', before: 'draft\n', after: 'revised\n' });
  f.draft.checkpoint();
  const cs = f.publish();
  const proposal = changes.createChangeset({ projectId: f.id, files: [{ path: 'notes.txt', before: 'notes', after: 'new notes' }] });
  const files = [{ filePath: 'main.tex', ...changes.getReviewSnapshot(f.id, 'main.tex') }];
  const fileReviews = await batchFiles(f, cs, action);
  const proposals = [{ id: proposal.id, filePath: 'notes.txt', expectedRevision: 0 }];
  return { f, body: { action, files, reconcile: true, fileReviews, proposals } };
}

test('batch approval includes an edited manuscript, a pending text proposal, deletion, replacement and addition', async () => {
  const { f, body } = await mixedBatch('accept');
  body.files[0].edits = [{ baseFrom: 1, baseTo: 1, docFrom: 1, docTo: 1, editedText: 'final\n' }];
  const result = await f.batch(body);
  assertBatchResults(result, body, 'accepted');
  assert.equal(result.results[0].resolved, true);
  assert.equal(result.results[0].current, 'final\n');
  assert.equal(fs.readFileSync(f.abs('main.tex'), 'utf8'), 'final\n');
  assert.equal(fs.readFileSync(f.abs('notes.txt'), 'utf8'), 'new notes');
  assert.equal(fs.existsSync(f.abs('old.bib')), false);
  for (const file of ['plot.png', 'figures/new.png']) assert.deepEqual(fs.readFileSync(f.abs(file)), newPlot);
  assert.equal(changes.getReviewBase(f.id, 'main.tex'), null);
});

test('batch approval blocks a deletion on overlapping text edits and preserves independent edits when merging', async () => {
  const before = 'title\ncontext\noriginal\n', after = 'title\ncontext\nproposal\n';
  const f = fixture({ 'old.tex': 'source', 'main.tex': before });
  await f.propose('old.tex');
  f.ctx.changesetBuffer.push({ path: 'main.tex', before, after });
  f.draft.checkpoint();
  const cs = f.publish({ confirmBeforeApply: true });
  const body = { action: 'accept', files: [], fileReviews: await batchFiles(f, cs, 'accept'),
    proposals: [{ id: cs.id, filePath: 'main.tex', expectedRevision: cs.proposalRevision }] };
  const conflict = 'title\ncontext\nauthor\n';
  fs.writeFileSync(f.abs('main.tex'), conflict);
  await f.batch(body, 409);
  assert.deepEqual(changes.getChangeset(cs.id), cs);
  assert.equal(fs.readFileSync(f.abs('old.tex'), 'utf8'), 'source');
  assert.equal(fs.readFileSync(f.abs('main.tex'), 'utf8'), conflict);
  const independent = 'author title\ncontext\noriginal\n';
  fs.writeFileSync(f.abs('main.tex'), independent);
  assertBatchResults(await f.batch(body), body, 'accepted');
  assert.equal(fs.existsSync(f.abs('old.tex')), false);
  assert.equal(fs.readFileSync(f.abs('main.tex'), 'utf8'), 'author title\ncontext\nproposal\n');
  assert.equal((await f.diff(cs.id, 'main.tex')).before, independent);
});

test('batch approval charges the owner for net byte growth across deletions and binary additions', async () => {
  const f = fixture({ 'old.txt': '1234', '_workspace/new.png': newPlot });
  await f.propose('old.txt');
  await f.copy('new.png', 'new.png');
  await f.copy('new.png', 'extra.png');
  const cs = f.publish();
  const fileReviews = await batchFiles(f, cs, 'accept');
  const limited = account('batch-limited');
  db.prepare('UPDATE users SET storage_quota_bytes=0 WHERE id=?').run(limited.id);
  db.prepare('UPDATE projects SET owner_id=? WHERE id=?').run(limited.id, f.id);
  db.prepare("INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,'editor')").run(f.id, owner.id);
  const body = { action: 'accept', files: [], fileReviews };
  assert.match((await f.batch(body, 403)).error, /存储空间/);
  assert.deepEqual(changes.getChangeset(cs.id), cs);
  assert.equal(fs.readFileSync(f.abs('old.txt'), 'utf8'), '1234');
  for (const file of ['new.png', 'extra.png']) assert.equal(fs.existsSync(f.abs(file)), false);
  // Replacing four bytes with four bytes must fit even though the base64 string is longer.
  const result = await f.batch({ ...body, fileReviews: fileReviews.slice(0, 2) });
  assert.equal(fs.existsSync(f.abs('old.txt')), false);
  assert.deepEqual(fs.readFileSync(f.abs('new.png')), newPlot);
  assert.equal(fs.existsSync(f.abs('extra.png')), false);
  assert.deepEqual(result.changesets[0].files.filter(row => row.status === 'pending').map(row => row.filePath), ['extra.png']);
});

test('batch revert undoes applied text and discards unapplied proposals without touching the author’s current files', async () => {
  const { f, body } = await mixedBatch('revert');
  const manual = { 'notes.txt': 'manual notes', 'old.bib': 'manual entry', 'plot.png': 'manual plot', 'figures/new.png': 'manual figure' };
  for (const [file, content] of Object.entries(manual)) {
    fs.mkdirSync(path.dirname(f.abs(file)), { recursive: true });
    fs.writeFileSync(f.abs(file), content);
  }
  const result = await f.batch(body);
  assertBatchResults(result, body, 'reverted');
  assert.equal(fs.readFileSync(f.abs('main.tex'), 'utf8'), 'draft\n');
  for (const [file, content] of Object.entries(manual)) assert.equal(fs.readFileSync(f.abs(file), 'utf8'), content);
  for (const { id } of [body.fileReviews[0], ...body.proposals]) assert.equal(changes.getChangeset(id).status, 'reverted');
});

test('batch file decisions require the original project, revision, kind, applied state, hash and corresponding confirmation', async () => {
  const f = fixture({ 'a.tex': 'same', 'b.tex': 'same' });
  for (const file of ['a.tex', 'b.tex']) await f.propose(file);
  const cs = f.publish();
  const [first, second] = await batchFiles(f, cs, 'accept');
  const body = { action: 'accept', files: [], fileReviews: [first, second] };
  const other = fixture({ 'b.tex': 'same' });
  await other.propose('b.tex');
  const [foreign] = await batchFiles(other, other.publish(), 'accept');
  await f.batch({ ...body, fileReviews: [first, foreign] }, 404);
  await f.batch({ ...body, fileReviews: [first, first] }, 400);
  for (const patch of [{ kind: 'replace' }, { applied: true }, { expectedRevision: undefined }, { expectedRevision: 1 },
    { confirmDeletion: undefined }, { confirmFile: true }, { reviewedContentHash: undefined }, { reviewedContentHash: first.reviewedContentHash }]) {
    await f.batch({ ...body, fileReviews: [first, { ...second, ...patch }] }, 409);
  }
  db.prepare("UPDATE projects SET main_file='b.tex' WHERE id=?").run(f.id);
  await f.batch(body, 403);
  db.prepare("UPDATE projects SET main_file='main.tex' WHERE id=?").run(f.id);
  fs.writeFileSync(f.abs('b.tex'), 'changed');
  await f.batch(body, 409);
  assert.equal(changes.getChangeset(foreign.id).status, 'pending');
  assert.ok(changes.getChangeset(cs.id).files.every(row => row.status === 'pending' && !row.applied));
  const revert = { action: 'revert', files: [], fileReviews: await batchFiles(f, cs, 'revert') };
  assertBatchResults(await f.batch(revert), revert, 'reverted');
  assert.equal(fs.readFileSync(f.abs('a.tex'), 'utf8'), 'same');
  assert.equal(fs.readFileSync(f.abs('b.tex'), 'utf8'), 'changed');
  assert.equal(fs.readFileSync(other.abs('b.tex'), 'utf8'), 'same');
});

test('batch deletion rolls back earlier moves and preserves a save made while staging the next deletion', async t => {
  const f = fixture({ 'first.tex': 'first', 'second.tex': 'second' });
  for (const file of ['first.tex', 'second.tex']) await f.propose(file);
  const cs = f.publish();
  const fileReviews = await batchFiles(f, cs, 'accept');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === f.abs('second.tex')) fs.writeFileSync(from, 'concurrent save');
    return rename(from, to);
  });
  await f.batch({ action: 'accept', files: [], fileReviews }, 409);
  assert.equal(fs.readFileSync(f.abs('first.tex'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(f.abs('second.tex'), 'utf8'), 'concurrent save');
  assert.deepEqual(changes.getChangeset(cs.id), cs);
});

function recoveryJournal(f, result) {
  assert.match(result.error, /文件回滚失败/);
  const journal = fs.readdirSync(f.abs('.build')).find(name => name.startsWith('.changeset-'));
  assert.ok(journal && result.error.includes(journal));
  return f.abs('.build/' + journal);
}

test('rollback keeps a recreated deletion target and its original in the journal', async t => {
  const f = fixture({ 'first.tex': 'first', 'second.tex': 'second' });
  for (const name of ['first.tex', 'second.tex']) await f.propose(name);
  const cs = f.publish();
  const fileReviews = await batchFiles(f, cs, 'accept');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === f.abs('second.tex')) {
      fs.writeFileSync(f.abs('first.tex'), 'author recreated', { flag: 'wx' });
      fs.writeFileSync(from, 'concurrent save');
    }
    return rename(from, to);
  });
  const result = await f.batch({ action: 'accept', files: [], fileReviews }, 500);
  assert.equal(fs.readFileSync(f.abs('first.tex'), 'utf8'), 'author recreated');
  assert.equal(fs.readFileSync(f.abs('second.tex'), 'utf8'), 'concurrent save');
  assert.equal(fs.readFileSync(path.join(recoveryJournal(f, result), '0.before'), 'utf8'), 'first');
  assert.deepEqual(changes.getChangeset(cs.id), cs);
});

for (const fallback of [false, true]) {
  test('replacement preserves a save between backup and ' + (fallback ? 'exclusive copy' : 'link'), async t => {
    const f = fixture({ 'plot.png': oldPlot, '_workspace/new.png': newPlot });
    await f.copy('new.png', 'plot.png');
    const cs = f.publish();
    const fileReviews = await batchFiles(f, cs, 'accept');
    const link = fs.linkSync;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === f.abs('plot.png') && from.endsWith('.after')) fs.writeFileSync(to, 'author save', { flag: 'wx' });
      if (fallback) throw Object.assign(new Error('no links'), { code: 'ENOTSUP' });
      return link(from, to);
    });
    const result = await f.batch({ action: 'accept', files: [], fileReviews }, 500);
    assert.equal(fs.readFileSync(f.abs('plot.png'), 'utf8'), 'author save');
    assert.deepEqual(fs.readFileSync(path.join(recoveryJournal(f, result), '0.before')), oldPlot);
    assert.deepEqual(changes.getChangeset(cs.id), cs);
  });
}

for (const scenario of ['addition', 'replacement', 'save during rollback']) {
  test('rollback preserves an author edit after installation: ' + scenario, async t => {
    const adding = scenario === 'addition';
    const f = fixture({ '_workspace/new.png': newPlot, 'stop.tex': 'stop', ...(!adding && { 'plot.png': oldPlot }) });
    await f.copy('new.png', 'plot.png');
    await f.propose('stop.tex');
    const cs = f.publish();
    const fileReviews = await batchFiles(f, cs, 'accept');
    const rename = fs.renameSync;
    const plot = f.abs('plot.png');
    const edited = Buffer.from([0, 255, 3, 4]);
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === f.abs('stop.tex')) {
        assert.deepEqual(fs.readFileSync(plot), newPlot);
        if (scenario !== 'save during rollback') fs.writeFileSync(plot, edited);
        fs.writeFileSync(from, 'concurrent save');
      } else if (from === plot && to.endsWith('.rollback') && scenario === 'save during rollback') {
        fs.writeFileSync(plot, edited);
      }
      return rename(from, to);
    });
    const result = await f.batch({ action: 'accept', files: [], fileReviews }, 500);
    assert.deepEqual(fs.readFileSync(plot), edited);
    assert.equal(fs.readFileSync(f.abs('stop.tex'), 'utf8'), 'concurrent save');
    const journal = recoveryJournal(f, result);
    if (!adding) assert.deepEqual(fs.readFileSync(path.join(journal, '0.before')), oldPlot);
    assert.deepEqual(changes.getChangeset(cs.id), cs);
  });
}

test('batch revert of a legacy installed asset requires a verified preview and leaves a pending deletion on disk', async () => {
  const f = fixture({ 'plot.png': newPlot, 'old.tex': 'source' });
  const { id } = changes.createChangeset({ projectId: f.id, files: [
    { path: 'old.tex', before: 'source', after: null },
    { path: 'plot.png', before: oldPlot.toString('base64'), after: newPlot.toString('base64'), encoding: 'base64' },
  ] });
  db.prepare("UPDATE changeset_files SET applied=1 WHERE changeset_id=? AND file_path='plot.png'").run(id);
  const [deletion, installed] = await batchFiles(f, changes.getChangeset(id), 'revert');
  const body = { action: 'revert', files: [], fileReviews: [deletion, installed] };
  for (const patch of [{ confirmFile: undefined }, { reviewedContentHash: undefined }, { applied: false }]) {
    await f.batch({ ...body, fileReviews: [deletion, { ...installed, ...patch }] }, 409);
  }
  assert.deepEqual(fs.readFileSync(f.abs('plot.png')), newPlot);
  assertBatchResults(await f.batch(body), body, 'reverted');
  assert.deepEqual(fs.readFileSync(f.abs('plot.png')), oldPlot);
  assert.equal(fs.readFileSync(f.abs('old.tex'), 'utf8'), 'source');
});

function assertMixedPending(f, body, current = 'revised\n') {
  for (const { id } of [body.fileReviews[0], ...body.proposals]) {
    assert.ok(changes.getChangeset(id).files.every(row => row.status === 'pending' && row.applied === (row.filePath === 'main.tex')));
  }
  assert.equal(fs.readFileSync(f.abs('main.tex'), 'utf8'), current);
  assert.equal(fs.readFileSync(f.abs('notes.txt'), 'utf8'), 'notes');
  assert.equal(fs.readFileSync(f.abs('old.bib'), 'utf8'), 'entry');
  assert.deepEqual(fs.readFileSync(f.abs('plot.png')), oldPlot);
  assert.equal(fs.existsSync(f.abs('figures/new.png')), false);
}

test('batch reconciliation of a stale manuscript synchronizes only, with no file or proposal decisions', async () => {
  const { f, body } = await mixedBatch('accept');
  const current = 'author\n' + body.files[0].current;
  fs.writeFileSync(f.abs('main.tex'), current);
  const result = await f.batch(body);
  assert.equal(result.synchronized, true);
  assert.equal(result.results[0].resolved, false);
  assert.deepEqual(result.fileResults, []);
  assert.deepEqual(result.proposalResults, []);
  assertMixedPending(f, body, current);
});

test('batch approval rechecks untouched manuscript bytes and preserves an unrelated file created during staging', async t => {
  const { f, body } = await mixedBatch('accept');
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('no links'), { code: 'ENOTSUP' }); });
  const copy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (from, to, flags) => {
    assert.equal(flags, fs.constants.COPYFILE_EXCL);
    copy(from, to, flags);
    if (to === f.abs('figures/new.png')) {
      fs.writeFileSync(f.abs('main.tex'), 'concurrent save\n');
      fs.writeFileSync(f.abs('figures/author.png'), 'author figure');
    }
  });
  await f.batch(body, 409);
  assertMixedPending(f, body, 'concurrent save\n');
  assert.equal(fs.readFileSync(f.abs('figures/author.png'), 'utf8'), 'author figure');
});

test('batch validation and database failures leave all file types, proposals and text review state intact', async () => {
  const { f, body } = await mixedBatch('accept');
  await f.batch({ ...body, proposals: [{ ...body.proposals[0], expectedRevision: 1 }] }, 409);
  assertMixedPending(f, body);
  const [deletion, ...other] = body.fileReviews;
  const { id, filePath, expectedRevision } = deletion;
  await f.batch({ ...body, fileReviews: other, proposals: [{ id, filePath, expectedRevision }] }, 409);
  assertMixedPending(f, body);
  db.exec("CREATE TEMP TRIGGER reject_batch BEFORE UPDATE OF status ON changeset_files WHEN NEW.file_path='figures/new.png' BEGIN SELECT RAISE(ABORT,'failed batch commit'); END");
  try { assert.match((await f.batch(body, 500)).error, /failed batch commit/); }
  finally { db.exec('DROP TRIGGER reject_batch'); }
  assertMixedPending(f, body);
  assert.equal(fs.existsSync(f.abs('figures')), false);
  assert.deepEqual({ filePath: 'main.tex', ...changes.getReviewSnapshot(f.id, 'main.tex') }, body.files[0]);
  assertBatchResults(await f.batch(body), body, 'accepted');
});

test('eleven figures in one run can be kept, deleted or left pending independently', async () => {
  const names = ['Fig5.pdf', 'image.png', ...Array.from({ length: 9 }, (_, i) => '图/J' + (i + 1) * 30 + '.png')];
  const files = Object.fromEntries(names.map((name, i) => [name, Buffer.from([0xff, 0, i, 0xff])]));
  const f = fixture(files);
  for (const name of names) await f.propose(name);
  const cs = f.publish();
  assert.equal(cs.files.length, 11);
  assert.ok(names.every(name => fs.existsSync(f.abs(name))));
  const first = await f.approve(cs.id, names[0]);
  await f.send(cs.id, 'accept', first);
  await f.send(cs.id, 'revert', { filePath: names[1], expectedRevision: 0 });
  await f.send(cs.id, 'accept', await f.approve(cs.id, names[10]));
  await f.send(cs.id, 'restore', first);
  const rows = changes.listChangesets(f.id)[0].files;
  assert.equal(rows.filter(row => row.status === 'pending').length, 8);
  assert.equal(fs.existsSync(f.abs(names[10])), false);
  for (const name of names.slice(0, 10)) assert.deepEqual(fs.readFileSync(f.abs(name)), files[name]);
});

test('same bytes in different files cannot share approval, edits, replacement and main-file changes invalidate approval', async () => {
  const f = fixture({ 'a.tex': 'A', 'b.tex': 'A' });
  await f.propose('a.tex');
  await f.propose('b.tex');
  const cs = f.publish({ confirmBeforeApply: true });
  const approval = await f.approve(cs.id, 'a.tex');
  await f.send(cs.id, 'accept', { ...approval, filePath: 'b.tex' }, 409);
  db.prepare("UPDATE projects SET main_file='a.tex' WHERE id=?").run(f.id);
  await f.send(cs.id, 'accept', approval, 403);
  db.prepare("UPDATE projects SET main_file='main.tex' WHERE id=?").run(f.id);
  fs.writeFileSync(f.abs('a.tex'), 'manual');
  await f.send(cs.id, 'accept', approval, 409);
  const preview = await f.diff(cs.id, 'a.tex');
  assert.equal(preview.conflict, true);
  assert.equal(preview.reviewedContentHash, undefined);
  await f.send(cs.id, 'revert', { filePath: 'a.tex', expectedRevision: 0 });
  assert.equal(fs.readFileSync(f.abs('a.tex'), 'utf8'), 'manual');
  const b = await f.approve(cs.id, 'b.tex');
  await f.send(cs.id, 'accept', b);
  fs.writeFileSync(f.abs('b.tex'), 'new file');
  await f.send(cs.id, 'restore', b, 409);
  assert.equal(fs.readFileSync(f.abs('b.tex'), 'utf8'), 'new file');
});

test('normal edits in a mixed changeset keep their own review rules and cannot approve a deletion', async () => {
  const f = fixture({ 'a.tex': 'A', 'old.md': 'notes' });
  await f.propose('old.md');
  f.ctx.changesetBuffer.push({ path: 'a.tex', before: 'A', after: 'B' });
  f.draft.checkpoint();
  const cs = f.publish();
  assert.equal(fs.readFileSync(f.abs('a.tex'), 'utf8'), 'B');
  assert.equal(fs.readFileSync(f.abs('old.md'), 'utf8'), 'notes');
  assert.equal(cs.files.find(r => r.filePath === 'a.tex').applied, true);
  assert.equal(cs.files.find(r => r.deletion).applied, false);
  await f.send(cs.id, 'accept', {}, 409);
  await f.send(cs.id, 'revert', { filePath: 'a.tex', expectedRevision: 0 });
  assert.equal(fs.readFileSync(f.abs('a.tex'), 'utf8'), 'A');
  assert.equal(openAgentDraft({ ...f.ctx, changesetBuffer: [] }).resumed, false);
  assert.equal(changes.getChangeset(cs.id).status, 'pending');
  await f.send(cs.id, 'accept', await f.approve(cs.id, 'old.md'));
  assert.equal(fs.existsSync(f.abs('old.md')), false);
});

test('pending edits must be reviewed first, and a decision cannot be used in another project', async () => {
  const f = fixture({ 'old.tex': 'v1' });
  const other = fixture({ 'old.tex': 'v2' });
  const edit = changes.createChangeset({ projectId: f.id, chatId: f.ctx.chatId,
    files: [{ path: 'old.tex', before: 'v1', after: 'v2' }] });
  changes.applyChangeset(edit.id);
  await f.propose('old.tex');
  const deletion = f.publish();
  const blocked = await f.diff(deletion.id, 'old.tex');
  assert.equal(blocked.conflict, true);
  assert.match(blocked.conflictReason, /未决修改/);
  await f.send(deletion.id, 'accept', await f.approve(deletion.id, 'old.tex'), 409);
  assert.equal(fs.readFileSync(f.abs('old.tex'), 'utf8'), 'v2');
  await f.send(edit.id, 'accept', { filePath: 'old.tex', expectedRevision: 0 });
  const decision = await f.approve(deletion.id, 'old.tex');
  assert.ok(decision.reviewedContentHash);
  await other.send(deletion.id, 'accept', decision, 404);
  await f.send(deletion.id, 'accept', decision);
  await other.send(deletion.id, 'restore', decision, 404);
  assert.equal(fs.existsSync(f.abs('old.tex')), false);
  assert.equal(fs.readFileSync(other.abs('old.tex'), 'utf8'), 'v2');
});

test('confirming one deletion cancels only duplicate proposals for that exact path', async () => {
  const f = fixture({ fig: 'source' });
  await f.propose('fig');
  const cs = f.publish();
  const duplicate = changes.createChangeset({ projectId: f.id, chatId: f.ctx.chatId,
    files: [{ path: 'fig', before: 'source', after: null }] });
  const stale = await f.approve(duplicate.id, 'fig');
  // This combination can exist on a case-sensitive volume. A pending
  // creation has no disk file, so the same test runs on Windows too.
  const edit = changes.createChangeset({ projectId: f.id, chatId: f.ctx.chatId,
    files: [{ path: 'FIG/plot.tex', before: null, after: 'plot' }] });
  const decision = await f.approve(cs.id, 'fig');
  await f.send(cs.id, 'accept', decision);
  assert.equal(changes.getChangeset(edit.id).status, 'pending');
  assert.equal(changes.getChangeset(duplicate.id).status, 'reverted');
  await f.send(cs.id, 'restore', decision);
  await f.send(duplicate.id, 'accept', stale, 409);
  assert.equal(fs.readFileSync(f.abs('fig'), 'utf8'), 'source');
});

test('a later edit that was already undone cannot block recovery of the original', async () => {
  const name = 'notes.txt';
  const f = fixture({ [name]: 'saved' });
  await f.propose(name);
  const cs = f.publish();
  const edit = changes.createChangeset({ projectId: f.id, chatId: f.ctx.chatId,
    files: [{ path: name, before: 'saved', after: 'changed' }] });
  changes.applyChangeset(edit.id);
  assert.equal((await f.diff(cs.id, name)).conflict, true);
  await f.send(edit.id, 'revert', { filePath: name, expectedRevision: 0 });
  const decision = await f.approve(cs.id, name);
  await f.send(cs.id, 'accept', decision);
  await f.send(cs.id, 'restore', decision);
  assert.equal(fs.readFileSync(f.abs(name), 'utf8'), 'saved');
});

test('failed database commits roll the deletion and the restore back without losing bytes', async () => {
  const name = 'notes.txt';
  const f = fixture({ [name]: '手稿\r\n' });
  await f.propose(name);
  const cs = f.publish();
  const decision = await f.approve(cs.id, name);
  async function failCommit(action) {
    db.exec(`CREATE TEMP TRIGGER fail_review BEFORE UPDATE OF status ON changeset_files
      WHEN OLD.changeset_id = ${cs.id} BEGIN SELECT RAISE(ABORT, 'simulated rollback'); END`);
    try {
      const err = await f.send(cs.id, action, decision, 500);
      assert.match(err.error, /simulated rollback/);
    } finally { db.exec('DROP TRIGGER fail_review'); }
  }
  await failCommit('accept');
  assert.equal(fs.readFileSync(f.abs(name), 'utf8'), '手稿\r\n');
  assert.equal(changes.getChangeset(cs.id).status, 'pending');
  await f.send(cs.id, 'accept', decision);
  await failCommit('restore');
  assert.equal(fs.existsSync(f.abs(name)), false);
  assert.equal(changes.getChangeset(cs.id).status, 'accepted');
  await f.send(cs.id, 'restore', decision);
  assert.equal(fs.readFileSync(f.abs(name), 'utf8'), '手稿\r\n');
});

test('stopped, failed and recovered runs leave originals intact until review', async () => {
  for (const flags of [{ aborted: true }, { runFailed: true }, { restart: true }]) {
    const f = fixture({ 'old.bib': 'record' });
    await f.propose('old.bib');
    if (flags.restart) publishInterruptedDrafts(db);
    else f.publish(flags);
    const [cs] = changes.listChangesets(f.id);
    assert.equal(cs.files[0].deletion, true);
    assert.equal(cs.files[0].applied, false);
    assert.equal(cs.status, 'pending');
    assert.equal(fs.readFileSync(f.abs('old.bib'), 'utf8'), 'record');
  }
});
