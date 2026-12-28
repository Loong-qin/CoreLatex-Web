import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-chat-numbering-'));
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
const { createChat, ensureChat, listChats, getChatSummary, updateChatMeta } = await import('../src/services/agent/chatSessions.js');
const { deleteChatAfterCancellation } = await import('../src/services/agent/runs.js');

after(() => {
  resetDb();
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function fixture(tag) {
  const db = getDb();
  const user = db.prepare("INSERT INTO users(username, password_hash) VALUES(?, 'unused')");
  const [owner, editor] = ['owner', 'editor'].map(name => user.run(tag + name).lastInsertRowid);
  const project = db.prepare('INSERT INTO projects(name, owner_id) VALUES(?, ?)');
  const [shared, other] = ['Shared', 'Other'].map(name => project.run(name, owner).lastInsertRowid);
  db.prepare('INSERT INTO project_members(project_id, user_id) VALUES(?, ?)').run(shared, editor);
  return { db, owner, editor, shared, other };
}

test('chats are numbered per project and user while pinning and renaming preserve global IDs', () => {
  const { db, owner, editor, shared, other } = fixture('order');
  const first = ensureChat(db, shared, owner);
  const separate = createChat(db, other, owner);
  const colleague = ensureChat(db, shared, editor);
  const second = createChat(db, shared, owner);
  const chats = [first, separate, colleague, second];
  assert.deepEqual(chats.map(c => c.seq), [1, 1, 1, 2]);
  assert.equal(new Set(chats.map(c => c.id)).size, 4);
  assert.equal(ensureChat(db, shared, owner, first.id).seq, 1);
  assert.equal(getChatSummary(db, shared, owner, colleague.id), null);

  const order = () => listChats(db, shared, owner).map(c => [c.id, c.seq]);
  assert.deepEqual(order(), [[second.id, 2], [first.id, 1]]);
  updateChatMeta(db, shared, owner, first.id, { pinned: true });
  updateChatMeta(db, shared, owner, second.id, { title: 'Revised' });
  assert.deepEqual(order(), [[first.id, 1], [second.id, 2]]);
  const renamed = getChatSummary(db, shared, owner, second.id);
  assert.deepEqual([renamed.id, renamed.seq, renamed.title], [second.id, 2, 'Revised']);
  assert.equal(createChat(db, shared, editor).seq, 2);
  assert.equal(createChat(db, other, owner).seq, 2);
});

test('deleting the highest or last chat never recycles its number, even after reopening SQLite', async () => {
  const { db, owner, editor, shared } = fixture('delete');
  const first = createChat(db, shared, owner);
  const second = createChat(db, shared, owner);
  const colleague = createChat(db, shared, editor);
  await deleteChatAfterCancellation(second.id);
  const third = createChat(db, shared, owner);
  assert.equal(third.seq, 3);
  await deleteChatAfterCancellation(first.id);
  assert.equal(getChatSummary(db, shared, owner, third.id).seq, 3);
  await deleteChatAfterCancellation(third.id);
  assert.deepEqual(listChats(db, shared, owner), []);
  resetDb();
  const next = ensureChat(getDb(), shared, owner);
  assert.equal(next.seq, 4);
  assert.equal(getChatSummary(getDb(), shared, editor, colleague.id).seq, 1);
});

test('legacy sessions keep their messages and get numbers in creation order within each visible list', () => {
  const { db, owner, editor, shared, other } = fixture('upgrade');
  db.exec(`
    DROP TRIGGER chat_assign_seq;
    DROP INDEX idx_chats_project_user_seq;
    DROP TABLE chat_sequences;
    ALTER TABLE chats DROP COLUMN seq;
  `);
  const insert = db.prepare('INSERT INTO chats(id, project_id, user_id, pinned) VALUES(?, ?, ?, ?)');
  insert.run(29, shared, owner, 0);
  insert.run(30, other, owner, 0);
  insert.run(32, shared, editor, 0);
  insert.run(35, shared, owner, 1);
  db.prepare("INSERT INTO chat_messages(chat_id, role, content) VALUES(35, 'user', 'original message')").run();
  resetDb();
  const migrated = getDb();
  const chats = listChats(migrated, shared, owner);
  assert.deepEqual(chats.map(c => [c.id, c.seq]), [[35, 2], [29, 1]]);
  assert.equal(chats[0].lastMessagePreview, 'original message');
  assert.equal(getChatSummary(migrated, shared, editor, 32).seq, 1);
  assert.equal(getChatSummary(migrated, other, owner, 30).seq, 1);
  assert.equal(createChat(migrated, shared, owner).seq, 3);
});
