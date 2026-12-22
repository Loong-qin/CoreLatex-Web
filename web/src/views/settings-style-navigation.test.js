// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import { createPinia } from 'pinia';
import { RouterView } from 'vue-router';
import ElementPlus from 'element-plus';
import * as icons from '@element-plus/icons-vue';
import { router } from '../router.js';
import { setToken } from '../api.js';
import { useAuthStore } from '../stores/auth.js';

const services = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  agent: { loadSettings: vi.fn(), loadSkills: vi.fn(), skills: [] },
}));
vi.mock('../api.js', async original => ({ ...(await original()), api: services.api }));
vi.mock('../stores/agent.js', () => ({ useAgentStore: () => services.agent }));
vi.mock('../lib/collabClient.js', () => ({ setCollabUser: vi.fn() }));
vi.mock('../components/ModelProviderSettings.vue', () => ({ default: { render: () => null } }));

const styleUrl = '/settings?tab=styles';
const member = { id: 1, role: 'user', displayName: '研究者' };
const sessionToken = 'test-session';
const catalog = (styles = []) => ({ styles, active: { text: null, image: null, table: null } });
const ownStyle = {
  id: 'mine', category: 'text', name: '我的文本风格', instructions: '保留引文。',
  source: 'custom', status: 'approved', revision: 1,
};
const publicDraft = { ...ownStyle, id: 'public', name: '待审公开文本', source: 'builtin', status: 'pending' };

let app, host;

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  services.agent.loadSettings.mockResolvedValue({ providers: [], models: [] });
  services.agent.loadSkills.mockResolvedValue([]);
  services.api.get.mockImplementation(async path => {
    if (path === '/api/style-presets') return catalog([ownStyle]);
    if (path === '/api/admin/style-presets') return catalog([publicDraft]);
    if (path === '/api/admin/system-settings') return { allowRegistration: true, defaultStorageMb: 100, defaultCompileSeconds: 300 };
    if (path.startsWith('/api/projects?')) return { projects: [] };
    if (path === '/api/users/me/usage') return {};
    throw new Error(`Unexpected request: ${path}`);
  });
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function mount(url) {
  await router.push(url);
  const pinia = createPinia();
  host = document.createElement('div');
  document.body.append(host);
  app = createApp({ render: () => h(RouterView) });
  app.use(pinia).use(router).use(ElementPlus);
  for (const name of ['Setting', 'DataBoard', 'SwitchButton']) app.component(name, icons[name]);
  app.mount(host);
  await nextTick();
  return useAuthStore(pinia);
}

function tab(label) {
  return [...host.querySelectorAll('.settings-nav button')].find(button => button.textContent.trim() === label);
}

function enter(selector, value) {
  const input = host.querySelector(selector);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

it('opens the style link with a saved token while identity and general settings are still loading', async () => {
  setToken(sessionToken);
  services.agent.loadSettings.mockReturnValue(new Promise(() => {}));
  const auth = await mount(styleUrl);

  expect(auth.user).toBeNull();
  expect(router.currentRoute.value.fullPath).toBe(styleUrl);
  expect(tab('风格引导').getAttribute('aria-current')).toBe('page');
  expect(tab('系统设置')).toBeUndefined();
  await vi.waitFor(() => expect(host.querySelector('.style-list').textContent).toContain(ownStyle.name));
  expect(services.api.get).toHaveBeenCalledWith('/api/style-presets');
});

it('returns to the style link after an unauthenticated visitor signs in', async () => {
  services.api.post.mockResolvedValueOnce({ token: sessionToken, user: member });
  await mount(styleUrl);
  expect(router.currentRoute.value.name).toBe('login');
  expect(router.currentRoute.value.query.redirect).toBe(styleUrl);

  enter('input[autocomplete="username"]', 'member');
  enter('input[autocomplete="current-password"]', 'test-password');
  host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(styleUrl));
  expect(tab('风格引导').getAttribute('aria-current')).toBe('page');
  expect(services.api.post).toHaveBeenCalledWith('/api/auth/login', { username: 'member', password: 'test-password' });
});

it('makes the first-level style tab available in the project workspace settings', async () => {
  setToken(sessionToken);
  await mount('/');
  host.querySelector('button[aria-label="设置"]').click();
  await vi.waitFor(() => expect(tab('风格引导')).toBeDefined());
  tab('风格引导').click();
  await vi.waitFor(() => expect(host.querySelector('.style-list').textContent).toContain(ownStyle.name));
  expect(host.querySelector('.settings-page').classList.contains('embedded')).toBe(true);
  expect(tab('系统设置')).toBeUndefined();
  expect(services.api.get).not.toHaveBeenCalledWith('/api/admin/style-presets');
});

it('adds public management only once the administrator identity is loaded', async () => {
  setToken(sessionToken);
  const auth = await mount(styleUrl);
  expect(tab('系统设置')).toBeUndefined();
  const profile = { user: { ...member, role: 'admin' } };
  services.api.get.mockResolvedValueOnce(profile);
  await auth.fetchMe();
  await nextTick();

  expect(tab('风格引导').getAttribute('aria-current')).toBe('page');
  expect(host.textContent).not.toContain(publicDraft.name);
  tab('系统设置').click();
  await vi.waitFor(() => expect(host.querySelector('.style-list').textContent).toContain(publicDraft.name));
  expect(router.currentRoute.value.fullPath).toBe('/settings?tab=system');
  expect(host.textContent).not.toContain(ownStyle.name);
  expect(services.api.get).toHaveBeenCalledWith('/api/admin/style-presets');
});
