import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { api, registerAndLogin, startTestServer } from './helpers.js';
import { BUILTIN_STYLE_PRESETS } from '../src/services/builtinStylePresets.js';

const presetsPath = '/api/style-presets';
const defaultActive = Object.fromEntries(BUILTIN_STYLE_PRESETS.map(({ category, id }) => [category, id]));
const requests = [];
let server, admin, member, gateway, db, providers;
const preview = body => api(server.baseUrl, 'POST', `${presetsPath}/import`, { token: member.token, body });
const example = { category: 'image', filename: '绘图范例.txt', mode: 'example', content: '第一组具体数据用于示例。示例图配灰度标记与两处独立图例。' };
const textOf = ({ content }) => typeof content === 'string' ? content : content.map(part => part.text).join('\n');

function modelReply(res, instructions, path) {
  const sse = value => `data: ${JSON.stringify(value)}\n\n`;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(sse({ choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify({ instructions }) } }] }) +
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
    sse({ model: path, choices: [], usage: { prompt_tokens: 41, completion_tokens: 12 } }) + 'data: [DONE]\n\n');
}

before(async () => {
  server = await startTestServer();
  db = (await import('../src/db.js')).getDb();
  admin = await registerAndLogin(server.baseUrl, 'styles-import-admin');
  member = await registerAndLogin(server.baseUrl, 'styles-import-member');
  gateway = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const payload = JSON.parse(raw);
      const request = JSON.parse(textOf(payload.messages.find(message => message.role === 'user')));
      requests.push({ ...request, api: req.url, auth: req.headers.authorization, payload });
      if (request.sample === 'invalid gateway') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'gateway failed style-fixture-key' } }));
      }
      const instructions = request.sample === 'echo this sample' ? request.sample : '采用灰度标记，为各独立图形配置图例。';
      modelReply(res, instructions, payload.model);
    });
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  providers = [{ id: 'style-fixture', name: 'Style Fixture', apiFormat: 'openai', apiKey: 'style-fixture-key',
    baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, models: [{ id: 'example-model', model: 'example-fixture' }] }];
});

after(async () => {
  if (gateway) {
    gateway.closeAllConnections();
    await new Promise(resolve => gateway.close(resolve));
  }
  (await import('../src/db.js')).resetDb();
  await server?.close();
});

test('Markdown and TXT guide previews work without a model or a save', async () => {
  const adminConfig = await api(server.baseUrl, 'PUT', '/api/settings/ai', {
    token: admin.token, body: { providers, activeModelId: 'example-model' },
  });
  assert.equal(adminConfig.status, 200);
  const markdown = await preview({ category: 'table', filename: '指南.MD', mode: 'guide',
    content: '\uFEFF# 表格比较 ###\r\n\r\n- 统一列宽。\r\n- 单位放在表头。\r\n' });
  assert.equal(markdown.status, 200);
  assert.deepEqual(markdown.data.draft, { category: 'table', name: '表格比较', instructions: '# 表格比较 ###\n\n- 统一列宽。\n- 单位放在表头。', source: 'imported' });
  const text = await preview({ category: 'text', filename: '简明写作.txt', content: '保留引用。\r\n术语一致。', mode: 'guide' });
  assert.equal(text.data.draft.name, '简明写作');
  assert.equal(text.data.draft.instructions, '保留引用。\n术语一致。');
  assert.equal((await preview({ ...example, filename: '图像.png' })).status, 400);
  assert.equal((await preview({ ...example, content: '\u0000not text' })).status, 400);
  assert.equal((await preview({ ...example, content: ' ' })).status, 400);
  assert.equal((await preview({ ...example, content: '样'.repeat(22_000) })).status, 413);
  const needsModel = await preview(example);
  assert.equal(needsModel.status, 400);
  assert.match(needsModel.data.error, /配置并启用供应商与模型/);
  const presets = await api(server.baseUrl, 'GET', presetsPath, { token: member.token });
  assert.deepEqual(presets.data.active, defaultActive);
  assert.deepEqual(new Set(presets.data.styles.map(style => style.id)), new Set(Object.values(defaultActive)));
  assert.equal(requests.length, 0);
});

test('example extraction uses the configured model and returns an unsaved, editable guide', async () => {
  const saved = await api(server.baseUrl, 'PUT', '/api/settings/ai', { token: member.token, body: { providers, activeModelId: 'example-model' } });
  assert.equal(saved.status, 200);
  const { status, data } = await preview(example);
  assert.equal(status, 200);
  assert.deepEqual(data.draft, { category: 'image', name: '绘图范例', instructions: '采用灰度标记，为各独立图形配置图例。', source: 'imported' });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.api, '/v1/chat/completions');
  assert.equal(request.auth, 'Bearer style-fixture-key');
  assert.equal(request.category, 'image');
  assert.equal(request.sample, example.content);
  assert.equal(request.payload.model, 'example-fixture');
  assert.match(textOf(request.payload.messages.find(message => message.role === 'system')), /构图.*坐标轴/);
  assert.ok(!request.payload.tools?.length);
  assert.deepEqual(db.prepare("SELECT user_id, input_tokens, output_tokens FROM ai_usage WHERE phase = 'style_extraction'").all(),
    [{ user_id: member.user.id, input_tokens: 41, output_tokens: 12 }]);

  const rejected = await preview({ ...example, content: 'echo this sample' });
  assert.equal(rejected.status, 422);
  const failed = await preview({ ...example, content: 'invalid gateway' });
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /检查模型设置/);
  assert.ok(!failed.data.error.includes('style-fixture-key'));
  const presets = await api(server.baseUrl, 'GET', presetsPath, { token: member.token });
  assert.deepEqual(presets.data.active, defaultActive);
  assert.deepEqual(new Set(presets.data.styles.map(style => style.id)), new Set(Object.values(defaultActive)));

  const savedPreset = await api(server.baseUrl, 'POST', presetsPath, { token: member.token, body: data.draft });
  assert.equal(savedPreset.status, 201);
  assert.deepEqual(savedPreset.data.active, defaultActive);
  const imported = savedPreset.data.styles.find(style => style.source === 'imported');
  assert.equal(imported?.instructions, data.draft.instructions);
  const enabled = await api(server.baseUrl, 'PUT', `${presetsPath}/active/image`, { token: member.token, body: { styleId: imported.id } });
  assert.equal(enabled.status, 200);
  assert.deepEqual(enabled.data.active, { ...defaultActive, image: imported.id });
  const adminPresets = await api(server.baseUrl, 'GET', presetsPath, { token: admin.token });
  assert.deepEqual(adminPresets.data.active, defaultActive);
  assert.deepEqual(adminPresets.data.styles, presets.data.styles);
});
