import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-memory-numbering-'));
process.env.CORELATEX_DATA_DIR = root;
const { DB_PATH } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const {
  createProjectMemory, getProjectMemory, listProjectMemories, updateProjectMemory, buildProjectMemoryPrompt,
} = await import('../src/services/agent/projectMemory.js');
const { executeTool } = await import('../src/services/agent/tools.js');
const { buildToolDisplay } = await import('../src/services/agent/toolDisplay.js');

afterEach(() => {
  resetDb();
  fs.rmSync(DB_PATH, { force: true });
});

after(() => {
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function fixture() {
  const db = getDb();
  const userId = db.prepare("INSERT INTO users(username, password_hash) VALUES('owner', 'unused')").run().lastInsertRowid;
  const project = db.prepare('INSERT INTO projects(name, owner_id) VALUES(?, ?)');
  const [a, b] = ['Alpha', 'Beta'].map(name => project.run(name, userId).lastInsertRowid);
  const add = (projectId, title) => createProjectMemory(db, { projectId, title, content: 'original' });
  const a1 = add(a, 'Alpha first');
  const b1 = add(b, 'Beta first');
  const a2 = add(a, 'Alpha second');
  const b2 = add(b, 'Beta second');
  const ctx = { db, project: { id: b }, user: { id: userId }, presentation: {} };
  const save = input => executeTool('save_project_memory', input, ctx);
  return { db, a, b, a1, b1, a2, b2, ctx, save };
}

test('memory CRUD keeps global keys and stable project numbers across pinning and filtering', () => {
  const { db, b, a1, b1, a2, b2 } = fixture();
  const keys = rows => rows.map(({ id, seq }) => [id, seq]);
  assert.deepEqual(keys([a1, b1, a2, b2]), [[1, 1], [2, 1], [3, 2], [4, 2]]);
  assert.deepEqual(keys(listProjectMemories(db, b)), [[4, 2], [2, 1]]);
  const pinned = updateProjectMemory(db, { projectId: b, memoryId: b1.id, patch: { pinned: true } });
  assert.equal(pinned.seq, 1);
  assert.equal(getProjectMemory(db, b, b1.id).pinned, true);
  assert.deepEqual(keys(listProjectMemories(db, b)), [[2, 1], [4, 2]]);
  assert.deepEqual(keys(listProjectMemories(db, b, { query: 'second' })), [[4, 2]]);
});

test('agent reads, prompts and tool displays show project numbers even for filtered results', async () => {
  const { db, b, ctx } = fixture();
  const prompt = buildProjectMemoryPrompt(db, b);
  assert.match(prompt, /\[#1\].*Beta first/);
  assert.match(prompt, /\[#2\].*Beta second/);
  const input = { query: 'second' };
  const read = await executeTool('read_project_memory', input, ctx);
  for (const { items } of [read, ctx.presentation.memory]) {
    assert.deepEqual(items.map(m => [m.id, m.title]), [[2, 'Beta second']]);
  }
  const display = buildToolDisplay('read_project_memory', input, read, { meta: ctx.presentation });
  assert.match(display.items[0].label, /^#2\s.*Beta second/);
});

test('agent updates and deletes only by local number and never reuses a deleted number', async () => {
  const { db, a, b, a2, b1, b2, ctx, save } = fixture();
  // Beta #2 is the second memory, but database key 2 belongs to Beta #1.
  const edit = { id: 2, content: 'revised' };
  const updated = await save(edit);
  assert.equal(getProjectMemory(db, b, b2.id).content, 'revised');
  assert.equal(getProjectMemory(db, b, b1.id).content, 'original');
  for (const { memory, previous } of [updated, ctx.presentation.memory]) {
    assert.deepEqual([memory.id, previous.id, previous.title], [2, 2, b2.title]);
  }
  assert.match(buildToolDisplay('save_project_memory', edit, updated, { meta: ctx.presentation }).summary, /#2\b/);

  const remove = { action: 'delete', id: 2 };
  const deleted = await save(remove);
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.id, 2);
  assert.equal(ctx.presentation.memory.id, 2);
  assert.match(buildToolDisplay('save_project_memory', remove, deleted, { meta: ctx.presentation }).summary, /#2\b/);
  assert.equal(getProjectMemory(db, b, b2.id), null);
  assert.ok((await save(edit)).error);
  assert.ok((await save(remove)).error);
  assert.deepEqual(getProjectMemory(db, b, b1.id), b1);
  assert.deepEqual(getProjectMemory(db, a, a2.id), a2);

  const created = await save({ title: 'Beta third', content: 'new' });
  assert.equal(created.memory.id, 3);
  assert.equal(ctx.presentation.memory.memory.id, 3);
  const upsert = await save({ title: 'Beta third', content: 'newer' });
  assert.deepEqual([upsert.memory.id, upsert.previous.id], [3, 3]);
});

test('migration numbers existing memories by original id within each project and survives reopening', () => {
  const { db, a, b } = fixture();
  // Recreate the pre-upgrade schema with interleaved, non-contiguous IDs and a pinned newer row.
  db.exec(`
    DROP TRIGGER project_memory_assign_seq;
    DROP INDEX idx_project_memories_seq;
    ALTER TABLE project_memories DROP COLUMN seq;
    ALTER TABLE projects DROP COLUMN memory_seq;
    UPDATE project_memories SET id = id + 13, pinned = (id = 4);
    DELETE FROM project_memories WHERE id = 14;
  `);
  resetDb();
  const migrated = getDb();
  assert.deepEqual(listProjectMemories(migrated, b).map(m => [m.id, m.seq, m.title]), [
    [17, 2, 'Beta second'], [15, 1, 'Beta first'],
  ]);
  assert.equal(getProjectMemory(migrated, a, 16).seq, 1);
  const add = projectId => createProjectMemory(getDb(), { projectId, title: 'Added', content: 'after upgrade' });
  assert.equal(add(b).seq, 3);
  migrated.prepare('DELETE FROM project_memories WHERE project_id = ? AND seq IN (1, 3)').run(b);
  resetDb();
  assert.equal(getProjectMemory(getDb(), b, 17).seq, 2);
  assert.equal(add(b).seq, 4);
  assert.equal(add(a).seq, 2);
});
