// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import ElementPlus from 'element-plus';
import StylePresetSettings from './StylePresetSettings.vue';

const services = vi.hoisted(() => ({
  auth: { token: 'member-session', isAdmin: false },
  storedToken: 'member-session',
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
}));
vi.mock('../api.js', () => ({ api: services.api, getToken: () => services.storedToken }));
vi.mock('../stores/auth.js', () => ({ useAuthStore: () => services.auth }));

const endpoint = '/api/style-presets';
const adminEndpoint = '/api/admin/style-presets';
const seed = {
  id: 'builtin-text', category: 'text', name: '学术文本', instructions: '保留术语和引文。',
  source: 'builtin', status: 'pending', revision: 1,
};
const catalog = (styles = [seed], active = {}) => ({ styles, active: { text: null, image: null, table: null, ...active } });

let app, host;
const dialog = () => document.querySelector('.el-dialog');
const button = (label, root = host) => [...root.querySelectorAll('button')].find(item => item.textContent.trim() === label);
const list = () => host.querySelector('.style-list');
const instructions = () => dialog().querySelector('textarea');
const name = () => dialog().querySelector('#style-preset-name');

async function flush() {
  for (let step = 0; step < 8; step++) await nextTick();
}

async function click(label, root) {
  button(label, root).click();
  await flush();
}

async function enter(node, value) {
  node.value = value;
  node.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
}

async function selectFile(filename, content) {
  const input = dialog().querySelector('input[type="file"]');
  const file = new File([content], filename);
  file.arrayBuffer = async () => new TextEncoder().encode(content).buffer;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change'));
  await flush();
}

async function mount({ publicManagement = false } = {}) {
  host = document.createElement('div');
  document.body.append(host);
  app = createApp(StylePresetSettings, { publicManagement });
  app.use(ElementPlus);
  app.mount(host);
  await flush();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  services.auth.isAdmin = false;
  services.auth.token = services.storedToken = 'member-session';
  services.api.get.mockResolvedValue(catalog());
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  vi.unstubAllGlobals();
});

describe('系统设置 · 公共风格预设', () => {
  beforeEach(() => { services.auth.isAdmin = true; });

  it('requires review of the current saved revision and leaves activation to each account', async () => {
    const privateStyle = { ...seed, id: 'private', name: '个人文本', source: 'custom', status: 'approved' };
    services.api.get.mockResolvedValueOnce(catalog([seed, privateStyle]));
    await mount({ publicManagement: true });
    expect(services.api.get).toHaveBeenCalledWith(adminEndpoint);
    expect(list().textContent).toContain('待审批');
    expect(list().textContent).not.toContain(privateStyle.name);
    expect(button('启用', list())).toBeUndefined();
    expect(button('新建风格')).toBeUndefined();
    expect(button('导入 MD/TXT')).toBeUndefined();
    expect(services.api.post).not.toHaveBeenCalled();
    expect(services.api.put).not.toHaveBeenCalled();

    await click('审阅', list());
    expect(instructions().value).toBe(seed.instructions);
    await enter(instructions(), '保留术语、引文和数值。');
    expect(button('批准风格', dialog()).disabled).toBe(true);
    const edited = { ...seed, instructions: instructions().value, revision: 2 };
    services.api.put.mockResolvedValueOnce(catalog([edited]));
    await click('保存修改', dialog());
    expect(services.api.put).toHaveBeenCalledWith(`${adminEndpoint}/${seed.id}`, {
      name: seed.name, instructions: edited.instructions, revision: 1,
    });
    expect(button('批准风格', dialog()).disabled).toBe(false);

    const approved = { ...edited, status: 'approved', revision: 3 };
    services.api.post.mockResolvedValueOnce(catalog([approved]));
    await click('批准风格', dialog());
    expect(services.api.post).toHaveBeenCalledWith(`${adminEndpoint}/${seed.id}/approve`, { revision: 2 });
    expect(list().textContent).toContain('已批准');
    expect(button('启用', list())).toBeUndefined();
  });

  it('requires another review if another session changes the pending public style', async () => {
    await mount({ publicManagement: true });
    await click('审阅', list());
    services.api.post.mockRejectedValueOnce(Object.assign(new Error('风格已更新，请重新读取。'), { status: 409 }));
    await click('批准风格', dialog());
    expect(dialog().querySelector('[role="alert"]').textContent).toContain('风格已更新');
    expect(button('批准风格', dialog()).disabled).toBe(true);

    const editing = { ...seed, instructions: '采用最新术语。', revision: 2 };
    services.api.get.mockResolvedValueOnce(catalog([editing]));
    await click('载入最新版本', dialog());
    expect(instructions().value).toBe(editing.instructions);
    expect(button('批准风格', dialog()).disabled).toBe(false);
    expect(services.api.post).toHaveBeenCalledTimes(1);
  });
});

describe('设置 · 个人风格引导', () => {
  it('opens the editor outside the settings pane so it can use the full viewport', async () => {
    await mount();
    await click('新建风格');
    expect(dialog()).toBeTruthy();
    expect(host.contains(dialog())).toBe(false);
  });

  it('shows the editable image style draft from a reference and saves only edited content', async () => {
    await mount();
    await click('图像风格');
    await click('导入 MD/TXT');
    expect(instructions()).toBeNull();
    await selectFile('figure.pdf', 'wrong extension');
    expect(dialog().querySelector('[role="alert"]').textContent).toContain('MD 或 TXT');
    expect(services.api.post).not.toHaveBeenCalled();

    dialog().querySelector('input[value="example"]').click();
    await flush();
    expect(dialog().textContent).toContain('发送给你当前配置的模型');
    services.api.post.mockResolvedValueOnce({ draft: { name: '实验图', instructions: '使用适量色彩。', category: 'image', source: 'imported' } });
    await selectFile('figure.MD', '# Example');
    expect(services.api.post).toHaveBeenCalledTimes(1);
    expect(services.api.post).toHaveBeenCalledWith(`${endpoint}/import`, {
      category: 'image', filename: 'figure.MD', content: '# Example', mode: 'example',
    }, { signal: expect.any(AbortSignal) });
    expect(name().value).toBe('实验图');
    expect(instructions().value).toBe('使用适量色彩。');
    expect(host.querySelector('.styles-empty').textContent).toContain('暂无图像风格');

    await enter(instructions(), '同一系列使用同一颜色。');
    const imageStyle = { category: 'image', name: '实验图', instructions: instructions().value, source: 'imported' };
    services.api.post.mockResolvedValueOnce(catalog([seed, { ...imageStyle, id: 'image-style', status: 'approved', revision: 1 }]));
    await click('保存风格', dialog());
    expect(services.api.post).toHaveBeenLastCalledWith(endpoint, imageStyle);
    expect(list().textContent).toContain('文件导入');
    expect(list().textContent).not.toContain('使用中');
  });

  it('creates, enables, and edits an account style in the selected category', async () => {
    await mount();
    await click('表格风格');
    await click('新建风格');
    expect(dialog().querySelector('input[type="file"]')).toBeNull();
    expect(button('保存风格', dialog()).disabled).toBe(true);
    await enter(name(), '实验结果');
    await enter(instructions(), '保留测量单位。');
    const content = { category: 'table', name: '实验结果', instructions: '保留测量单位。', source: 'custom' };
    const style = { ...content, id: 'table-style', status: 'approved', revision: 1 };
    services.api.post.mockResolvedValueOnce(catalog([style]));
    await click('保存风格', dialog());
    expect(services.api.post).toHaveBeenCalledTimes(1);
    expect(services.api.post).toHaveBeenCalledWith(endpoint, content);
    expect(list().textContent).toContain(style.name);

    const active = { table: style.id };
    const edited = { ...style, instructions: '统一保留三位小数。', revision: 2 };
    services.api.put.mockResolvedValueOnce(catalog([style], active)).mockResolvedValueOnce(catalog([edited], active));
    await click('启用', list());
    expect(services.api.put).toHaveBeenCalledWith(`${endpoint}/active/table`, { styleId: style.id });
    await click('编辑', list());
    await enter(instructions(), edited.instructions);
    await click('保存修改', dialog());
    expect(services.api.put).toHaveBeenLastCalledWith(`${endpoint}/${style.id}`, {
      name: style.name, instructions: edited.instructions, revision: style.revision,
    });
    expect(list().textContent).toContain('使用中');
  });

  it('only shows approved public styles and lets a member activate or copy them', async () => {
    const approved = { ...seed, id: 'builtin-approved', name: '公开文本', status: 'approved' };
    services.api.get.mockResolvedValueOnce(catalog([approved, seed]));
    await mount();
    expect(services.api.get).toHaveBeenCalledWith(endpoint);
    expect(list().textContent).toContain(approved.name);
    expect(list().textContent).not.toContain(seed.name);
    expect(button('编辑', list())).toBeUndefined();
    expect(button('审阅', list())).toBeUndefined();

    services.api.put.mockResolvedValueOnce(catalog([approved], { text: approved.id })).mockResolvedValueOnce(catalog([approved]));
    await click('启用', list());
    expect(services.api.put).toHaveBeenLastCalledWith(`${endpoint}/active/text`, { styleId: approved.id });
    expect(list().textContent).toContain('使用中');
    await click('停用', list());
    expect(services.api.put).toHaveBeenLastCalledWith(`${endpoint}/active/text`, { styleId: null });

    await click('查看', list());
    expect(name().value).toBe(approved.name);
    expect(instructions().value).toBe(approved.instructions);
    expect(button('批准风格', dialog())).toBeUndefined();
    const copy = { category: 'text', name: '我的改写', instructions: '保留引文。', source: 'custom' };
    await enter(name(), copy.name);
    await enter(instructions(), copy.instructions);
    services.api.post.mockResolvedValueOnce(catalog([approved, { ...copy, id: 'my-style', status: 'approved', revision: 1 }]));
    await click('另存为个人风格', dialog());
    expect(services.api.post.mock.calls).toEqual([[endpoint, copy]]);
    expect(services.api.put).toHaveBeenCalledTimes(2);
    expect(list().textContent).toContain(copy.name);
  });

  it('does not submit a draft after the browser session has changed', async () => {
    await mount();
    await click('新建风格');
    await enter(name(), '旧账号草稿');
    await enter(instructions(), '保留引文。');
    services.storedToken = 'another-session';
    await click('保存风格', dialog());
    expect(services.api.post).not.toHaveBeenCalled();
  });
});
