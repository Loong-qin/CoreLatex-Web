import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-draft-review-'));
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
const { projectDir } = await import('../src/config.js');
const { revertChangeset } = await import('../src/services/agent/changesets.js');
const { openAgentDraft, publishInterruptedDrafts } = await import('../src/services/agent/draftPersistence.js');
after(() => {
  resetDb();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

let serial = 0;
function fixture(confirmBeforeApply) {
  const db = getDb();
  const key = 'restart-' + ++serial;
  const userId = db.prepare("INSERT INTO users(username,password_hash) VALUES(?,'unused')").run(key).lastInsertRowid;
  const projectId = db.prepare('INSERT INTO projects(name,owner_id,public_id) VALUES(?,?,?)').run(key, userId, key).lastInsertRowid;
  const chatId = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(projectId, userId).lastInsertRowid;
  const setMode = enabled => db.prepare('INSERT OR REPLACE INTO settings(user_id,agent_config) VALUES(?,?)')
    .run(userId, JSON.stringify({ confirmBeforeApply: enabled }));
  setMode(confirmBeforeApply);
  const dir = projectDir(projectId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'main.tex');
  fs.writeFileSync(file, 'original');
  const ctx = {
    db, chatId, projectDir: dir, changesetBuffer: [], agentConfig: { confirmBeforeApply },
    user: db.prepare('SELECT * FROM users WHERE id=?').get(userId),
    project: db.prepare('SELECT * FROM projects WHERE id=?').get(projectId),
  };
  const draft = openAgentDraft(ctx);
  ctx.changesetBuffer.push({ path: 'main.tex', before: 'original', after: 'first' });
  draft.checkpoint();
  return { ctx, draft, setMode, file };
}

function restart({ ctx, file }, expectedText, autoApply = false) {
  resetDb();
  const db = getDb();
  assert.deepEqual(publishInterruptedDrafts(db), { publishedCount: 1, skippedCount: 0 });
  const rows = db.prepare(`SELECT c.id,c.applied,f.applied AS file_applied,f.after_content
    FROM changesets c JOIN changeset_files f ON f.changeset_id=c.id WHERE c.chat_id=? AND c.status='pending'`).all(ctx.chatId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].after_content, expectedText);
  assert.equal(rows[0].applied, Number(autoApply));
  assert.equal(rows[0].file_applied, Number(autoApply));
  assert.equal(fs.readFileSync(file, 'utf8'), autoApply ? expectedText : 'original');
  assert.deepEqual(publishInterruptedDrafts(db), { publishedCount: 0, skippedCount: 0 });
  return rows[0].id;
}

test('an interrupted revision of a pending proposal retains review and identity across a schema upgrade', () => {
  const f = fixture(true);
  const proposal = f.draft.publish();
  f.setMode(false);
  const next = { ...f.ctx, changesetBuffer: [], agentConfig: { confirmBeforeApply: false } };
  const continued = openAgentDraft(next);
  assert.equal(continued.resumed, true);
  next.changesetBuffer[0].after = 'revised';
  continued.checkpoint();
  // Old checkpoints only have the pending proposal link as evidence of required review.
  f.ctx.db.exec('ALTER TABLE agent_drafts DROP COLUMN requires_confirmation');
  assert.equal(restart(f, 'revised'), proposal.id);
});

test('editing an unpublished recovered draft keeps it pending even with automatic application enabled', () => {
  const f = fixture(false);
  const next = { ...f.ctx, changesetBuffer: [] };
  const continued = openAgentDraft(next);
  assert.equal(continued.resumed, true);
  next.changesetBuffer[0].after = 'continued';
  continued.checkpoint();
  restart(f, 'continued');
});

test('disabling confirmation cannot release a checkpoint already waiting for approval', () => {
  const f = fixture(true);
  f.setMode(false);
  restart(f, 'first');
});

test('enabling confirmation before restart also protects a new checkpoint', () => {
  const f = fixture(false);
  f.setMode(true);
  restart(f, 'first');
});

test('a new automatic draft still enters inline review after restart', () => {
  const f = fixture(false);
  f.ctx.changesetBuffer[0].after = 'second';
  f.draft.checkpoint();
  restart(f, 'second', true);
});

test('a read-only turn keeps the pending proposal, and a later draft in that chat uses its own mode', () => {
  const f = fixture(true);
  const first = f.draft.publish();
  f.setMode(false);
  const next = { ...f.ctx, changesetBuffer: [], agentConfig: { confirmBeforeApply: false } };
  const readOnly = openAgentDraft(next);
  assert.equal(readOnly.resumed, true);
  assert.deepEqual(readOnly.preserveCheckpoint(), { id: first.id, changed: false });
  assert.deepEqual(publishInterruptedDrafts(next.db), { publishedCount: 0, skippedCount: 0 });
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'original');
  revertChangeset(first.id, 'main.tex', 0);
  const fresh = openAgentDraft(next);
  assert.equal(fresh.resumed, false);
  next.changesetBuffer.push({ path: 'main.tex', before: 'original', after: 'new draft' });
  fresh.checkpoint();
  assert.notEqual(restart(f, 'new draft', true), first.id);
});
