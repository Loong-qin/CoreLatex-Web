// @vitest-environment jsdom
// CoreAgent v2 交互体验与状态管理单元测试：
// 多会话切换/新建/重命名/删除、项目记忆管理、阶段条、失败乐观消息回滚、快捷模式与发现行号跳转。
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import AgentSessionBar from './AgentSessionBar.vue';
import AgentMemoryDrawer from './AgentMemoryDrawer.vue';
import AgentStageStrip from './AgentStageStrip.vue';
import AgentWorkerPopover from './AgentWorkerPopover.vue';
import { useAgentStore } from '../../stores/agent.js';
import * as apiModule from '../../api.js';

const mounted = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (mounted.length) {
    const { app, el } = mounted.pop();
    app.unmount();
    el.remove();
  }
});

function mountComp(component, props = {}) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { render: () => null } }],
  });
  const emitted = [];
  const listeners = {};
  for (const ev of ['select', 'create', 'rename', 'pin', 'delete', 'close', 'refresh', 'update', 'navigate', 'update:modelValue']) {
    const key = 'on' + ev[0].toUpperCase() + ev.slice(1);
    listeners[key] = (payload) => emitted.push({ event: ev, payload });
  }
  const app = createApp({ render: () => h(component, { ...props, ...listeners }) });
  app.use(pinia);
  app.use(router);
  app.mount(el);
  mounted.push({ app, el });
  return { el, app, emitted };
}

describe('CoreAgent v2 前端组件与状态管理', () => {
  it('AgentSessionBar 支持打开列表、新建、置顶与二次点击确认删除', async () => {
    const chats = [
      { id: 1, title: '主稿润色', pinned: true, messageCount: 6, lastMessagePreview: '已修改引言' },
      { id: 2, title: '审稿回复', pinned: false, messageCount: 2, lastMessagePreview: '核对 R1' },
    ];
    const { el, emitted } = mountComp(AgentSessionBar, { chats, activeChatId: 1 });
    expect(el.querySelector('.session-title').textContent).toBe('主稿润色');
    expect(el.querySelector('.session-count').textContent).toBe('2');

    el.querySelector('.session-new-btn').click();
    await nextTick();
    expect(emitted.some((e) => e.event === 'create')).toBe(true);

    el.querySelector('.session-trigger').click();
    await nextTick();
    expect(el.querySelectorAll('.session-item').length).toBe(2);

    // 切换会话
    el.querySelectorAll('.session-item-main')[1].click();
    await nextTick();
    expect(emitted.some((e) => e.event === 'select' && e.payload === 2)).toBe(true);
  });

  it('AgentSessionBar 显示项目内的会话编号，置顶和切换仍使用原始 ID', async () => {
    const chats = [{ id: 35, seq: 2, pinned: true }, { id: 51, seq: 4 }];
    const { el, emitted } = mountComp(AgentSessionBar, { chats, activeChatId: '35' });
    expect(el.querySelector('.session-title').textContent).toBe('会话 #2');
    el.querySelector('.session-trigger').click();
    await nextTick();
    expect([...el.querySelectorAll('.session-item-name')].map(node => node.textContent)).toEqual(['对话 #2', '对话 #4']);
    el.querySelector('[aria-label="取消置顶"]').click();
    el.querySelectorAll('.session-item-main')[1].click();
    expect(emitted).toContainEqual({ event: 'pin', payload: 35 });
    expect(emitted).toContainEqual({ event: 'select', payload: 51 });
  });

  it('旧版服务的无标题会话按创建顺序编号，置顶和搜索不会重排编号', async () => {
    const chats = [{ id: 51, pinned: true }, { id: 35 }, { id: 12, title: '审稿意见' }, { id: 48 }];
    const { el } = mountComp(AgentSessionBar, { chats, activeChatId: 35 });
    expect(el.querySelector('.session-title').textContent).toBe('会话 #2');
    el.querySelector('.session-trigger').click();
    await nextTick();
    const names = () => [...el.querySelectorAll('.session-item-name')].map(node => node.textContent);
    expect(names()).toEqual(['对话 #4', '对话 #2', '审稿意见', '对话 #3']);
    const search = el.querySelector('.session-search');
    search.value = '#2';
    search.dispatchEvent(new Event('input'));
    await nextTick();
    expect(names()).toEqual(['对话 #2']);
  });

  it('单个未命名会话保留默认对话标题', () => {
    const { el } = mountComp(AgentSessionBar, { chats: [{ id: 35, seq: 2 }], activeChatId: 35 });
    expect(el.querySelector('.session-title').textContent).toBe('默认对话');
  });

  it('置顶和重命名后保留会话摘要中的项目内编号', async () => {
    setActivePinia(createPinia());
    const store = useAgentStore();
    store.setProject('proj-1');
    store.activeChatId = 35;
    const chat = { id: 35, seq: 2, title: '', pinned: false };
    store.chats = [chat];
    const patch = vi.spyOn(apiModule.api, 'patch').mockImplementation(async (_url, changes) => {
      const updated = { ...store.chats[0], ...changes };
      return { chat: updated, chats: [updated] };
    });
    await store.togglePinChat(35);
    expect(patch).toHaveBeenCalledWith('/api/projects/proj-1/chats/35', { pinned: true });
    expect(store.activeChatMeta.seq).toBe(2);
    await store.renameChat(35, '主稿');
    expect(patch).toHaveBeenCalledWith('/api/projects/proj-1/chats/35', { title: '主稿' });
    expect(store.activeChatMeta).toMatchObject({ id: 35, seq: 2, pinned: true, title: '主稿' });
    expect(store.chats[0].seq).toBe(2);
  });

  it('AgentMemoryDrawer 支持按分类过滤、新增记忆与展示作者/智能体来源标记', async () => {
    const memories = [
      { id: 14, seq: 1, category: 'terminology', categoryLabel: '术语符号', title: '符号 θ', content: '表示模型参数', source: 'user', pinned: true },
      { id: 23, seq: 2, category: 'style', categoryLabel: '格式规范', title: 'IEEE 双栏', content: '图表标题使用 Sentence case', source: 'agent', pinned: false },
    ];
    const { el, emitted } = mountComp(AgentMemoryDrawer, { open: true, memories });
    expect(el.querySelectorAll('.memory-card').length).toBe(2);
    expect([...el.querySelectorAll('.memory-id-badge')].map(b => b.textContent)).toEqual(['#1', '#2']);
    expect(el.textContent).toContain('CoreAgent');

    // 按分类过滤
    const styleTab = [...el.querySelectorAll('.memory-tab')].find((b) => b.textContent.trim() === '格式规范');
    styleTab.click();
    await nextTick();
    expect(el.querySelectorAll('.memory-card').length).toBe(1);
    expect(el.textContent).toContain('IEEE 双栏');
    expect(el.querySelector('.memory-id-badge').textContent).toBe('#2');
    el.querySelector('[title="置顶记忆"]').click();
    expect(emitted).toContainEqual({ event: 'update', payload: { id: 23, patch: { pinned: true } } });

    // 打开新增表单并提交
    el.querySelector('.memory-add-btn').click();
    await nextTick();
    const titleInput = el.querySelector('.memory-input');
    const contentInput = el.querySelector('.memory-textarea');
    titleInput.value = '审稿人 R2 核心质疑';
    titleInput.dispatchEvent(new Event('input'));
    contentInput.value = '需要补充消融实验与方差统计';
    contentInput.dispatchEvent(new Event('input'));
    el.querySelector('.memory-form').dispatchEvent(new Event('submit'));
    await nextTick();
    expect(emitted.some((e) => e.event === 'create' && e.payload.title === '审稿人 R2 核心质疑')).toBe(true);
  });

  it('AgentStageStrip 渲染当前阶段并响应 waiting 状态', () => {
    const { el } = mountComp(AgentStageStrip, {
      stage: { stage: 'verifying', label: '核验与审阅', detail: '编译并核查 PDF' },
    });
    expect(el.querySelector('.stage-step.active').textContent).toContain('核验');
    expect(el.querySelector('.stage-detail').textContent).toContain('编译并核查 PDF');
  });

  it('AgentWorkerPopover 点击问题中的文件行号触发 navigate 跳转事件', async () => {
    const anchor = document.createElement('button');
    anchor.getBoundingClientRect = () => ({ left: 20, right: 120, top: 40, bottom: 64, width: 100, height: 24 });
    document.body.appendChild(anchor);
    const run = {
      executionId: 'rev-1',
      label: '审阅者',
      status: 'completed',
      report: {
        verdict: 'needs_changes',
        summary: '发现数据矛盾',
        findings: [{ severity: 'error', category: 'conflict', path: 'sections/exp.tex', line: 42, message: '样本数不一致' }],
      },
    };
    const { emitted } = mountComp(AgentWorkerPopover, { modelValue: true, anchor, run, active: true });
    await nextTick();
    const loc = document.body.querySelector('.finding-loc');
    expect(loc).toBeTruthy();
    expect(loc.textContent).toBe('sections/exp.tex:42');
    loc.click();
    await nextTick();
    expect(emitted.some((e) => e.event === 'navigate' && e.payload.path === 'sections/exp.tex' && e.payload.line === 42)).toBe(true);
    anchor.remove();
  });

  it('stores/agent 在初始 POST 返回 4xx/5xx 时回滚乐观用户消息，并正确响应 stage 与 memory_updated 事件', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useAgentStore();
    store.setProject('proj-1');
    store.settings = { hasKey: true, model: 'test-model', models: [{ id: 'm1', model: 'test-model', enabled: true, hasKey: true }] };
    store.activeChatId = 10;

    vi.spyOn(apiModule, 'ssePost').mockRejectedValue(new apiModule.ApiError(409, '维护中'));
    const ok = await store.sendMessage('proj-1', '请帮我修改正文');
    expect(ok).toBe(false);
    expect(store.messages).toHaveLength(0);
    expect(store.lastError).toBe('维护中');

    // 验证 stage 与 memory_updated 事件处理
    const loadMemSpy = vi.spyOn(store, 'loadMemories').mockResolvedValue([]);
    const stream = store._beginStream({ requestId: 'req-1' });
    store._onEvent({ type: 'stage', stage: 'verifying', label: '核验与审阅', detail: '独立审阅中', stages: [] }, stream);
    expect(store.currentStage.stage).toBe('verifying');
    expect(store.currentStage.detail).toBe('独立审阅中');

    store._onEvent({ type: 'memory_updated' }, stream);
    expect(loadMemSpy).toHaveBeenCalledWith('proj-1');

    // 验证实时 chat_title 事件即时刷新活跃会话名称与列表
    store.chats = [{ id: 10, title: '', titleSource: '' }];
    store.activeChatMeta = { id: 10, title: '', titleSource: '' };
    store._onEvent({ type: 'chat_title', chatId: 10, title: '核对引言符号一致性', titleSource: 'fallback' }, stream);
    expect(store.activeChatMeta.title).toBe('核对引言符号一致性');
    expect(store.chats[0].title).toBe('核对引言符号一致性');

    // 验证 autoNameChat 请求语义命名并更新列表
    const postSpy = vi.spyOn(apiModule.api, 'post').mockResolvedValue({
      updated: true,
      chat: { id: 10, title: '引言符号一致性核查', titleSource: 'auto' },
      chats: [{ id: 10, title: '引言符号一致性核查', titleSource: 'auto' }],
    });
    await store.autoNameChat(10);
    expect(postSpy).toHaveBeenCalledWith('/api/projects/proj-1/chats/10/auto-title', expect.any(Object));
    expect(store.activeChatMeta.title).toBe('引言符号一致性核查');
    expect(store.activeChatMeta.titleSource).toBe('auto');
  });

  it('AgentMemoryDrawer 关闭按钮使用居中 SVG 图标并正常触发 close 事件', async () => {
    const { el, emitted } = mountComp(AgentMemoryDrawer, { open: true, memories: [] });
    const closeBtn = el.querySelector('.memory-close-btn');
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.querySelector('svg')).toBeTruthy();
    closeBtn.click();
    await nextTick();
    expect(emitted.some((e) => e.event === 'close')).toBe(true);
  });
});
