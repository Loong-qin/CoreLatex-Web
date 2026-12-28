import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildToolDisplay } from '../src/services/agent/toolDisplay.js';
import { toolDigest } from '../src/services/agent/toolDigest.js';
import { toolPresentation } from '../../web/src/lib/toolPresentation.js';

const name = 'compile_and_preview';
const fields = display => Object.fromEntries(display.fields.map(({ label, value }) => [label, value]));
const overview = { firstPage: 1, lastPage: 17, complete: true, sheets: 2, sparsePages: [3, 17] };

test('stored overview captions survive the viewer and never count as single pages', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-overview-'));
  process.env.CORELATEX_DATA_DIR = root;
  const { getDb, resetDb } = await import('../src/db.js');
  t.after(() => {
    resetDb();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { persistToolImages } = await import('../src/services/agent/artifacts.js');
  const db = getDb();
  const user = db.prepare("INSERT INTO users(username,password_hash) VALUES('owner','unused') RETURNING *").get();
  const project = db.prepare("INSERT INTO projects(name,owner_id,public_id) VALUES('Preview',?,'sample') RETURNING *").get(user.id);
  const chatId = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project.id, user.id).lastInsertRowid;
  const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const images = persistToolImages({ db, project, user, chatId }, [
    { kind: 'overview', firstPage: 1, lastPage: 16, imageBase64 },
    { kind: 'overview', firstPage: 17, lastPage: 17, imageBase64 },
    { page: 3, imageBase64 },
  ]);
  assert.equal(JSON.stringify(images).includes(imageBase64), false);
  const compile = { totalPages: 17, pages: [], dpi: 100, overview };
  const display = buildToolDisplay(name, {}, {}, { meta: { compile }, images: images.slice(0, 2) });
  const shown = toolPresentation({ name, display });
  assert.match(shown.summary, /2 张拼图覆盖全篇/);
  assert.match(shown.summary, /2 页疑似有大面积留白/);
  assert.doesNotMatch(shown.summary, /已读取|已检查|已审核|高清/);
  assert.equal(fields(shown)['拼图范围'], '第 1–17 页');
  assert.equal(fields(shown)['疑似大留白页'], '3、17');
  assert.equal(fields(shown)['图像精度'], undefined);
  assert.deepEqual(shown.images.map(i => i.label), ['拼图 · 第 1–16 页', '拼图 · 第 17 页']);
  assert.ok(shown.images.every(i => i.url === `/api/projects/sample/agent/artifacts/${i.id}` && !i.page));

  const mixed = buildToolDisplay(name, {}, {}, { meta: { compile: { ...compile, pages: [3] } }, images });
  assert.match(mixed.summary, /1 页高清图/);
  assert.equal(fields(mixed)['高清单页'], '3');
  assert.equal(fields(mixed)['单页精度'], '100 DPI');
  assert.equal(mixed.images[2].page, 3);
  assert.equal(mixed.images[2].label, '第 3 页');
});

test('continuations show only this range and retain the next step alongside storage warnings', () => {
  const compile = { reused: true, totalPages: 80, pages: [], overview: {
    firstPage: 33, lastPage: 64, complete: false, sheets: 2, sparsePages: [], notice: '从第 65 页继续。',
  } };
  const display = buildToolDisplay(name, { overviewFrom: 33 }, {}, { meta: { compile, imageNotice: '未保存快照。' } });
  assert.match(display.summary, /未重新编译.*2 张拼图覆盖第 33–64 页/);
  assert.doesNotMatch(display.summary, /全篇|已读取/);
  assert.equal(fields(display)['文档页数'], '80');
  assert.equal(fields(display)['疑似大留白页'], undefined);
  assert.equal(display.notice, '从第 65 页继续。\n未保存快照。');
});

test('a missing sheet never implies coverage and diagnostics survive preview errors', () => {
  const compile = { pages: [2], droppedPages: [4], overview: { sheets: 0, complete: false, notice: '拼图未生成。' } };
  const partial = buildToolDisplay(name, {}, {}, { meta: { compile } });
  assert.match(partial.summary, /未返回拼图.*1 页高清图/);
  assert.equal(fields(partial)['拼图范围'], undefined);
  assert.match(partial.notice, /拼图未生成。\n第 4 页高清图/);
  const error = buildToolDisplay(name, {}, { error: '渲染出错' }, { meta: { compile }, status: 'error' });
  assert.match(error.notice, /渲染出错\n拼图未生成/);
  assert.doesNotMatch(error.summary, /成功|覆盖|读取/);
});

test('the digest distinguishes overview requests from page details and keeps legacy results intact', () => {
  assert.equal(toolDigest(name, {}), '文档拼图');
  assert.equal(toolDigest(name, { pages: 'all', overviewFrom: 49, pagesPerSheet: 16 }), '文档拼图 · 从第 49 页起 · 每张 16 页');
  assert.equal(toolDigest(name, { pages: '1,4-5' }), '高清单页 · 第 1,4-5 页');
  const display = buildToolDisplay(name, { pages: '4' }, {}, { meta: { compile: { pages: [4], dpi: 120 } } });
  assert.equal(display.summary, '编译成功，已读取 1 页图像');
  assert.equal(fields(display)['已读取页面'], '4');
  assert.equal(fields(display)['图像精度'], '120 DPI');
});

test('column gap details reach both sheet and single-page cards without counting sparse pages twice', () => {
  const gap = { page: 11, side: 'right', percent: 10 };
  const sheet = { ...overview, sparsePages: [11], columnGaps: [gap] };
  const show = compile => toolPresentation({ name, display: buildToolDisplay(name, {}, {}, { meta: { compile } }) });
  const shown = show({ totalPages: 17, overview: sheet });
  assert.equal(fields(shown)['疑似单栏底部留白'], '第 11 页右栏比左栏多留白约页高的 10%');
  assert.equal(fields(shown)['疑似大留白页'], '11');
  assert.match(shown.summary, /其中 1 页疑似有大面积留白/);
  const detail = show({ totalPages: 17, pages: [8, 11], columnGaps: [{ page: 8, side: 'left', percent: 13 }, gap] });
  assert.equal(fields(detail)['疑似单栏底部留白'], '第 8 页左栏比右栏多留白约页高的 13%\n第 11 页右栏比左栏多留白约页高的 10%');
  assert.equal(fields(detail)['已读取页面'], '8、11');
  const mixed = show({ overview: sheet, pages: [11], columnGaps: [{ ...gap, percent: 12 }] });
  assert.equal(fields(mixed)['疑似单栏底部留白'], '第 11 页右栏比左栏多留白约页高的 12%');
});

test('no column gap field is inferred from sparse pages, missing images or invalid estimates', () => {
  const gap = { page: 11, side: 'right', percent: 10 };
  for (const compile of [
    { overview }, { pages: [11], columnGaps: [] },
    { overview: { ...overview, sheets: 0, columnGaps: [gap] } },
    { overview: { ...overview, firstPage: 12, complete: false, columnGaps: [gap] } },
    { pages: [3], droppedPages: [11], columnGaps: [gap] },
    { pages: [11], columnGaps: [null, { ...gap, side: 'unknown' }, { ...gap, percent: 0 }, { ...gap, percent: 101 }] },
  ]) assert.equal(fields(buildToolDisplay(name, {}, {}, { meta: { compile } }))['疑似单栏底部留白'], undefined);
});

test('a full batch of column gaps stays readable within the field limits', () => {
  const sparsePages = Array.from({ length: 96 }, (_, i) => i + 1);
  const compile = { totalPages: 96, overview: { firstPage: 1, lastPage: 96, complete: true, sheets: 3,
    sparsePages, columnGaps: sparsePages.map(page => ({ page, side: 'right', percent: 10 })) } };
  const shown = toolPresentation({ name, display: buildToolDisplay(name, {}, {}, { meta: { compile } }) });
  const rows = shown.fields.filter(f => f.label === '疑似单栏底部留白').flatMap(f => f.value.split('\n'));
  assert.deepEqual(rows, sparsePages.map(page => `第 ${page} 页右栏比左栏多留白约页高的 10%`));
});
