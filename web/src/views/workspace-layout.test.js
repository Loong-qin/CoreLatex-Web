// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import ElementPlus from 'element-plus';
import ProjectsView from './ProjectsView.vue';
import AdminView from './AdminView.vue';

const services = vi.hoisted(() => ({ get: vi.fn(), push: vi.fn() }));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: services.push }) }));
vi.mock('../api.js', () => ({
  api: { get: services.get },
  fmtBytes: n => n + ' B', fmtSeconds: n => n + ' s', timeAgo: () => '刚刚',
}));
vi.mock('../stores/auth.js', () => ({ useAuthStore: () => ({
  user: { username: 'Researcher' }, refreshUsage: vi.fn(),
  usage: { projectCount: 1, projectQuota: -1, storageUsed: 42, storageQuota: -1, compileSecondsUsed: 0, compileSecondsQuota: -1 },
}) }));
vi.mock('../stores/ui.js', () => ({ useUiStore: () => ({ error: vi.fn() }) }));
vi.mock('../lib/collabClient.js', () => ({ setCollabUser: vi.fn() }));

let app, root;
const observers = new Map();
const find = selector => root.querySelector(selector);
async function resize(selector, width) {
  const target = find(selector);
  for (const [observer, targets] of observers) {
    if (targets.has(target)) observer.callback([{ target, contentRect: { width } }]);
  }
  await nextTick();
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) {
      this.callback = callback;
      observers.set(this, new Set());
    }
    observe(element) { observers.get(this).add(element); }
    unobserve(element) { observers.get(this)?.delete(element); }
    disconnect() { observers.delete(this); }
  });
  root = document.createElement('div');
  document.body.appendChild(root);
});
async function mountProjects() {
  localStorage.setItem('corelatex.sidebarWidth', '410');
  services.get.mockResolvedValue({ projects: [
    { id: 1, publicId: 'paper', name: 'Research paper', ownerName: 'Researcher', role: 'owner', sizeBytes: 42 },
  ] });
  app = createApp(ProjectsView).use(ElementPlus);
  app.mount(root);
  await vi.waitFor(() => expect(find('.project-table tbody .proj-link')).toBeTruthy());
}
afterEach(() => {
  app?.unmount();
  root?.remove();
  localStorage.clear();
  observers.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('clamps the sidebar without overwriting the saved width and resizes from the visible edge', async () => {
  await mountProjects();
  await resize('.projects-page', 900);
  const handle = find('.side-resizer');
  expect(handle.getAttribute('aria-valuemax')).toBe('300');
  expect(handle.getAttribute('aria-valuenow')).toBe('300');
  expect(find('.sidebar').style.width).toBe('300px');
  expect(localStorage.getItem('corelatex.sidebarWidth')).toBe('410');
  await resize('.projects-page', 1500);
  expect(find('.sidebar').style.width).toBe('410px');
  await resize('.projects-page', 900);
  handle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 300 }));
  document.dispatchEvent(new MouseEvent('pointermove', { clientX: 280 }));
  document.dispatchEvent(new MouseEvent('pointerup'));
  await nextTick();
  expect(find('.sidebar').style.width).toBe('280px');
  expect(localStorage.getItem('corelatex.sidebarWidth')).toBe('280');
});

it('moves metadata under the title and keeps project actions available across content resizes', async () => {
  await mountProjects();
  const headers = () => [...root.querySelectorAll('.project-table th .cell')].map(cell => cell.textContent);
  const columns = ['标题', '拥有者', '大小', '最近修改', '操作'];
  expect(headers()).toEqual(columns);
  await resize('.main', 711);
  await vi.waitFor(() => expect(headers()).toEqual(['标题', '操作']));
  expect(find('tbody .row-meta').textContent).toContain('42 B');
  expect(find('tbody .row-meta').textContent).toContain('刚刚');
  expect(find('tbody .row-meta').textContent).toContain('Researcher');
  expect(find('tbody .table-new-tab').getAttribute('href')).toBe('/project/paper');
  expect(find('tbody .table-more').getAttribute('aria-label')).toBe('更多操作：Research paper');
  await resize('.main', 712);
  await vi.waitFor(() => expect(headers()).toEqual(columns));
  expect(find('.row-meta')).toBeNull();
  expect(services.get).toHaveBeenCalledTimes(1);
});

it('closes usage details on navigation and prevents opening deleted projects in the compact list', async () => {
  await mountProjects();
  await resize('.projects-page', 390);
  await resize('.main', 360);
  const toggle = find('.usage-toggle');
  toggle.click();
  await nextTick();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(find('#project-usage.expanded')).toBeTruthy();
  find('.main').scrollTop = 220;
  [...root.querySelectorAll('.nav-item')].find(button => button.textContent === '回收站').click();
  await vi.waitFor(() => expect(find('tbody .proj-link')?.tagName).toBe('SPAN'));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(find('.main').scrollTop).toBe(0);
  find('tbody .row-meta').click();
  expect(services.push).not.toHaveBeenCalled();
  expect(find('.table-new-tab')).toBeNull();
  expect(find('tbody .table-more')).toBeTruthy();
});

it('keeps the empty trash message when switching between list and card views', async () => {
  await mountProjects();
  services.get.mockResolvedValue({ projects: [] });
  await resize('.main', 320);
  [...root.querySelectorAll('.nav-item')].find(button => button.textContent === '回收站').click();
  await vi.waitFor(() => expect(find('.project-table .empty')?.textContent).toContain('回收站是空的'));
  find('.mode-toggle input[value="card"]').click();
  await nextTick();
  expect(find('.card-empty').textContent).toContain('回收站是空的');
});

it('keeps selected users, usage and account actions when the admin table changes layout', async () => {
  services.get.mockResolvedValue({ users: [
    { id: 1, username: 'researcher', displayName: '研究员', role: 'user', projectCount: 3, storageBytes: 42, aiTotalTokens: 12345 },
  ] });
  app = createApp(AdminView, { embedded: true }).use(ElementPlus);
  app.mount(root);
  await vi.waitFor(() => expect(find('tbody .user-cell')).toBeTruthy());
  find('.user-table tbody input[type="checkbox"]').click();
  await resize('.admin-page', 320);
  await vi.waitFor(() => expect(find('tbody .user-usage')).toBeTruthy());
  expect(find('tbody .user-cell').textContent).toContain('研究员');
  expect(find('tbody .user-usage').textContent).toContain('42 B');
  expect(find('tbody .user-usage').textContent).toContain('12,345');
  expect(find('td.user-actions').textContent).toContain('编辑配额');
  expect(find('.batch-bar').textContent).toContain('已选 1 个用户');
  await resize('.admin-page', 1500);
  await vi.waitFor(() => expect(find('.user-table thead').textContent).toContain('AI 总 Token'));
  expect(find('.user-usage')).toBeNull();
  expect(find('.batch-bar').textContent).toContain('已选 1 个用户');
  expect(services.get).toHaveBeenCalledTimes(1);
});
