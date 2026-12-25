// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, ref } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import ChangesetBar from './ChangesetBar.vue';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { api } from '../../api.js';
import { PROJECT_CONTEXT } from '../../lib/projectContext.js';
import { renderPage } from '../../lib/pdfDocument.js';
import * as files from '../../lib/collabClient.js';

vi.mock('../../lib/pdfDocument.js', () => ({
  loadPdf: async () => ({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 600 }) }) }),
  renderPage: vi.fn(async () => ({ task: { promise: Promise.resolve(), cancel: vi.fn() } })),
}));

const file = filePath => ({ filePath, status: 'pending', applied: false, deletion: true,
  binary: /\.(png|pdf)$/.test(filePath), beforeBytes: 4096, afterBytes: 0 });
const proposal = (...paths) => ({ id: 7, proposalRevision: 3, status: 'pending', applied: false, files: paths.map(file) });
const asset = (filePath, fileReview, applied = false) => ({ filePath, fileReview, applied, status: 'pending',
  binary: true, beforeBytes: fileReview === 'add' ? 0 : 1024, afterBytes: fileReview === 'delete' ? 0 : 2048 });
const batch = (...items) => ({ ...proposal(), proposalRevision: 0, files: items });
const dialog = () => document.querySelector('.file-review');
const button = label => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === label);
const checkbox = () => document.querySelector('.review-check input');
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick(); };
const ready = () => vi.waitFor(() => expect(checkbox()).toBeTruthy());
const submit = async (label = '确认删除') => { checkbox().click(); await nextTick(); button(label).click(); await flush(); };
const images = () => [...document.querySelectorAll('.file-review img')];
async function loadImages(count) {
  await vi.waitFor(() => expect(images()).toHaveLength(count));
  for (const image of images()) image.dispatchEvent(new Event('load'));
  await ready();
}
let app, pinia, store, ui, active, authority, get, post, root;
function publish(...changesets) {
  authority = changesets;
  store._applyPendingChangesets(structuredClone(changesets));
}
beforeEach(() => {
  vi.clearAllMocks();
  let serial = 0;
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:test-' + ++serial; } static revokeObjectURL = vi.fn(); });
  pinia = createPinia();
  store = useEditorStore(pinia);
  store.projectId = 'p';
  ui = useUiStore(pinia);
  vi.spyOn(ui, 'toast').mockImplementation(() => {});
  vi.spyOn(ui, 'error').mockImplementation(() => {});
  active = ref(true);
  authority = [];
  vi.spyOn(api, 'raw').mockResolvedValue({ blob: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) });
  get = vi.spyOn(api, 'get').mockImplementation(async url => {
    if (url.includes('/changesets?')) return { changesets: structuredClone(authority) };
    if (url.includes('/tree?')) return { tree: [{ path: 'main.tex' }] };
    if (url.includes('/diff?')) {
      const path = decodeURIComponent(url.split('?file=')[1]);
      const cs = authority.find(change => url.includes('/' + change.id + '/diff'));
      return { ...cs.files.find(f => f.filePath === path), proposalRevision: cs.proposalRevision, before: '<script>原文</script> ' + path,
        after: '', reviewedContentHash: 'reviewed-' + path };
    }
    throw new Error(url);
  });
  post = vi.spyOn(api, 'post').mockImplementation(async (url, { filePath }) => {
    const changeset = structuredClone(authority.find(change => url.includes('/' + change.id + '/')) || proposal(filePath));
    const target = changeset.files.find(item => item.filePath === filePath);
    target.status = url.endsWith('/accept') ? 'accepted' : 'reverted';
    changeset.status = changeset.files.some(f => f.status === 'pending') ? 'pending' : target.status;
    authority = authority.filter(change => change.id !== changeset.id);
    if (changeset.status === 'pending') authority.push(changeset);
    return { changeset };
  });
  root = document.createElement('div');
  document.body.append(root);
  app = createApp(ChangesetBar).provide(PROJECT_CONTEXT, { active, editor: store }).use(pinia).use(ElementPlus);
  app.mount(root);
});
afterEach(() => {
  app.unmount();
  root.remove();
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('automatically reviews each new version without applying, and closing keeps the proposal pending', async () => {
  publish(proposal('a & b.tex'));
  await ready();
  expect(dialog().textContent).toContain('<script>原文</script> a & b.tex');
  expect(dialog().querySelector('script')).toBeNull();
  expect(button('确认删除').disabled).toBe(true);
  for (const label of ['全部保留', '全部撤销', '逐条审查', '审查提案', '应用此提案']) expect(button(label)).toBeUndefined();
  button('稍后处理').click();
  await store.loadPendingChangesets();
  await flush();
  expect(dialog()).toBeNull();
  expect(store.pendingChangesets).toHaveLength(1);
  button('审核删除').click();
  await ready();
  checkbox().click();
  publish({ ...proposal('a & b.tex'), proposalRevision: 4 });
  await flush();
  expect(checkbox().checked).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledWith('/api/projects/p/changesets/7/diff?file=a%20%26%20b.tex', { cache: 'no-store' });
});

it('binds confirmation to the selected file, clears the tab and supports restore after closing the dialog', async () => {
  store.openFile('main.tex');
  store.openFile('old.tex');
  publish(proposal('old.tex', 'keep.tex'));
  await ready();
  checkbox().click();
  dialog().querySelectorAll('nav button')[1].click();
  await flush();
  expect(checkbox().checked).toBe(false);
  button('保留文件').click();
  await flush();
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'keep.tex', expectedRevision: 3 });
  await ready();
  await submit();
  expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/accept', {
    filePath: 'old.tex', expectedRevision: 3, reviewedContentHash: 'reviewed-old.tex', confirmDeletion: true,
  });
  expect(store.openFiles).toEqual(['main.tex']);
  expect(store.activeFile).toBe('main.tex');
  expect(store.treeVersion).toBe(2);
  expect(dialog().textContent).toContain('同名文件');
  button('关闭').click();
  await flush();
  button('查看并恢复').click();
  await flush();
  post.mockRejectedValueOnce(Object.assign(new Error('已有同名文件'), { status: 409 }));
  button('恢复文件').click();
  await flush();
  expect(ui.error).toHaveBeenCalledWith('已有同名文件');
  expect(store.recentDeletions).toHaveLength(1);
  button('恢复文件').click();
  await flush();
  expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/restore', { filePath: 'old.tex', expectedRevision: 3 });
  expect(store.recentDeletions).toHaveLength(0);
  expect(store.treeVersion).toBe(3);
  expect(dialog()).toBeNull();
});

it.each(['figure.png', 'appendix.pdf'])('uses the existing binary preview and requires the reviewed hash for %s', async path => {
  publish(proposal(path));
  if (path.endsWith('png')) await loadImages(1);
  await ready();
  expect(api.raw).toHaveBeenCalledTimes(1);
  expect(api.raw.mock.calls[0][0]).toBe('/api/projects/p/changesets/7/preview?file=' + path + '&side=before&revision=3&hash=reviewed-' + path);
  await vi.waitFor(() => expect(dialog().querySelector('.file-preview')).toBeTruthy());
  expect(dialog().textContent).toContain('4.0 KB');
  expect(dialog().querySelector('pre')).toBeNull();
  if (path.endsWith('pdf')) await vi.waitFor(() => expect(renderPage).toHaveBeenCalled());
  else await vi.waitFor(() => expect(dialog().querySelector('img')?.alt).toBe(path));
  await submit();
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept',
    { filePath: path, expectedRevision: 3, reviewedContentHash: 'reviewed-' + path, confirmDeletion: true });
});

it('shows only the new image, never reads the working tree, and explicitly confirms an addition', async () => {
  const path = 'Fig/新 & old.png';
  publish(batch(asset(path, 'add')));
  await loadImages(1);
  expect(dialog().querySelector('figcaption').textContent).toContain('新增后');
  expect(api.raw).toHaveBeenCalledTimes(1);
  expect(api.raw).toHaveBeenCalledWith('/api/projects/p/changesets/7/preview?file=' + encodeURIComponent(path)
    + '&side=after&revision=0&hash=' + encodeURIComponent('reviewed-' + path), expect.objectContaining({ cache: 'no-store' }));
  expect(dialog().querySelector('.download-button')).toBeNull();
  expect(button('确认新增').disabled).toBe(true);
  await submit('确认新增');
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept',
    { filePath: path, expectedRevision: 0, reviewedContentHash: 'reviewed-' + path, confirmFile: true });
  expect(dialog()).toBeNull();
  expect(store.recentDeletions).toHaveLength(0);
});

it('requires both snapshots of a replacement, keeps the sides ordered, and refreshes the open preview', async () => {
  store.openFile('fig.svg');
  let finish;
  api.raw.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  publish(batch(asset('fig.svg', 'replace')));
  await vi.waitFor(() => expect(images()).toHaveLength(1));
  const figures = [...dialog().querySelectorAll('figure')];
  expect(figures.map(f => f.querySelector('strong').textContent)).toEqual(['替换前', '替换后']);
  expect(api.raw.mock.calls.map(([url]) => url)).toEqual(['before', 'after'].map(side =>
    '/api/projects/p/changesets/7/preview?file=fig.svg&side=' + side + '&revision=0&hash=reviewed-fig.svg'));
  images()[0].dispatchEvent(new Event('load'));
  await flush();
  expect(checkbox()).toBeNull();
  expect(button('确认替换').disabled).toBe(true);
  finish({ blob: async () => ({}) });
  await loadImages(2);
  expect(images().map(img => img.src)).toEqual(['blob:test-2', 'blob:test-1']);
  await submit('确认替换');
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept', {
    filePath: 'fig.svg', expectedRevision: 0, reviewedContentHash: 'reviewed-fig.svg', confirmFile: true,
  });
  expect(store.previewVersion).toBe(1);
  expect(store.activeFile).toBe('fig.svg');
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
});

it('aborts both old sides when switching to deletion and ignores a late snapshot from the previous file', async () => {
  let finish;
  api.raw.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  publish(batch(asset('first.png', 'replace'), { ...asset('remove.svg', 'delete'), deletion: true }));
  await vi.waitFor(() => expect(images()[0]?.alt).toBe('first.png'));
  const signal = api.raw.mock.calls[0][1].signal;
  dialog().querySelectorAll('nav button')[1].click();
  await vi.waitFor(() => expect(images()[0]?.alt).toBe('remove.svg'));
  expect(signal.aborted).toBe(true);
  expect(api.raw.mock.calls.at(-1)[0]).toContain('/preview?file=remove.svg&side=before&revision=0&hash=reviewed-remove.svg');
  finish({ blob: async () => ({}) });
  await flush();
  expect(checkbox()).toBeNull();
  expect(dialog().querySelectorAll('figure')).toHaveLength(1);
  await loadImages(1);
  await submit();
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept',
    { filePath: 'remove.svg', expectedRevision: 0, reviewedContentHash: 'reviewed-remove.svg', confirmDeletion: true });
});

it('cannot use ordinary acceptance, inline or batch paths for file reviews even when already applied', async () => {
  publish(batch(asset('new.png', 'add'), asset('updated.pdf', 'replace', true)));
  await loadImages(1);
  for (const path of ['new.png', 'updated.pdf']) {
    expect(await store.applyProposalForReview([7], path)).toBe(false);
    expect(await store.acceptChangeset(7, path, 0, 'hash')).toBe(false);
    expect(await store.acceptChangeset(7, path, 0, 'hash', { confirmDeletion: true })).toBe(false);
  }
  await store.resolvePendingChangesets('accept');
  await store.resolvePendingChangesets('revert');
  expect(post).not.toHaveBeenCalled();
  for (const label of ['逐条审查', '审查提案', '保留文件', '撤销文件', '全部保留', '全部撤销']) expect(button(label)).toBeUndefined();
});

it('blocks acceptance on a failed snapshot or image decode, preserving the option to discard a pending replacement', async () => {
  api.raw.mockRejectedValueOnce(new Error('不能读取快照'));
  publish(batch(asset('fig.png', 'replace')));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('不能读取快照'));
  expect(button('确认替换').disabled).toBe(true);
  button('重新加载').click();
  await loadImages(2);
  checkbox().click();
  images()[1].dispatchEvent(new Event('error'));
  await flush();
  expect(button('确认替换').disabled).toBe(true);
  expect(checkbox()).toBeNull();
  button('放弃替换').click();
  await flush();
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'fig.png', expectedRevision: 0 });
  expect(store.previewVersion).toBe(0);
});

it.each(['保留替换', '撤销替换'])('reviews both versions of an already applied PDF before %s', async action => {
  store.openFile('old.pdf');
  publish(batch(asset('old.pdf', 'replace', true)));
  await ready();
  expect(renderPage).toHaveBeenCalledTimes(2);
  expect(dialog().textContent).toContain('已替换');
  expect(dialog().textContent).not.toContain('确认后');
  expect(button('撤销替换').disabled).toBe(true);
  await submit(action);
  const accept = action === '保留替换';
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/' + (accept ? 'accept' : 'revert'), {
    filePath: 'old.pdf', expectedRevision: 0, ...(accept && { confirmFile: true, reviewedContentHash: 'reviewed-old.pdf' }),
  });
  expect(store.previewVersion).toBe(1);
});

it('blocks both undo and keep if a previously applied asset has since changed', async () => {
  get.mockResolvedValueOnce({ fileReview: 'replace', binary: true, proposalRevision: 0, conflict: true, conflictReason: '文件已变化' });
  publish(batch(asset('old.pdf', 'replace', true)));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('文件已变化'));
  expect(api.raw).not.toHaveBeenCalled();
  expect(button('撤销替换').disabled).toBe(true);
  expect(button('保留替换').disabled).toBe(true);
  expect(post).not.toHaveBeenCalled();
});

it('offers the immutable blob for an unsupported format and closes a reverted old addition', async () => {
  store.openFile('source.zip');
  publish(batch(asset('source.zip', 'add', true)));
  await ready();
  expect(dialog().querySelector('a[download="source.zip"]').href).toBe('blob:test-1');
  expect(api.raw.mock.calls[0][0]).toContain('/preview?file=source.zip&side=after');
  await submit('撤销新增');
  expect(store.openFiles).not.toContain('source.zip');
});

it('never routes a deletion through batch or inline review, including a mixed changeset', async () => {
  const mixed = proposal('old.tex', 'normal.tex');
  mixed.files[1].deletion = false;
  publish(mixed);
  await ready();
  expect(await store.applyProposalForReview([7], 'old.tex')).toBe(false);
  expect(await store.applyProposalForReview([7])).toBe(false);
  expect(await store.acceptChangeset(7, 'old.tex', 3, 'normal-hash')).toBe(false);
  expect(await store.acceptChangeset(7)).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(await store.resolvePendingChangesets('accept')).toBe(true);
  expect(await store.resolvePendingChangesets('revert')).toBe(true);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept', { filePath: 'normal.tex', expectedRevision: 3 });
  expect(store.pendingChangesets[0].files[0].status).toBe('pending');
});

it('separates a deletion from an edit to the same path and opens deletion review from the agent panel', async () => {
  const other = { ...proposal('same.tex'), id: 12 };
  other.files[0].deletion = false;
  publish(proposal('same.tex'), other);
  await ready();
  button('稍后处理').click();
  await flush();
  expect(root.querySelectorAll('.cs-file')).toHaveLength(1);
  const apply = vi.spyOn(store, 'applyProposalForReview').mockResolvedValue(true);
  button('逐条审查').click();
  await flush();
  expect(apply).toHaveBeenCalledWith([12], 'same.tex');
  store.requestProposalReview('same.tex');
  await ready();
  expect(dialog().textContent).toContain('same.tex');
  expect(post).not.toHaveBeenCalled();
});

it('keeps conflicts discardable, even without a valid hash or when a local save fails', async () => {
  get.mockResolvedValueOnce({ deletion: true, proposalRevision: 3, conflict: true, conflictReason: '已有后续修改' });
  publish(proposal('old.tex'));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('已有后续修改'));
  expect(button('确认删除').disabled).toBe(true);
  const edits = vi.spyOn(files, 'pendingProjectEdits').mockRejectedValue(new Error('未保存'));
  button('重新加载').click();
  await flush();
  expect(dialog().querySelector('[role="alert"]')).toBeTruthy();
  expect(button('确认删除').disabled).toBe(true);
  button('保留文件').click();
  await flush();
  expect(edits).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'old.tex', expectedRevision: 3 });
});

it('requires a fresh preview after a save or a 409 and preserves the open file and draft', async () => {
  store.openFile('old.tex');
  publish(proposal('old.tex'));
  await ready();
  vi.spyOn(files, 'pendingProjectEdits').mockResolvedValueOnce();
  await submit();
  expect(post).not.toHaveBeenCalled();
  expect(button('确认删除').disabled).toBe(true);
  button('重新加载').click();
  await ready();
  expect(checkbox().checked).toBe(false);
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  await submit();
  expect(ui.error).toHaveBeenLastCalledWith('文件已变化');
  expect(checkbox().checked).toBe(false);
  expect(store.openFiles).toContain('old.tex');
  expect(store.recentDeletions).toHaveLength(0);
  store.reviewDrafts.set('old.tex', { edits: { 0: '我的草稿' } });
  await flush();
  expect(dialog().textContent).toContain('手改草稿');
  expect(button('确认删除').disabled).toBe(true);
});

it('does not prompt on an inactive workspace or allow read-only decisions', async () => {
  active.value = false;
  publish(proposal('old.tex'));
  await flush();
  expect(dialog()).toBeNull();
  expect(get).not.toHaveBeenCalled();
  active.value = true;
  await ready();
  store.readOnly = true;
  await flush();
  expect(button('保留文件').disabled).toBe(true);
  expect(button('确认删除').disabled).toBe(true);
  expect(await store.acceptChangeset(7, 'old.tex', 3, 'hash', { confirmDeletion: true })).toBe(false);
  active.value = false;
  await flush();
  expect(dialog()).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('reads back the exact decision after a lost response without repeating a delete or losing restore', async () => {
  store.openFile('old.tex');
  publish(proposal('old.tex'));
  await ready();
  const accepted = proposal('old.tex');
  accepted.status = accepted.files[0].status = 'accepted';
  post.mockImplementationOnce(async () => {
    authority = [];
    get.mockResolvedValueOnce({ changeset: accepted });
    throw new TypeError('response lost');
  });
  await submit();
  expect(post).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/api/projects/p/changesets/7', { cache: 'no-store' });
  expect(store.openFiles).toHaveLength(0);
  expect(store.recentDeletions).toHaveLength(1);
  expect(button('恢复文件')).toBeTruthy();
});

it('blocks double submissions and never closes a same-name file in a newly selected project', async () => {
  publish(proposal('old.tex'));
  await ready();
  let finish;
  post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  checkbox().click();
  await nextTick();
  const confirm = button('确认删除');
  confirm.click();
  confirm.click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  store.reset();
  store.projectId = 'other';
  store.openFile('old.tex');
  const accepted = proposal('old.tex');
  accepted.status = accepted.files[0].status = 'accepted';
  finish({ changeset: accepted });
  await flush();
  expect(store.activeFile).toBe('old.tex');
  expect(store.recentDeletions).toHaveLength(0);
  expect(dialog()).toBeNull();
  expect(ui.toast).not.toHaveBeenCalled();
});

it('ignores a late preview when a different file or project is selected', async () => {
  let finish;
  get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  publish(proposal('first.tex', 'second.tex'));
  await vi.waitFor(() => expect(dialog()?.querySelector('nav')).toBeTruthy());
  dialog().querySelectorAll('nav button')[1].click();
  await ready();
  finish({ deletion: true, proposalRevision: 3, before: 'old preview', reviewedContentHash: 'wrong' });
  await flush();
  expect(dialog().textContent).not.toContain('old preview');
  expect(dialog().querySelector('pre').textContent).toContain('second.tex');
  store.reset();
  store.projectId = 'next';
  await flush();
  expect(dialog()).toBeNull();
  expect(post).not.toHaveBeenCalled();
});
