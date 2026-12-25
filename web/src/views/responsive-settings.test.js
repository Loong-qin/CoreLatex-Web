// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import SettingsView from './SettingsView.vue';
import { useAgentStore } from '../stores/agent.js';

vi.mock('vue-router', () => ({ useRouter: () => ({}), onBeforeRouteLeave: vi.fn() }));

let root, app, pinia, save, resizeMain;
const find = selector => root.querySelector(selector);
beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { this.callback = callback; }
    observe(target) {
      if (target.matches('.settings-main')) {
        resizeMain = width => this.callback([{ target, contentRect: { width } }]);
      }
    }
    unobserve() {}
    disconnect() {}
  });
  pinia = createPinia();
  const agent = useAgentStore(pinia);
  vi.spyOn(agent, 'loadSettings').mockResolvedValue({
    providers: [{ id: 'a', name: '本地模型', apiKey: '••••••' }, { id: 'b', name: '备用模型' }],
  });
  agent.skills = [{ name: '论文检查', description: '检查参考文献', enabled: true }];
  vi.spyOn(agent, 'loadSkills').mockResolvedValue(agent.skills);
  save = vi.spyOn(agent, 'saveSettings').mockImplementation(async patch => patch);
  root = document.createElement('div');
  document.body.appendChild(root);
  app = createApp(SettingsView, { embedded: true }).use(pinia).use(ElementPlus);
  app.mount(root);
  await vi.waitFor(() => expect(find('.provider-form input')).toBeTruthy());
});

afterEach(() => {
  app?.unmount();
  root.remove();
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shares the supplier and unsaved edits between the compact picker and wide list', async () => {
  const name = find('.provider-form input');
  name.value = '自定义供应商';
  name.dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
  find('.provider-picker .el-select__wrapper').click();
  await nextTick();
  const option = [...document.querySelectorAll('.el-select-dropdown__item')].find(el => el.textContent.includes('备用模型'));
  option.click();
  await nextTick();
  expect(find('.provider-choice.selected').textContent).toContain('备用模型');
  expect(find('.provider-form input').value).toBe('备用模型');
  find('.provider-choice').click();
  await nextTick();
  expect(find('.provider-form input').value).toBe('自定义供应商');
  expect(save).not.toHaveBeenCalled();
  find('.provider-toolbar button').click();
  await vi.waitFor(() => expect(find('.save-state').textContent).toContain('配置已保存'));
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0][0].providers[0]).toMatchObject({ id: 'a', name: '自定义供应商', apiKey: '••••••' });
});

it('syncs category controls and keeps selected skills when the content area shrinks and grows', async () => {
  const picker = find('.settings-tab-picker select');
  picker.value = 'skills';
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(find('.skill-table tbody input')).toBeTruthy());
  expect(find('.settings-nav [aria-current]').textContent).toContain('Skills');
  find('.skill-table tbody input').click();
  await nextTick();
  resizeMain(300);
  await vi.waitFor(() => expect(find('.skill-controls')).toBeTruthy());
  expect(find('.skill-table tbody').textContent).toContain('检查参考文献');
  expect(root.textContent).toContain('已选 1 个');
  resizeMain(780);
  await vi.waitFor(() => expect(find('.skill-controls')).toBeNull());
  expect(find('.skill-table tbody input').checked).toBe(true);
  find('.settings-main').scrollTop = 200;
  find('.settings-nav button').click();
  await nextTick();
  expect(picker.value).toBe('ai');
  expect(find('.settings-main').scrollTop).toBe(0);
  expect(save).not.toHaveBeenCalled();
});
