import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { api, registerAndLogin, startTestServer } from './helpers.js';
import { BUILTIN_STYLE_PRESETS } from '../src/services/builtinStylePresets.js';

const personalBase = '/api/style-presets';
const adminBase = '/api/admin/style-presets';
const emptyActive = { text: null, image: null, table: null };
const defaultRevisions = { text: 5, image: 1, table: 2 };
const originals = BUILTIN_STYLE_PRESETS.map(style => ({ ...style, source: 'builtin', status: 'approved',
  revision: defaultRevisions[style.category] }));
const defaultActive = Object.fromEntries(originals.map(({ category, id }) => [category, id]));
let server, admin, member, getActiveStylePresets, resetDb;
const personal = (method, suffix = '', body, token = member.token) => api(server.baseUrl, method, personalBase + suffix, { token, body });
const manage = (method, suffix = '', body, token = admin.token) => api(server.baseUrl, method, adminBase + suffix, { token, body });
const activeFor = user => ({ ...emptyActive, ...Object.fromEntries(getActiveStylePresets(user.user.id).map(({ category, id }) => [category, id])) });

before(async () => {
  server = await startTestServer();
  admin = await registerAndLogin(server.baseUrl, 'styles-admin');
  member = await registerAndLogin(server.baseUrl, 'styles-member');
  ({ getActiveStylePresets } = await import('../src/services/stylePresets.js'));
  ({ resetDb } = await import('../src/db.js'));
});

after(async () => {
  resetDb?.();
  await server?.close();
});

test('all new accounts use all three approved original guides without visiting settings', async () => {
  assert.equal((await manage('GET', '', undefined, '')).status, 401);
  assert.equal((await manage('GET', '', undefined, member.token)).status, 403);
  assert.equal((await personal('GET', '', undefined, '')).status, 401);
  assert.equal((await personal('POST', '', {}, '')).status, 401);
  const { status, data } = await manage('GET');
  assert.equal(status, 200);
  assert.deepEqual(data.active, emptyActive);
  assert.deepEqual(data.styles, originals);
  assert.equal(defaultActive.text, 'builtin-academic-prose-v1');
  for (const user of [member, admin]) {
    assert.deepEqual(new Set(getActiveStylePresets(user.user.id)), new Set(originals));
    assert.deepEqual((await personal('GET', '', undefined, user.token)).data, { styles: originals, active: defaultActive });
  }
  const text = originals.find(style => style.category === 'text');
  assert.equal((await manage('POST', `/${text.id}/approve`, { revision: text.revision }, member.token)).status, 403);
  assert.equal((await personal('PUT', '/active/image', { styleId: text.id })).status, 400);
  assert.equal((await personal('PUT', `/${text.id}`, text)).status, 404);
  assert.equal((await personal('POST', '', text)).status, 400);
  assert.deepEqual(getActiveStylePresets(), []);
  assert.deepEqual(getActiveStylePresets(Number.MAX_SAFE_INTEGER), []);
});

test('private category overrides and explicit opt-outs remain independent after reopening the database', async () => {
  const first = await personal('POST', '', { category: 'image', name: '黑白插图', instructions: '统一线宽。',
    active: true, userId: admin.user.id });
  assert.equal(first.status, 201);
  const firstStyle = first.data.styles.find(style => style.category === 'image' && style.source === 'custom');
  assert.equal(firstStyle.status, 'approved');
  assert.deepEqual(first.data.active, defaultActive);
  const second = await personal('POST', '', { category: 'image', name: '多组数据', instructions: '区分各组线型。', source: 'imported' });
  assert.equal(second.status, 201);
  const secondStyle = second.data.styles.find(style => style.source === 'imported');
  const another = await personal('POST', '', { category: 'table', name: '紧凑表格', instructions: '右对齐数值。' });
  const tableStyle = another.data.styles.find(style => style.category === 'table' && style.source === 'custom');
  const own = await personal('POST', '', { category: 'image', name: '彩色插图', instructions: '区分各组色相。' }, admin.token);
  const ownStyle = own.data.styles.find(style => style.category === 'image' && style.source === 'custom');
  assert.ok(!(await personal('GET')).data.styles.some(style => style.id === ownStyle.id));
  assert.ok(!own.data.styles.some(style => style.id === firstStyle.id || style.id === secondStyle.id));
  assert.deepEqual((await manage('GET')).data.styles, originals);
  assert.equal((await manage('PUT', `/${secondStyle.id}`, secondStyle)).status, 404);
  assert.equal((await personal('PUT', `/${secondStyle.id}`, secondStyle, admin.token)).status, 404);
  assert.equal((await personal('PUT', `/${ownStyle.id}`, ownStyle)).status, 404);
  assert.equal((await personal('PUT', '/active/image', { styleId: secondStyle.id }, admin.token)).status, 404);
  assert.equal((await personal('PUT', '/active/image', { styleId: ownStyle.id })).status, 404);
  assert.equal((await personal('PUT', '/active/image', { styleId: ownStyle.id }, admin.token)).data.active.image, ownStyle.id);
  assert.equal((await personal('PUT', '/active/table', { styleId: tableStyle.id })).data.active.table, tableStyle.id);
  assert.equal((await personal('PUT', '/active/image', { styleId: firstStyle.id })).data.active.image, firstStyle.id);
  assert.deepEqual((await personal('PUT', '/active/image', { styleId: secondStyle.id, userId: admin.user.id })).data.active,
    { ...defaultActive, image: secondStyle.id, table: tableStyle.id });
  assert.deepEqual(activeFor(admin), { ...defaultActive, image: ownStyle.id });
  assert.equal((await personal('PUT', '/active/image', {})).status, 400);

  const updates = await Promise.all(['按线型区分。', '区分实线和虚线。'].map(instructions =>
    personal('PUT', `/${secondStyle.id}`, { name: secondStyle.name, instructions, revision: secondStyle.revision })));
  assert.deepEqual(updates.map(result => result.status).sort(), [200, 409]);
  assert.equal(getActiveStylePresets(member.user.id).find(style => style.id === secondStyle.id)?.revision, secondStyle.revision + 1);
  const optedOut = await personal('PUT', '/active/image', { styleId: null });
  const expectedMember = { ...defaultActive, image: null, table: tableStyle.id };
  const expectedAdmin = { ...defaultActive, image: ownStyle.id };
  assert.deepEqual(optedOut.data.active, expectedMember);
  resetDb();
  assert.deepEqual(activeFor(member), expectedMember);
  assert.deepEqual((await personal('GET')).data.active, expectedMember);
  assert.deepEqual(activeFor(admin), expectedAdmin);
  assert.deepEqual((await personal('GET', '', undefined, admin.token)).data.active, expectedAdmin);
  const restored = await personal('PUT', '/active/image', { styleId: defaultActive.image });
  assert.deepEqual(restored.data.active, { ...expectedMember, image: defaultActive.image });
});

test('disabled and deleted accounts do not receive any guides', async () => {
  const account = await registerAndLogin(server.baseUrl, 'styles-removed');
  assert.deepEqual(activeFor(account), defaultActive);
  const accountPath = `/api/admin/users/${account.user.id}`;
  const setStatus = status => api(server.baseUrl, 'PATCH', accountPath, { token: admin.token, body: { status } });
  assert.equal((await setStatus('disabled')).status, 200);
  assert.equal((await personal('GET', '', undefined, account.token)).status, 403);
  assert.deepEqual(activeFor(account), emptyActive);
  assert.equal((await setStatus('active')).status, 200);
  assert.deepEqual(activeFor(account), defaultActive);
  assert.equal((await api(server.baseUrl, 'DELETE', accountPath, { token: admin.token })).status, 200);
  assert.equal((await personal('GET', '', undefined, account.token)).status, 401);
  assert.deepEqual(activeFor(account), emptyActive);
});

test('edited public guides stay private and pending across restarts until reviewed explicitly', async () => {
  const text = originals.find(style => style.category === 'text');
  const path = `/${text.id}`;
  const edit = { name: text.name, instructions: '统一术语并保留原始引用。', revision: text.revision };
  const privateText = await personal('POST', '', { category: 'text', name: '私有引注', instructions: '保留本人偏好的引注方式。' });
  const override = privateText.data.styles.find(style => style.category === 'text' && style.source === 'custom');
  assert.equal((await personal('PUT', '/active/text', { styleId: override.id })).data.active.text, override.id);

  const draft = await manage('PUT', path, edit);
  assert.equal(draft.status, 200);
  assert.deepEqual(draft.data.styles.find(style => style.id === text.id), { ...text, ...edit, status: 'pending', revision: text.revision + 1 });
  assert.equal((await manage('POST', `${path}/approve`, { revision: text.revision })).status, 409);
  assert.equal((await manage('PUT', '/active/text', { styleId: text.id })).status, 404);
  assert.equal((await personal('PUT', '/active/text', { styleId: text.id })).status, 404);
  const duringReview = await registerAndLogin(server.baseUrl, 'styles-pending');
  resetDb();
  assert.equal((await manage('GET')).data.styles.find(style => style.id === text.id)?.status, 'pending');
  assert.equal(activeFor(member).text, override.id);
  assert.deepEqual(activeFor(duringReview), { ...defaultActive, text: null });
  assert.deepEqual(new Set(getActiveStylePresets(admin.user.id).map(style => style.category)), new Set(['image', 'table']));
  assert.ok(!(await personal('GET')).data.styles.some(style => style.id === text.id));

  const approved = await manage('POST', `${path}/approve`, { revision: text.revision + 1, enable: true });
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.data.active, emptyActive);
  assert.equal((await personal('GET')).data.styles.find(style => style.id === text.id)?.instructions, edit.instructions);
  assert.equal(activeFor(member).text, override.id);
  assert.deepEqual(activeFor(duringReview), { ...defaultActive, text: null });
  const afterReview = await registerAndLogin(server.baseUrl, 'styles-reviewed');
  assert.deepEqual(activeFor(afterReview), defaultActive);
  assert.equal(getActiveStylePresets(afterReview.user.id).find(style => style.id === text.id)?.instructions, edit.instructions);
  assert.equal((await personal('PUT', '/active/text', { styleId: text.id }, duringReview.token)).data.active.text, text.id);
  assert.equal(getActiveStylePresets(duringReview.user.id).find(style => style.id === text.id)?.instructions, edit.instructions);
});
