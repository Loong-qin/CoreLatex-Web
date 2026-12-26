// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import ChangesetBar from './ChangesetBar.vue';
import { useEditorStore } from '../../stores/editor.js';
import { api } from '../../api.js';
import { editorRuntime } from '../../lib/editorRuntime.js';

const ui = vi.hoisted(() => ({ toast: vi.fn(), error: vi.fn(), confirm: vi.fn().mockResolvedValue(true) }));
vi.mock('../../api.js', async (original) => ({ ...(await original()), api: { get: vi.fn(), raw: vi.fn(), post: vi.fn() } }));
vi.mock('../../stores/ui.js', () => ({ useUiStore: () => ui }));
vi.mock('../../lib/collabClient.js', () => ({
  detachProjectCollab: vi.fn(), subscribeProjectPresence: () => () => {}, detachAllCollab: vi.fn(), setPresenceListener: vi.fn(),
  pendingProjectEdits: vi.fn(),
}));
const mounted = [];
const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
};
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.get.mockImplementation(async (path) => path.includes('/diff?')
    ? { before: 'original\n', after: '<script>proposal</script>\n' }
    : { base: 'original\n', pending: true });
  api.raw.mockResolvedValue({ text: async () => 'changed\n' });
});
afterEach(() => {
  editorRuntime.register(null);
  for (const { app, el } of mounted.splice(0)) { app.unmount(); el.remove(); }
});
const file = (filePath, applied) => ({ filePath, applied, status: 'pending', adds: 1, dels: 1 });
const cs = (id, applied, files) => ({ id, applied, files, status: 'pending' });
async function mount(changesets) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useEditorStore();
  store.projectId = 'p';
  store.pendingChangesets = changesets;
  store.openDiffReview = vi.fn().mockResolvedValue(true);
  store.loadPendingChangesets = vi.fn().mockResolvedValue();
  store.acceptChangeset = vi.fn().mockResolvedValue();
  store.revertChangeset = vi.fn().mockResolvedValue();
  store.applyProposalForReview = vi.fn().mockResolvedValue(true);
  store.resolvePendingChangesets = vi.fn().mockResolvedValue(true);
  const app = createApp(ChangesetBar);
  app.use(pinia);
  app.component('el-button', {
    props: ['disabled'],
    setup(props, { attrs, slots }) {
      return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.());
    },
  });
  app.component('el-tag', { setup: (_, { slots }) => () => h('span', slots.default?.()) });
  app.component('el-dialog', {
    props: ['modelValue', 'title'],
    setup(props, { slots }) {
      return () => props.modelValue ? h('section', { class: 'test-dialog' }, [
        h('h3', props.title), slots.default?.(), slots.footer?.(),
      ]) : null;
    },
  });
  const el = document.createElement('div');
  document.body.appendChild(el);
  app.mount(el);
  mounted.push({ app, el });
  await flush();
  return { el, store };
}
const button = (el, text) => [...el.querySelectorAll('button')].find((b) => b.textContent === text);

describe('mixed applied state and proposal review', () => {
  it('counts pending files rather than batches, including binaries and same-file proposals', async () => {
    const binary = name => ({ ...file(`Fig/${name}.pdf`, true), binary: true, beforeBytes: 13000, afterBytes: 12000 });
    const { el, store } = await mount([
      cs(1, true, [file('main.tex', true), binary('steps-a'), binary('steps-b')]),
      cs(2, false, [file('main.tex', false), binary('steps-c')]),
      cs(3, true, [binary('budget-a')]),
      cs(4, true, [binary('budget-b')]),
      cs(5, true, [binary('budget-c'), file('main.tex', true)]),
    ]);
    expect(el.querySelector('.cs-summary').textContent).toContain('7 个文件');
    expect(el.querySelectorAll('.cs-file')).toHaveLength(7);
    store.pendingChangesets[0].files[0].status = 'accepted';
    store.pendingChangesets[0].files[1].status = 'reverted';
    await flush();
    expect(el.querySelector('.cs-summary').textContent).toContain('6 个文件');
    expect(el.querySelectorAll('.cs-file')).toHaveLength(6);
    expect(el.querySelector('.file-path').textContent).toBe('Fig/steps-b.pdf');
    expect([...el.querySelectorAll('.file-path')].filter(node => node.textContent === 'main.tex')).toHaveLength(1);
    for (const change of store.pendingChangesets) {
      for (const changed of change.files) changed.status = 'accepted';
    }
    await flush();
    expect(el.querySelector('.changeset-bar')).toBeNull();
  });

  it('reviews an applied file even when another file keeps its parent unapplied', async () => {
    const { el, store } = await mount([cs(1, false, [file('a.tex', true), file('b.tex', false)])]);
    const rows = el.querySelectorAll('.cs-file');
    expect(rows[0].textContent).toContain('已应用');
    expect(rows[1].textContent).toContain('待应用');
    button(rows[0], '审查').click();
    await flush();
    expect(store.openDiffReview).toHaveBeenCalledWith([1], 'a.tex', true);
    button(rows[1], '审查提案').click();
    await flush();
    expect(api.get).toHaveBeenCalledWith('/api/projects/p/changesets/1/diff?file=b.tex', { cache: 'no-store' });
    expect(el.querySelector('.proposal-diff').textContent).toContain('original');
    expect(el.querySelector('.proposal-diff').textContent).toContain('<script>proposal</script>');
    expect(el.querySelector('.proposal-diff script')).toBeNull();
    expect(el.querySelector('.proposal-diff input, .proposal-diff textarea, [contenteditable=true]')).toBeNull();
  });

  it('separates same-file proposals from live review and supports legacy parent flags', async () => {
    const { el, store } = await mount([
      cs(1, false, [file('a.tex', true)]),
      cs(2, true, [file('a.tex', false)]),
      cs(3, true, [file('a.tex', undefined)]),
    ]);
    button(el, '审查已应用').click();
    await flush();
    expect(store.openDiffReview).toHaveBeenCalledWith([1, 3], 'a.tex', true);
    button(el, '审查提案').click();
    await flush();
    const requests = api.get.mock.calls.map(([path]) => path).filter((path) => path.includes('/diff?'));
    expect(requests).toEqual(['/api/projects/p/changesets/2/diff?file=a.tex']);
  });

  it('automatically shows the latest overlapping text before explicitly applying it', async () => {
    const { el, store } = await mount([cs(1, false, [file('new.tex', false)])]);
    store.acceptChangeset.mockRejectedValueOnce(Object.assign(new Error('请先处理冲突'), { status: 409 }));
    button(el, '审查提案').click();
    await flush();
    api.get.mockResolvedValue({ before: 'edited by author\n', after: 'updated proposal\n', proposalRevision: 2, reviewedContentHash: 'shown-text' });
    button(el, '应用此提案').click();
    await flush();
    expect(store.acceptChangeset).toHaveBeenCalledOnce();
    expect(store.acceptChangeset).toHaveBeenCalledWith(1, 'new.tex', 0, undefined);
    expect(ui.error).not.toHaveBeenCalled();
    expect(el.querySelector('.test-dialog').textContent).toContain('这处正文也已被编辑');
    expect(el.querySelector('.proposal-diff').textContent).toContain('edited by author');
    expect(el.querySelector('.proposal-diff').textContent).toContain('updated proposal');
    button(el, '应用此提案').click();
    await flush();
    expect(store.acceptChangeset).toHaveBeenNthCalledWith(2, 1, 'new.tex', 2, 'shown-text');
    expect(el.querySelector('.test-dialog')).toBeNull();
  });

  it('discards only the viewed proposal file and closes after success', async () => {
    const { el, store } = await mount([cs(1, false, [file('new.tex', false), file('other.tex', false)])]);
    button(el.querySelector('.cs-file'), '审查提案').click();
    await flush();
    button(el, '放弃此提案').click();
    await flush();
    expect(store.revertChangeset).toHaveBeenCalledWith(1, 'new.tex', 0);
    expect(el.querySelector('.test-dialog')).toBeNull();
  });

  it('ignores proposal responses after switching projects', async () => {
    let resolve;
    const late = new Promise((r) => { resolve = r; });
    const { el, store } = await mount([cs(1, false, [file('new.tex', false)])]);
    api.get.mockReturnValue(late);
    button(el, '审查提案').click();
    store.reset();
    store.projectId = 'next';
    await nextTick();
    resolve({ before: '', after: 'stale' });
    await flush();
    expect(el.querySelector('.test-dialog')).toBeNull();
    expect(el.textContent).not.toContain('stale');
  });
});


describe('binary file review', () => {
  it('shows byte counts without reading binary data as text or opening CodeMirror review', async () => {
    const { el, store } = await mount([cs(1, true, [{ ...file('figure.png', true), binary: true, beforeBytes: 1024, afterBytes: 2048 }])]);
    store.loadTree = vi.fn(async () => {});
    expect(el.textContent).toContain('二进制文件'); expect(el.textContent).toContain('1.0 KB → 2.0 KB');
    expect(api.raw).not.toHaveBeenCalled(); expect(api.get).not.toHaveBeenCalled();
    expect(button(el, '审查')).toBeUndefined();
    button(el, '保留文件').click(); await flush();
    expect(store.resolvePendingChangesets).toHaveBeenCalledWith('accept', { filePath: 'figure.png', appliedOnly: true }); expect(store.openDiffReview).not.toHaveBeenCalled();
  });
  it('reviews binary proposals as whole files without textual diff rows', async () => {
    api.get.mockResolvedValue({ binary: true, before: null, after: null, beforeBytes: 0, afterBytes: 4096, patch: '' });
    const { el, store } = await mount([cs(2, false, [{ ...file('figure.pdf', false), binary: true, beforeBytes: 0, afterBytes: 4096 }])]);
    button(el, '审查提案').click(); await flush();
    expect(el.querySelector('.test-dialog').textContent).toContain('4.0 KB');
    expect(el.querySelector('.proposal-diff')).toBeNull();
    button(el, '应用此提案').click(); await flush();
    expect(store.acceptChangeset).toHaveBeenCalledWith(2, 'figure.pdf', 0, undefined);
  });
});

describe('whole review actions', () => {
  it.each([['应用', 'accept'], ['撤销', 'revert']])('uses %s for only the selected text file and leaves a different inline review open', async (label, action) => {
    const { el, store } = await mount([cs(1, true, [file('main.tex', true), file('other.tex', true)])]);
    store.diffReview = { filePath: 'other.tex', applied: true, hunks: [] };
    await flush();
    const [main, other] = el.querySelectorAll('.cs-file');
    expect(button(other, label)).toBeUndefined();
    button(main, label).click();
    await flush();
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(store.resolvePendingChangesets).toHaveBeenCalledTimes(1);
    expect(store.resolvePendingChangesets).toHaveBeenCalledWith(action, { filePath: 'main.tex', isActive: expect.any(Function) });
    expect(store.diffReview?.filePath).toBe('other.tex');
  });

  it('keeps a manual draft if discarding it is cancelled', async () => {
    const { el, store } = await mount([cs(1, true, [file('main.tex', true)])]);
    store.reviewDrafts.set('main.tex', { edits: { 0: '手改' } });
    ui.confirm.mockResolvedValueOnce(false);
    await flush();
    button(el, '全部撤销').click();
    await flush();
    expect(ui.confirm).toHaveBeenCalledTimes(1);
    expect(ui.confirm.mock.calls[0][0]).toContain('草稿');
    expect(store.resolvePendingChangesets).not.toHaveBeenCalled();
    expect(store.reviewDrafts.get('main.tex').edits).toEqual({ 0: '手改' });
  });

  it('opens without a selected hunk and reports the remaining count while synchronizing', async () => {
    const { el, store } = await mount([cs(1, true, [file('a.tex', true)])]);
    store.activeFile = 'a.tex';
    store.diffReview = { filePath: 'a.tex', applied: true, hunkIdx: -1,
      hunks: Array.from({ length: 5 }, (_, from) => ({ from, adds: 1, dels: 1 })) };
    await flush();
    expect(el.querySelector('.rev-pos').textContent).toBe('0/5');
    expect(button(el, '保留此修改').disabled).toBe(true);
    expect(button(el, '撤销此修改').disabled).toBe(true);
    for (const flag of ['stale', 'refreshing', 'waitingForRoom', 'busy', 'reviewBusy']) {
      const target = flag === 'reviewBusy' ? store : store.diffReview;
      target[flag] = true; await flush();
      expect(el.querySelector('[title="上一处修改"]').disabled).toBe(true);
      expect(el.querySelector('[title="下一处修改"]').disabled).toBe(true);
      if (store.diffReviewSyncing) expect(el.querySelector('.rev-pos').textContent).toBe('剩余 5 处');
      target[flag] = false; await flush();
    }
    el.querySelector('[title="下一处修改"]').click(); await flush();
    expect(el.querySelector('.rev-pos').textContent).toBe('1/5');
    expect(button(el, '保留此修改').disabled).toBe(false);
    expect(button(el, '撤销此修改').disabled).toBe(false);
    store.activeFile = 'other.tex';
    await flush();
    expect(button(el, '保留此修改').disabled).toBe(true);
    expect(button(el, '撤销此修改').disabled).toBe(true);
  });

  it('can keep the next change immediately after undoing the middle of five', async () => {
    const filePath = 'sn-article.tex';
    const changesets = [cs(1, true, [file(filePath, true)])];
    const { el, store } = await mount(changesets);
    store.activeFile = filePath;
    const lines = ['one', 'two', 'three', 'four', 'five'];
    const text = values => values.join('\nunchanged\n');
    const base = text(lines);
    const edited = lines.map(value => value.toUpperCase());
    let current = text(edited);
    editorRuntime.register({ state: { doc: { toString: () => current } } });
    store._openReviewSnapshot([1], filePath, true, false, { base, current, revision: 10, pending: true });
    store.gotoDiffHunk(2);
    api.post.mockImplementationOnce(async (_, decision) => {
      expect(decision).toMatchObject({ file: filePath, action: 'revert', revision: 10, docFrom: 5 });
      edited[2] = lines[2];
      current = text(edited);
      return { base, current, pending: true, resolved: true, revision: 11, changesets };
    }).mockImplementationOnce(async (_, decision) => {
      expect(decision).toMatchObject({ file: filePath, action: 'accept', revision: 11, docFrom: 7 });
      return { base: base.replace('four', 'FOUR'), current, pending: true, resolved: true, revision: 12, changesets };
    });
    await flush();
    expect(el.querySelector('.rev-pos').textContent).toBe('3/5');
    api.get.mockClear();
    button(el, '撤销此修改').click();
    await flush();
    expect(el.querySelector('.rev-pos').textContent).toBe('3/4');
    expect(button(el, '保留此修改').disabled).toBe(false);
    button(el, '保留此修改').click();
    await flush();
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(el.querySelector('.rev-pos').textContent).toBe('3/3');
    expect(button(el, '撤销此修改').disabled).toBe(false);
    expect(api.get).not.toHaveBeenCalled();
    expect(ui.error).not.toHaveBeenCalled();
  });

  it('uses a single grouped store operation and suppresses rapid duplicate clicks', async () => {
    const { el, store } = await mount([cs(1, true, [file('a.tex', true)]), cs(2, true, [file('a.tex', true)])]);
    let finish; store.resolvePendingChangesets.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const apply = button(el, '全部应用'); apply.click(); apply.click(); await nextTick();
    expect(store.resolvePendingChangesets).toHaveBeenCalledTimes(1);
    expect(store.resolvePendingChangesets).toHaveBeenCalledWith('accept', expect.objectContaining({ isActive: expect.any(Function) }));
    expect(button(el, '全部撤销').disabled).toBe(true); expect(store.acceptChangeset).not.toHaveBeenCalled();
    expect(ui.confirm).not.toHaveBeenCalled();
    finish(true); await flush(); expect(ui.toast).toHaveBeenCalledTimes(1); expect(ui.toast).toHaveBeenCalledWith('已应用全部待审修改');
  });
  it('refreshes and reports an unresolved conflict without showing a success toast', async () => {
    const { el, store } = await mount([cs(1, true, [file('a.tex', true)])]);
    store.diffReview = { filePath: 'a.tex', hunks: [] };
    store.refreshDiffReview = vi.fn().mockResolvedValue(false);
    store.resolvePendingChangesets.mockRejectedValue(Object.assign(new Error('文档已变化'), { status: 409 }));
    button(el, '全部撤销').click(); button(el, '全部撤销').click(); await flush();
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(store.resolvePendingChangesets).toHaveBeenCalledTimes(1);
    expect(store.loadPendingChangesets).toHaveBeenCalledTimes(1); expect(store.refreshDiffReview).toHaveBeenCalledWith({ quiet: true });
    expect(ui.error).toHaveBeenCalledWith('文档已变化'); expect(ui.toast).not.toHaveBeenCalled();
  });

  it('opens only the affected proposal preview after a batch needs overlap confirmation', async () => {
    const { el, store } = await mount([cs(1, false, [file('first.tex', false), file('second.tex', false)])]);
    api.get.mockResolvedValue({ before: 'my revision\n', after: 'new proposal\n', reviewedContentHash: 'shown-text' });
    store.resolvePendingChangesets.mockRejectedValue(Object.assign(new Error('正文变化'), {
      status: 409, reviewProposal: { id: 1, filePath: 'second.tex' },
    }));
    button(el, '全部应用').click(); await flush();
    expect(store.acceptChangeset).not.toHaveBeenCalled();
    expect(el.querySelector('.test-dialog h3').textContent).toContain('second.tex');
    expect(el.querySelector('.proposal-diff').textContent).toContain('my revision');
    expect(ui.error).not.toHaveBeenCalled();
    expect(ui.toast).not.toHaveBeenCalled();
  });
  it('reports rejected batches without claiming partial success', async () => {
    const { el, store } = await mount([cs(1, true, [file('a.tex', true)])]);
    store.resolvePendingChangesets.mockRejectedValue(new Error('提案冲突'));
    button(el, '全部应用').click(); await flush();
    expect(ui.error).toHaveBeenCalledTimes(1); expect(ui.error).toHaveBeenCalledWith('提案冲突'); expect(ui.toast).not.toHaveBeenCalled();
  });
});


describe('proposal review binds the version that was displayed', () => {
  it.each([true, false])('does not take a newer list version when resolving an old text diff (accept=%s)', async accept => {
    const original = { ...cs(8, false, [file('main.tex', false)]), proposalRevision: 2 };
    api.get.mockResolvedValue({ before: 'original\n', after: 'viewed version two\n', proposalRevision: 2 });
    const { el, store } = await mount([original]);
    button(el, '审查提案').click(); await flush();
    expect(el.querySelector('.proposal-diff').textContent).toContain('viewed version two');
    store.pendingChangesets = [{ ...original, proposalRevision: 3 }]; await flush();
    expect(el.querySelector('.proposal-diff').textContent).toContain('viewed version two');
    const operation = accept ? store.acceptChangeset : store.revertChangeset;
    operation.mockRejectedValue(Object.assign(new Error('提案版本已更新'), { status: 409 }));
    api.get.mockResolvedValue({ before: 'original\n', after: 'new version three\n', proposalRevision: 3 });
    button(el, accept ? '应用此提案' : '放弃此提案').click(); await flush();
    expect(operation).toHaveBeenCalledWith(8, 'main.tex', 2, ...(accept ? [undefined] : []));
    expect(ui.error).not.toHaveBeenCalled(); expect(ui.toast).not.toHaveBeenCalled();
    expect(el.querySelector('.proposal-diff').textContent).toContain('new version three');
  });

  it('binds a binary proposal to the diff response version, including revision zero', async () => {
    api.get.mockResolvedValue({ binary: true, beforeBytes: 10, afterBytes: 20, proposalRevision: 0 });
    const original = { ...cs(4, false, [{ ...file('figure.pdf', false), binary: true }]), proposalRevision: 0 };
    const { el, store } = await mount([original]);
    button(el, '审查提案').click(); await flush();
    store.pendingChangesets = [{ ...original, proposalRevision: 1 }]; await flush();
    button(el, '应用此提案').click(); await flush();
    expect(store.acceptChangeset).toHaveBeenCalledWith(4, 'figure.pdf', 0, undefined);
  });
});

describe('collapsible file list keeps the editor area usable', () => {
  it('shows a bounded scrollable list by default and toggles collapse without dropping rows or the summary', async () => {
    const { el } = await mount([cs(1, true, [file('a.tex', true), file('b.tex', true), file('c.tex', true)])]);
    const list = el.querySelector('.cs-list');
    const toggle = el.querySelector('.cs-toggle');
    expect(list).toBeTruthy();
    expect(el.querySelectorAll('.cs-file').length).toBe(3);
    expect(el.querySelector('.cs-summary').textContent).toContain('3 个文件');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(list.style.display).not.toBe('none');
    toggle.click(); await flush();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(list.style.display).toBe('none');
    expect(el.querySelectorAll('.cs-file').length).toBe(3);
    expect(el.querySelector('.cs-summary').textContent).toContain('3 个文件');
    toggle.click(); await flush();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(list.style.display).not.toBe('none');
  });

  it('auto-expands the list when an inline review opens so hunk controls stay visible', async () => {
    const { el, store } = await mount([cs(1, true, [file('a.tex', true)])]);
    el.querySelector('.cs-toggle').click(); await flush();
    expect(el.querySelector('.cs-list').style.display).toBe('none');
    store.diffReview = { filePath: 'a.tex', applied: true, hunkIdx: 0, hunks: [{ from: 0, adds: 1, dels: 1 }] };
    await flush();
    expect(el.querySelector('.cs-list').style.display).not.toBe('none');
  });

  it('auto-expands and opens proposal diff dialog when requestProposalReview is triggered after an interrupted run', async () => {
    const { el, store } = await mount([cs(9, false, [file('interrupted.tex', false)])]);
    el.querySelector('.cs-toggle').click(); await flush();
    expect(el.querySelector('.cs-list').style.display).toBe('none');
    store.requestProposalReview('interrupted.tex');
    await flush();
    expect(el.querySelector('.cs-list').style.display).not.toBe('none');
    expect(el.querySelector('.test-dialog h3').textContent).toContain('interrupted.tex');
    expect(api.get).toHaveBeenCalledWith('/api/projects/p/changesets/9/diff?file=interrupted.tex', { cache: 'no-store' });
    expect(store.proposalReviewRequest).toBeNull();
  });

  it('provides one-click inline review conversion for unapplied text proposals', async () => {
    const { el, store } = await mount([cs(12, false, [file('draft.tex', false)])]);
    const inlineBtn = button(el, '逐条审查');
    expect(inlineBtn).toBeTruthy();
    inlineBtn.click();
    await flush();
    expect(store.applyProposalForReview).toHaveBeenCalledWith([12], 'draft.tex');

    // Inside the proposal dialog, 应用并逐条审查 converts that specific revision into inline review.
    button(el, '审查提案').click();
    await flush();
    const modalInlineBtn = button(el, '应用并逐条审查');
    expect(modalInlineBtn).toBeTruthy();
    modalInlineBtn.click();
    await flush();
    expect(store.applyProposalForReview).toHaveBeenLastCalledWith([12], 'draft.tex', { 12: 0 });
    expect(el.querySelector('.test-dialog')).toBeNull();
  });
});
