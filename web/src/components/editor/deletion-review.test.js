// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, ref } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import { routerKey } from 'vue-router';
import ElementPlus from 'element-plus';
import AgentPanel from './AgentPanel.vue';
import ChangesetBar from './ChangesetBar.vue';
import { useAgentStore } from '../../stores/agent.js';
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
const textEdit = (filePath, applied = false) => ({ filePath, applied, status: 'pending' });
const resolveUrl = '/api/projects/p/review/resolve-batch';
const dialog = () => document.querySelector('.file-review');
const button = (label, scope = dialog()?.closest('.el-dialog')) =>
  [...(scope?.querySelectorAll('button') || [])].find(node => node.textContent.trim() === label);
const queueAction = label => button(label, dialog()?.closest('.el-dialog')?.querySelector('.review-actions'));
const barAction = label => button(label, root.querySelector('.cs-head'));
const queueRows = () => [...document.querySelectorAll('.file-review.deletion-queue .deletion-row')];
const queueRow = path => queueRows().find(node => node.querySelector('bdi')?.textContent === path);
const textRow = path => [...document.querySelectorAll('.deletion-queue .text-review-row')].find(node => node.querySelector('bdi')?.textContent === path);
const barRow = path => [...root.querySelectorAll('.cs-file')].find(node => node.querySelector('.file-path')?.textContent === path);
const diffRequests = () => get.mock.calls.filter(([url]) => url.includes('/diff?'));
const checkbox = () => document.querySelector('.review-check input');
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick(); };
const queued = (...paths) => vi.waitFor(() => {
  expect(queueRows()).toHaveLength(paths.length);
  for (const path of paths) expect(queueRow(path)).toBeTruthy();
});
async function openDetails(path) {
  await vi.waitFor(() => expect(queueRow(path)).toBeTruthy());
  button('查看详情', queueRow(path)).click();
  await vi.waitFor(() => expect(dialog()?.querySelector('.review-detail')).toBeTruthy());
}
const deletionReady = () => vi.waitFor(() => {
  expect(dialog()?.querySelector('.review-detail')).toBeTruthy();
  expect(button('批准删除')?.disabled).toBe(false);
  expect(checkbox()).toBeNull();
});
async function approve(scope) {
  expect(checkbox()).toBeNull();
  const action = button('批准删除', scope);
  expect(action?.disabled).toBe(false);
  action.click();
  await flush();
}
const ready = () => vi.waitFor(() => expect(checkbox()).toBeTruthy());
const submit = async label => { checkbox().click(); await nextTick(); button(label).click(); await flush(); };
const images = () => [...document.querySelectorAll('.file-review img')];
async function loadImages(count, waitForReady = ready) {
  await vi.waitFor(() => expect(images()).toHaveLength(count));
  for (const image of images()) image.dispatchEvent(new Event('load'));
  await waitForReady();
}
let app, pinia, store, ui, active, authority, get, post, root;
function publish(...changesets) {
  authority = changesets;
  store._applyPendingChangesets(structuredClone(changesets));
}
function replyToBatch() {
  post.mockImplementationOnce(async (_, { action, files, fileReviews, proposals = [] }) => {
    authority = [];
    const status = action === 'accept' ? 'accepted' : 'reverted';
    return { ok: true, changesets: structuredClone(authority),
      results: files.map(({ filePath }) => ({ filePath, resolved: true, pending: false })),
      fileResults: fileReviews.map(({ id, filePath, kind, expectedRevision }) => ({ id, filePath, kind, expectedRevision, status })),
      proposalResults: proposals.map(({ id, filePath, expectedRevision }) => ({ id, filePath, expectedRevision, status })),
    };
  });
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
  vi.spyOn(ui, 'confirm').mockResolvedValue(true);
  active = ref(true);
  authority = [];
  vi.spyOn(api, 'raw').mockResolvedValue({ blob: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) });
  get = vi.spyOn(api, 'get').mockImplementation(async url => {
    if (url.includes('/changesets?')) return { changesets: structuredClone(authority) };
    if (url.includes('/tree?')) return { tree: [{ path: 'main.tex' }, { path: 'updated.pdf' }] };
    if (url.includes('/review/base?')) return { pending: true, revision: 6, base: 'old', current: 'new' };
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

it('lists even a single new deletion without loading a diff and keeps dismissed proposals pending', async () => {
  const path = 'a & b.tex';
  publish(proposal(path));
  await queued(path);
  for (const label of ['查看详情', '保留文件', '批准删除']) {
    expect(button(label, queueRow(path))?.disabled).toBe(false);
    expect(button(label, barRow(path))?.disabled).toBe(false);
  }
  expect(dialog().querySelector('pre, .file-preview, input[type="checkbox"]')).toBeNull();
  expect(diffRequests()).toHaveLength(0);
  for (const label of ['全部应用', '全部撤销']) {
    expect(queueAction(label)?.disabled).toBe(false);
    expect(barAction(label)?.disabled).toBe(false);
  }
  for (const label of ['全部保留', '逐条审查', '审查提案', '应用此提案']) expect(button(label, document)).toBeUndefined();
  button('稍后处理').click();
  await store.loadPendingChangesets();
  await flush();
  expect(dialog()).toBeNull();
  expect(store.pendingChangesets).toHaveLength(1);
  button('查看详情', barRow(path)).click();
  await deletionReady();
  expect(dialog().textContent).toContain('<script>原文</script> a & b.tex');
  expect(dialog().querySelector('script')).toBeNull();
  expect(get).toHaveBeenCalledWith('/api/projects/p/changesets/7/diff?file=a%20%26%20b.tex', { cache: 'no-store' });
  button('返回列表').click();
  await queued(path);
  button('稍后处理').click();
  await flush();
  publish({ ...proposal(path), proposalRevision: 4 });
  await queued(path);
  expect(diffRequests()).toHaveLength(1);
  expect(post).not.toHaveBeenCalled();
});

it('applies text proposals, deletions, additions and replacements together from the dialog and restores each deletion', async () => {
  const image = 'fig/旧 & 1.png';
  const text = { ...batch(textEdit('note.tex')), id: 20 };
  for (const path of ['main.tex', 'old.tex', image]) store.openFile(path);
  publish(proposal('old.tex', image), { ...batch(asset('new.png', 'add'), asset('updated.pdf', 'replace')), id: 11 }, text);
  await queued('old.tex', image, 'new.png', 'updated.pdf');
  expect(textRow('note.tex')).toBeTruthy();
  expect(dialog().querySelector('.queue-summary').textContent).toContain('5 个文件');
  expect(root.querySelector('.cs-summary').textContent).toContain('5 个文件');
  expect(root.querySelector('.cs-head').textContent).toContain('待删除 2 个文件');
  expect(dialog().closest('.el-dialog').querySelector('.queue-note').textContent).toContain('删除 2 个文件');
  expect(diffRequests()).toHaveLength(0);
  expect(checkbox()).toBeNull();
  replyToBatch();
  queueAction('全部应用').click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(api.raw).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(4);
  expect(get).toHaveBeenCalledWith('/api/projects/p/changesets/7/diff?file=' + encodeURIComponent(image), { cache: 'no-store' });
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, {
    action: 'accept', files: [], reconcile: true,
    proposals: [{ id: 20, filePath: 'note.tex', expectedRevision: 0 }],
    fileReviews: [
      { id: 7, filePath: 'old.tex', kind: 'delete', applied: false, expectedRevision: 3, reviewedContentHash: 'reviewed-old.tex', confirmDeletion: true },
      { id: 7, filePath: image, kind: 'delete', applied: false, expectedRevision: 3, reviewedContentHash: 'reviewed-' + image, confirmDeletion: true },
      { id: 11, filePath: 'new.png', kind: 'add', applied: false, expectedRevision: 0, reviewedContentHash: 'reviewed-new.png', confirmFile: true },
      { id: 11, filePath: 'updated.pdf', kind: 'replace', applied: false, expectedRevision: 0, reviewedContentHash: 'reviewed-updated.pdf', confirmFile: true },
    ],
  });
  expect(dialog()).toBeNull();
  expect(store.pendingChangesets).toHaveLength(0);
  expect(store.openFiles).toEqual(['main.tex']);
  const deleted = new Set([image, 'old.tex']);
  expect(store.recentDeletions.map(item => item.filePath).sort()).toEqual([...deleted]);
  for (let i = 0; i < 2; i++) {
    button('查看并恢复', root).click();
    await flush();
    const path = dialog().querySelector('.review-path bdi').textContent;
    expect(deleted.has(path)).toBe(true);
    button('恢复文件').click();
    await flush();
    expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/restore', { filePath: path, expectedRevision: 3 });
    deleted.delete(path);
    expect(store.recentDeletions.map(item => item.filePath)).toEqual([...deleted]);
  }
  expect(button('查看并恢复', root)).toBeUndefined();
});

it.each(['queue', 'bar'])('keeps all files directly from the %s when rejecting pending deletions', async source => {
  store.openFile('main.tex');
  publish(proposal('main.tex', 'appendix.pdf'));
  await queued('main.tex', 'appendix.pdf');
  if (source === 'bar') { button('稍后处理').click(); await flush(); }
  replyToBatch();
  const action = source === 'bar' ? barAction : queueAction;
  action('全部撤销').click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(0);
  expect(api.raw).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, {
    action: 'revert', files: [], reconcile: true, fileReviews: [
      { id: 7, filePath: 'main.tex', kind: 'delete', applied: false, expectedRevision: 3 },
      { id: 7, filePath: 'appendix.pdf', kind: 'delete', applied: false, expectedRevision: 3 },
    ],
  });
  expect(store.openFiles).toEqual(['main.tex']);
  expect(store.recentDeletions).toHaveLength(0);
  expect(store.pendingChangesets).toHaveLength(0);
  expect(dialog()).toBeNull();
});

it('rolls back text and attachments directly from the dialog and only binds hashes for applied attachments', async () => {
  store.openFile('added.png');
  store.openFile('updated.pdf');
  const text = { ...batch(textEdit('main.tex', true)), id: 20 };
  publish(batch(file('old.tex'), asset('new.png', 'add'), asset('added.png', 'add', true), asset('updated.pdf', 'replace', true)), text);
  await queued('old.tex', 'new.png', 'added.png', 'updated.pdf');
  expect(textRow('main.tex')).toBeTruthy();
  replyToBatch();
  queueAction('全部撤销').click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(2);
  expect(api.raw).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, {
    action: 'revert', files: [{ filePath: 'main.tex', revision: 6, current: 'new' }], reconcile: true, fileReviews: [
      { id: 7, filePath: 'old.tex', kind: 'delete', applied: false, expectedRevision: 0 },
      { id: 7, filePath: 'new.png', kind: 'add', applied: false, expectedRevision: 0 },
      { id: 7, filePath: 'added.png', kind: 'add', applied: true, expectedRevision: 0, reviewedContentHash: 'reviewed-added.png', confirmFile: true },
      { id: 7, filePath: 'updated.pdf', kind: 'replace', applied: true, expectedRevision: 0, reviewedContentHash: 'reviewed-updated.pdf', confirmFile: true },
    ],
  });
  expect(store.pendingChangesets).toHaveLength(0);
  expect(store.openFiles).toEqual(['updated.pdf']);
  expect(store.previewVersion).toBe(1);
  expect(store.recentDeletions).toHaveLength(0);
});

it.each(['accept', 'revert'])('resolves applied text, a text proposal and a deletion in one %s from the bar', async action => {
  const accepting = action === 'accept';
  const mixed = proposal('old.tex');
  mixed.files.push(textEdit('note.tex'), textEdit('main.tex', true));
  publish(mixed);
  await queued('old.tex');
  button('稍后处理').click();
  await flush();
  replyToBatch();
  barAction(accepting ? '全部应用' : '全部撤销').click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(accepting ? 1 : 0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, {
    action, reconcile: true,
    files: [{ filePath: 'main.tex', revision: 6, current: 'new' }],
    proposals: [{ id: 7, filePath: 'note.tex', expectedRevision: 3 }],
    fileReviews: [{ id: 7, filePath: 'old.tex', kind: 'delete', applied: false, expectedRevision: 3,
      ...(accepting && { reviewedContentHash: 'reviewed-old.tex', confirmDeletion: true }) }],
  });
  expect(store.pendingChangesets).toHaveLength(0);
  expect(store.recentDeletions).toHaveLength(accepting ? 1 : 0);
  expect(dialog()).toBeNull();
});

it.each(['accept', 'revert'])('can %s ten deletions and an active inline review in one click', async action => {
  const accepting = action === 'accept';
  const paths = Array.from({ length: 10 }, (_, i) => 'chapters/' + (i + 1) + '.tex');
  const text = { ...batch(textEdit('main.tex', true)), id: 11 };
  store.openFile(paths[0]);
  store.openFile('main.tex');
  publish(text);
  await store.openDiffReview([11], 'main.tex', true);
  store.gotoDiffHunk(0);
  publish(text, proposal(...paths));
  await queued(...paths);
  expect(textRow('main.tex')).toBeTruthy();
  expect(dialog().querySelector('.queue-summary').textContent).toContain('11 个文件');
  button('稍后处理').click();
  await flush();
  expect(root.querySelector('.rev-pos').textContent).toBe('1/1');
  expect(root.querySelector('.cs-summary').textContent).toContain('11 个文件');
  expect(root.querySelector('.cs-head').textContent).toContain('待删除 10 个文件');
  replyToBatch();
  barAction(accepting ? '全部应用' : '全部撤销').click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(accepting ? 10 : 0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, {
    action, reconcile: true, files: [{ filePath: 'main.tex', revision: 6, current: 'new' }],
    fileReviews: paths.map(filePath => ({ id: 7, filePath, kind: 'delete', applied: false, expectedRevision: 3,
      ...(accepting && { reviewedContentHash: 'reviewed-' + filePath, confirmDeletion: true }) })),
  });
  expect(store.diffReview).toBeNull();
  expect(store.pendingChangesets).toHaveLength(0);
  expect(store.openFiles).toEqual(accepting ? ['main.tex'] : [paths[0], 'main.tex']);
  expect(store.recentDeletions).toHaveLength(accepting ? 10 : 0);
});

it('approves only the chosen row without rendering binary previews and closes the queue after the last decision', async () => {
  const path = 'fig/图 & 1.png';
  store.openFile('main.tex');
  store.openFile(path);
  publish(proposal('main.tex', path));
  await queued('main.tex', path);
  expect(diffRequests()).toHaveLength(0);
  await approve(queueRow(path));
  expect(diffRequests()).toEqual([['/api/projects/p/changesets/7/diff?file=' + encodeURIComponent(path), { cache: 'no-store' }]]);
  expect(api.raw).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept', {
    filePath: path, expectedRevision: 3, reviewedContentHash: 'reviewed-' + path, confirmDeletion: true,
  });
  expect(store.openFiles).toEqual(['main.tex']);
  await queued('main.tex');
  // A fast first response can put the next row under the second mouse click.
  button('批准删除', queueRow('main.tex')).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  button('保留文件', queueRow('main.tex')).click();
  await flush();
  expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'main.tex', expectedRevision: 3 });
  expect(diffRequests()).toHaveLength(1);
  expect(dialog()).toBeNull();
  expect(store.pendingChangesets).toHaveLength(0);
  expect(store.recentDeletions.map(item => item.filePath)).toEqual([path]);
  expect(button('查看并恢复', root)).toBeTruthy();
});

it('keeps just the selected deletion from the bar without reading or approving any file', async () => {
  store.openFile('keep.tex');
  publish(proposal('keep.tex', 'other.tex'));
  await queued('keep.tex', 'other.tex');
  button('稍后处理').click();
  await flush();
  button('保留文件', barRow('keep.tex')).click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'keep.tex', expectedRevision: 3 });
  expect(store.openFiles).toEqual(['keep.tex']);
  expect(store.recentDeletions).toHaveLength(0);
  expect(barRow('other.tex')).toBeTruthy();
  expect(barRow('keep.tex')).toBeUndefined();
});

it.each([
  ['add', '应用'], ['add', '撤销'], ['replace', '应用'], ['replace', '撤销'],
])('resolves just one %s from the bar with %s without opening a preview', async (kind, label) => {
  const path = 'fig/图 & 1.png';
  const accepting = label === '应用';
  publish(batch(file('old.tex'), asset(path, kind)));
  await queued('old.tex', path);
  for (const text of ['查看详情', '应用', '撤销']) expect(button(text, queueRow(path))?.disabled).toBe(false);
  button('稍后处理').click();
  await flush();
  const row = barRow(path);
  for (const text of ['查看详情', '应用', '撤销']) expect(button(text, row)?.disabled).toBe(false);
  button(label, row).click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(api.raw).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(accepting ? 1 : 0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/' + (accepting ? 'accept' : 'revert'), {
    filePath: path, expectedRevision: 0, ...(accepting && { reviewedContentHash: 'reviewed-' + path, confirmFile: true }),
  });
  expect(barRow('old.tex')).toBeTruthy();
  expect(barRow(path)).toBeUndefined();
  expect(dialog()).toBeNull();
});

it.each(['应用', '撤销'])('blocks %s from the dialog if an applied attachment changed after the proposal', async label => {
  const attachment = asset('updated.pdf', 'replace', true);
  store.openFile(attachment.filePath);
  publish(batch(file('old.tex'), attachment));
  await queued('old.tex', attachment.filePath);
  get.mockResolvedValueOnce({ ...attachment, proposalRevision: 0, conflict: true, conflictReason: '文件已变化' });
  button(label, queueRow(attachment.filePath)).click();
  await flush();
  expect(diffRequests()).toHaveLength(1);
  expect(api.raw).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(ui.error).toHaveBeenCalledWith('updated.pdf：文件已变化，请重新核对。');
  expect(store.openFiles).toEqual([attachment.filePath]);
  expect(store.previewVersion).toBe(0);
  await queued('old.tex', attachment.filePath);
});

it.each([['queue', '应用', 'accept'], ['bar', '撤销', 'revert']])('resolves just the chosen text proposal from the %s with %s', async (source, label, action) => {
  publish(batch(file('old.tex'), textEdit('note.tex'), textEdit('main.tex')));
  await queued('old.tex');
  expect(textRow('note.tex')).toBeTruthy();
  expect(textRow('main.tex')).toBeTruthy();
  if (source === 'bar') { button('稍后处理').click(); await flush(); }
  const row = source === 'bar' ? barRow('note.tex') : textRow('note.tex');
  for (const text of ['应用', '撤销']) expect(button(text, row)?.disabled).toBe(false);
  button(label, row).click();
  await flush();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/' + action, { filePath: 'note.tex', expectedRevision: 0 });
  expect(barRow('note.tex')).toBeUndefined();
  expect(barRow('main.tex')).toBeTruthy();
  expect(barRow('old.tex')).toBeTruthy();
  expect(store.recentDeletions).toHaveLength(0);
});

it('still requires a preview and checkbox when opening attachment details from the queue', async () => {
  publish(batch(file('old.tex'), asset('new.png', 'add')));
  await queued('old.tex', 'new.png');
  expect(button('批准删除', queueRow('new.png'))).toBeUndefined();
  expect(button('保留文件', queueRow('new.png'))).toBeUndefined();
  expect(button('批准删除', barRow('new.png'))).toBeUndefined();
  expect(diffRequests()).toHaveLength(0);
  await openDetails('new.png');
  await loadImages(1);
  expect(button('确认新增').disabled).toBe(true);
  expect(post).not.toHaveBeenCalled();
});

const invalidDiffs = [
  ['conflict', { conflict: true, conflictReason: '已有后续修改' }],
  ['missing hash', { reviewedContentHash: '' }],
  ['wrong revision', { proposalRevision: 4 }],
  ['different path', { filePath: 'other.tex' }],
  ['different operation', { deletion: false, fileReview: 'replace' }],
  ['already applied', { applied: true }],
];
it.each(invalidDiffs)('refuses direct deletion on %s and leaves the file open and pending', async (_, change) => {
  const path = 'old.tex';
  store.openFile(path);
  publish(proposal(path));
  await queued(path);
  get.mockResolvedValueOnce({ ...file(path), proposalRevision: 3, reviewedContentHash: 'reviewed', before: 'old', ...change });
  await approve(queueRow(path));
  expect(diffRequests()).toHaveLength(1);
  expect(ui.error).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  expect(store.openFiles).toEqual([path]);
  expect(store.recentDeletions).toHaveLength(0);
  expect(button('保留文件', queueRow(path)).disabled).toBe(false);
});

it.each(invalidDiffs)('does not submit the batch when one deletion is invalid (%s)', async (_, change) => {
  store.openFile('safe.tex');
  store.openFile('stale.tex');
  publish(proposal('safe.tex', 'stale.tex'));
  await queued('safe.tex', 'stale.tex');
  const read = get.getMockImplementation();
  get.mockImplementation(async (url, options) => {
    const response = await read(url, options);
    return url.endsWith('/diff?file=stale.tex') ? { ...response, ...change } : response;
  });
  queueAction('全部应用').click();
  await flush();
  expect(diffRequests()).toHaveLength(2);
  expect(post).not.toHaveBeenCalled();
  expect(ui.error).toHaveBeenCalledTimes(1);
  expect(store.openFiles).toEqual(['safe.tex', 'stale.tex']);
  expect(store.recentDeletions).toHaveLength(0);
  await queued('safe.tex', 'stale.tex');
  expect(queueAction('全部撤销').disabled).toBe(false);
});

it('leaves every row pending after a batch conflict and fetches fresh hashes only on explicit retry', async () => {
  store.openFile('old.tex');
  publish(proposal('old.tex', 'other.tex'));
  await queued('old.tex', 'other.tex');
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  queueAction('全部应用').click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][0]).toBe(resolveUrl);
  expect(store.openFiles).toEqual(['old.tex']);
  expect(store.recentDeletions).toHaveLength(0);
  await queued('old.tex', 'other.tex');
  const read = get.getMockImplementation();
  get.mockImplementation(async (url, options) => {
    const response = await read(url, options);
    return url.includes('/diff?') ? { ...response, reviewedContentHash: 'fresh-' + response.filePath } : response;
  });
  replyToBatch();
  queueAction('全部应用').click();
  await flush();
  expect(diffRequests()).toHaveLength(4);
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1][1].fileReviews.map(item => item.reviewedContentHash)).toEqual(['fresh-old.tex', 'fresh-other.tex']);
  expect(store.recentDeletions).toHaveLength(2);
});

it('leaves deletions pending when the server synchronizes a stale text review without writing', async () => {
  const mixed = proposal('old.tex');
  mixed.files.push(textEdit('main.tex', true));
  store.openFile('old.tex');
  publish(mixed);
  await queued('old.tex');
  button('稍后处理').click();
  await flush();
  post.mockResolvedValueOnce({ ok: true, synchronized: true, changesets: [mixed], results: [
    { filePath: 'main.tex', pending: true, resolved: false, stale: true, base: 'old', current: 'edited', revision: 7 },
  ] });
  barAction('全部应用').click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(store.diffReview).toMatchObject({ filePath: 'main.tex', current: 'edited', revision: 7 });
  expect(store.pendingChangesets).toEqual([mixed]);
  expect(store.openFiles).toContain('old.tex');
  expect(store.recentDeletions).toHaveLength(0);
  expect(ui.toast).not.toHaveBeenCalled();
  expect(ui.error).not.toHaveBeenCalled();
});

it('does not close tabs or offer restore when a successful response omits one file decision', async () => {
  store.openFile('old.tex');
  store.openFile('other.tex');
  publish(proposal('old.tex', 'other.tex'));
  await queued('old.tex', 'other.tex');
  post.mockResolvedValueOnce({ ok: true, results: [], changesets: [], fileResults: [
    { id: 7, filePath: 'old.tex', kind: 'delete', expectedRevision: 3, status: 'accepted' },
  ] });
  queueAction('全部应用').click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(ui.error).toHaveBeenCalledTimes(1);
  expect(store.openFiles).toEqual(['old.tex', 'other.tex']);
  expect(store.recentDeletions).toHaveLength(0);
  await queued('old.tex', 'other.tex');
});

it('does not extend confirmation to discard a draft to a newly arrived proposal', async () => {
  const original = batch(file('old.tex'), textEdit('main.tex', true));
  publish(original);
  await queued('old.tex');
  store.reviewDrafts.set('main.tex', { edits: { 0: '手改' } });
  await nextTick();
  const confirmation = Promise.withResolvers();
  ui.confirm.mockReturnValueOnce(confirmation.promise);
  queueAction('全部撤销').click();
  await nextTick();
  expect(ui.confirm).toHaveBeenCalledTimes(1);
  expect(ui.confirm.mock.calls[0][0]).toContain('草稿');
  publish(original, { ...proposal('later.tex'), id: 12 });
  confirmation.resolve(true);
  await flush();
  expect(post).not.toHaveBeenCalled();
  expect(diffRequests()).toHaveLength(0);
  expect(store.reviewDrafts.get('main.tex').edits).toEqual({ 0: '手改' });
  await queued('old.tex', 'later.tex');
});

it.each(['before', 'during'])('prevents a mixed write if an edit to the proposed text starts %s validation', async timing => {
  const mixed = proposal('old.tex');
  mixed.files.push(textEdit('note.tex'));
  publish(mixed);
  await queued('old.tex');
  let reads = 0;
  vi.spyOn(files, 'pendingProjectEdits').mockImplementation((_id, _signal, path) => {
    if (path !== 'note.tex') return null;
    if (++reads === 1) return timing === 'before' ? Promise.reject(new Error('未保存')) : null;
    return Promise.resolve();
  });
  queueAction('全部应用').click();
  await flush();
  expect(post).not.toHaveBeenCalled();
  expect(ui.error).toHaveBeenCalledWith(expect.stringMatching(/未保存|新的编辑/));
  expect(store.recentDeletions).toHaveLength(0);
  await queued('old.tex');
});

it('never falls back to a text-only write on an older server', async () => {
  const mixed = proposal('old.tex');
  mixed.files.push(textEdit('main.tex', true));
  publish(mixed);
  await queued('old.tex');
  post.mockRejectedValueOnce(Object.assign(new Error('未找到批量接口'), { status: 404 }));
  queueAction('全部应用').click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, expect.objectContaining({ files: [expect.anything()], fileReviews: [expect.anything()] }));
  expect(store.recentDeletions).toHaveLength(0);
  await queued('old.tex');
});

it('protects unsaved edits on batch apply but can discard the unwritten deletion proposals', async () => {
  store.openFile('main.tex');
  publish(proposal('main.tex', 'other.tex'));
  await queued('main.tex', 'other.tex');
  const edits = vi.spyOn(files, 'pendingProjectEdits').mockRejectedValue(new Error('未保存'));
  queueAction('全部应用').click();
  await flush();
  expect(edits).toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(store.recentDeletions).toHaveLength(0);
  edits.mockClear();
  replyToBatch();
  queueAction('全部撤销').click();
  await flush();
  expect(edits).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, expect.objectContaining({ action: 'revert' }));
  expect(store.openFiles).toEqual(['main.tex']);
  expect(store.pendingChangesets).toHaveLength(0);
});

it.each(['project', 'proposal', 'read-only', 'draft', 'inactive'])('cancels the whole batch on a %s change during validation', async change => {
  publish(proposal('old.tex', 'other.tex'));
  await queued('old.tex', 'other.tex');
  const diff = Promise.withResolvers();
  get.mockReturnValueOnce(diff.promise);
  queueAction('全部应用').click();
  await vi.waitFor(() => expect(diffRequests().length).toBeGreaterThan(0));
  if (change === 'project') {
    store.reset();
    store.projectId = 'other';
    publish(proposal('old.tex', 'other.tex'));
  } else if (change === 'proposal') publish({ ...proposal('old.tex', 'other.tex'), proposalRevision: 4 });
  else if (change === 'read-only') store.readOnly = true;
  else if (change === 'draft') store.reviewDrafts.set('old.tex', { edits: { 0: '手改' } });
  else active.value = false;
  await nextTick();
  diff.resolve({ ...file('old.tex'), proposalRevision: 3, reviewedContentHash: 'old', before: 'old' });
  await flush();
  expect(post).not.toHaveBeenCalled();
  expect(store.recentDeletions).toHaveLength(0);
  expect(store.pendingChangesets[0].files.map(item => item.status)).toEqual(['pending', 'pending']);
});

it('locks both batch entry points on double click and ignores a late decision in a different project', async () => {
  publish(proposal('old.tex', 'other.tex'));
  await queued('old.tex', 'other.tex');
  const result = Promise.withResolvers();
  post.mockReturnValueOnce(result.promise);
  const apply = queueAction('全部应用');
  apply.click();
  apply.click();
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0][0]).toBe(resolveUrl);
  expect(diffRequests()).toHaveLength(2);
  for (const label of ['全部应用', '全部撤销']) {
    expect(queueAction(label).disabled).toBe(true);
    expect(barAction(label).disabled).toBe(true);
  }
  expect(button('批准删除', barRow('old.tex')).disabled).toBe(true);
  expect(button('保留文件', queueRow('old.tex')).disabled).toBe(true);
  store.reset();
  store.projectId = 'other';
  store.openFile('old.tex');
  publish(proposal('old.tex'));
  result.resolve({ ok: true, results: [], changesets: [], fileResults: ['old.tex', 'other.tex'].map(filePath =>
    ({ id: 7, filePath, kind: 'delete', expectedRevision: 3, status: 'accepted' })) });
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(store.openFiles).toEqual(['old.tex']);
  expect(store.pendingChangesets).toEqual([proposal('old.tex')]);
  expect(store.recentDeletions).toHaveLength(0);
  expect(ui.toast).not.toHaveBeenCalled();
});

it.each(['project', 'proposal', 'read-only', 'draft', 'inactive'])('drops an in-flight approval after a %s change', async change => {
  const path = 'old.tex';
  publish(proposal(path));
  await queued(path);
  const diff = Promise.withResolvers();
  get.mockReturnValueOnce(diff.promise);
  button('批准删除', queueRow(path)).click();
  await nextTick();
  expect(button('保留文件', queueRow(path)).disabled).toBe(true);
  expect(button('批准删除', barRow(path)).disabled).toBe(true);
  expect(diffRequests()).toHaveLength(1);
  if (change === 'project') {
    store.reset();
    store.projectId = 'other';
    publish(proposal(path));
  } else if (change === 'proposal') publish({ ...proposal(path), proposalRevision: 4 });
  else if (change === 'read-only') store.readOnly = true;
  else if (change === 'draft') store.reviewDrafts.set(path, { edits: { 0: '手改' } });
  else active.value = false;
  await nextTick();
  diff.resolve({ ...file(path), proposalRevision: 3, reviewedContentHash: 'old', before: 'old' });
  await flush();
  expect(post).not.toHaveBeenCalled();
  expect(store.recentDeletions).toHaveLength(0);
  expect(store.pendingChangesets[0].files[0].status).toBe('pending');
});

it('approves directly from the changeset bar and restores the deleted file without reopening the queue', async () => {
  const path = 'old.tex';
  publish(proposal(path));
  await queued(path);
  button('稍后处理').click();
  await flush();
  expect(dialog()).toBeNull();
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  await approve(barRow(path));
  expect(diffRequests()).toHaveLength(1);
  expect(ui.error).toHaveBeenCalledWith('文件已变化');
  expect(post).toHaveBeenCalledTimes(1);
  expect(store.recentDeletions).toHaveLength(0);
  expect(dialog()).toBeNull();
  get.mockResolvedValueOnce({ ...file(path), proposalRevision: 3, reviewedContentHash: 'fresh', before: 'changed' });
  await approve(barRow(path));
  expect(diffRequests()).toHaveLength(2);
  expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/accept', {
    filePath: path, expectedRevision: 3, reviewedContentHash: 'fresh', confirmDeletion: true,
  });
  expect(dialog()).toBeNull();
  button('查看并恢复', root).click();
  await flush();
  button('恢复文件').click();
  await flush();
  expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/restore', { filePath: path, expectedRevision: 3 });
  expect(store.recentDeletions).toHaveLength(0);
  expect(dialog()).toBeNull();
});

it('keeps an unrelated file, approves from details and supports restore after closing the dialog', async () => {
  store.openFile('main.tex');
  store.openFile('old.tex');
  publish(proposal('old.tex', 'keep.tex'));
  await queued('old.tex', 'keep.tex');
  button('保留文件', queueRow('keep.tex')).click();
  await flush();
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'keep.tex', expectedRevision: 3 });
  await openDetails('old.tex');
  await deletionReady();
  await approve();
  expect(post).toHaveBeenLastCalledWith('/api/projects/p/changesets/7/accept', {
    filePath: 'old.tex', expectedRevision: 3, reviewedContentHash: 'reviewed-old.tex', confirmDeletion: true,
  });
  expect(store.openFiles).toEqual(['main.tex']);
  expect(store.activeFile).toBe('main.tex');
  expect(store.treeVersion).toBe(2);
  expect(dialog().textContent).toContain('同名文件');
  button('关闭').click();
  await flush();
  button('查看并恢复', root).click();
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
  await openDetails(path);
  if (path.endsWith('png')) await loadImages(1, deletionReady);
  await deletionReady();
  expect(api.raw).toHaveBeenCalledTimes(1);
  expect(api.raw.mock.calls[0][0]).toBe('/api/projects/p/changesets/7/preview?file=' + path + '&side=before&revision=3&hash=reviewed-' + path);
  await vi.waitFor(() => expect(dialog().querySelector('.file-preview')).toBeTruthy());
  expect(dialog().textContent).toContain('4.0 KB');
  expect(dialog().querySelector('pre')).toBeNull();
  if (path.endsWith('pdf')) await vi.waitFor(() => expect(renderPage).toHaveBeenCalled());
  else await vi.waitFor(() => expect(dialog().querySelector('img')?.alt).toBe(path));
  await approve();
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
  await queued('first.png', 'remove.svg');
  expect(diffRequests()).toHaveLength(0);
  expect(api.raw).not.toHaveBeenCalled();
  await openDetails('first.png');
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
  await loadImages(1, deletionReady);
  await approve();
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept',
    { filePath: 'remove.svg', expectedRevision: 0, reviewedContentHash: 'reviewed-remove.svg', confirmDeletion: true });
});

it('keeps ordinary acceptance, inline and filtered reviews separate from whole-file decisions', async () => {
  publish(batch(asset('new.png', 'add'), asset('updated.pdf', 'replace', true)));
  await queued('new.png', 'updated.pdf');
  await openDetails('new.png');
  await loadImages(1);
  for (const path of ['new.png', 'updated.pdf']) {
    expect(await store.applyProposalForReview([7], path)).toBe(false);
    expect(await store.acceptChangeset(7, path, 0, 'hash')).toBe(false);
    expect(await store.acceptChangeset(7, path, 0, 'hash', { confirmDeletion: true })).toBe(false);
  }
  await store.resolvePendingChangesets('accept', { filePath: 'new.png' });
  await store.resolvePendingChangesets('revert', { appliedOnly: true });
  expect(post).not.toHaveBeenCalled();
  for (const label of ['逐条审查', '审查提案', '保留文件', '撤销文件', '全部保留']) expect(button(label, document)).toBeUndefined();
  for (const label of ['全部应用', '全部撤销']) expect(barAction(label)?.disabled).toBe(false);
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

it('requires an explicit whole-file decision even when a deletion and a text proposal share a changeset', async () => {
  const mixed = proposal('old.tex', 'normal.tex');
  mixed.files[1].deletion = false;
  publish(mixed);
  await queued('old.tex');
  expect(await store.applyProposalForReview([7], 'old.tex')).toBe(false);
  expect(await store.applyProposalForReview([7])).toBe(false);
  expect(await store.acceptChangeset(7, 'old.tex', 3, 'normal-hash')).toBe(false);
  expect(await store.acceptChangeset(7)).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(await store.resolvePendingChangesets('accept', { filePath: 'normal.tex' })).toBe(true);
  await store.resolvePendingChangesets('revert', { filePath: 'old.tex' });
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/accept', { filePath: 'normal.tex', expectedRevision: 3 });
  expect(store.pendingChangesets[0].files[0].status).toBe('pending');
  replyToBatch();
  expect(await store.resolvePendingChangesets('accept')).toBe(true);
  expect(post).toHaveBeenLastCalledWith(resolveUrl, {
    action: 'accept', files: [], reconcile: true, fileReviews: [
      { id: 7, filePath: 'old.tex', kind: 'delete', applied: false, expectedRevision: 3, reviewedContentHash: 'reviewed-old.tex', confirmDeletion: true },
    ],
  });
  expect(store.pendingChangesets).toHaveLength(0);
});

async function openFromAgentPanel() {
  const agent = useAgentStore(pinia);
  agent.settings = { hasKey: true, model: 'test' };
  agent.lastError = '执行中断';
  vi.spyOn(agent, 'loadSettings').mockResolvedValue(agent.settings);
  vi.spyOn(agent, 'loadChat').mockResolvedValue();
  const panel = createApp(AgentPanel).use(pinia).use(ElementPlus)
    .provide(PROJECT_CONTEXT, { active, editor: store, agent }).provide(routerKey, {});
  const el = document.createElement('div');
  panel.mount(el);
  try {
    await flush();
    el.querySelector('.err-bar .recovery-btn').click();
    await flush();
  } finally { panel.unmount(); }
  expect(store.proposalReviewRequest).toBeNull();
  expect(post).not.toHaveBeenCalled();
}

it.each(['text first', 'deletion first', 'same path'])('reopens the entire review queue from an interrupted run without applying a proposal (%s)', async order => {
  const path = order === 'same path' ? 'old.tex' : 'main.tex';
  const text = { ...batch(textEdit(path)), id: 12 };
  const deletion = proposal('old.tex');
  publish(...(order === 'deletion first' ? [deletion, text] : [text, deletion]));
  await queued('old.tex');
  button('稍后处理').click();
  await flush();
  expect(dialog()).toBeNull();
  await openFromAgentPanel();
  await queued('old.tex');
  expect(textRow(path)).toBeTruthy();
  expect(diffRequests()).toHaveLength(0);
});

it('opens a single interrupted text proposal as a preview even in automatic mode', async () => {
  publish(batch(textEdit('draft.tex')));
  await openFromAgentPanel();
  await vi.waitFor(() => expect(document.querySelector('.proposal-path')?.textContent).toBe('draft.tex'));
  expect(diffRequests()).toHaveLength(1);
});

it('opens a single deletion detail from the agent panel without approving it', async () => {
  publish(proposal('old.tex'));
  await queued('old.tex');
  button('稍后处理').click();
  await flush();
  await openFromAgentPanel();
  await deletionReady();
  expect(dialog().textContent).toContain('old.tex');
});

it('shows competing text proposals before applying only the chosen revision for inline review', async () => {
  const path = 'draft.tex';
  publish(batch(textEdit(path)), { ...batch(textEdit(path)), id: 12, proposalRevision: 3 });
  await flush();
  get.mockResolvedValueOnce({ before: 'A', after: 'B', proposalRevision: 0 })
    .mockResolvedValueOnce({ before: 'A', after: 'C', proposalRevision: 3 });
  const apply = vi.spyOn(store, 'applyProposalForReview').mockResolvedValue(true);
  button('逐条审查', barRow(path)).click();
  await vi.waitFor(() => expect(document.querySelectorAll('.proposal-item')).toHaveLength(2));
  expect(apply).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  button('应用并逐条审查', document.querySelectorAll('.proposal-item')[1]).click();
  await flush();
  expect(apply).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledWith([12], path, { 12: 3 });
});

it('separates a deletion from an edit to the same path and opens the explicitly requested deletion detail', async () => {
  const other = { ...proposal('same.tex'), id: 12 };
  other.files[0].deletion = false;
  publish(proposal('same.tex'), other);
  await queued('same.tex');
  button('稍后处理').click();
  await flush();
  expect(root.querySelectorAll('.cs-file')).toHaveLength(1);
  const apply = vi.spyOn(store, 'applyProposalForReview').mockResolvedValue(true);
  button('逐条审查', barRow('same.tex')).click();
  await flush();
  expect(apply).toHaveBeenCalledWith([12], 'same.tex');
  store.requestProposalReview('same.tex');
  await deletionReady();
  expect(dialog().textContent).toContain('same.tex');
  expect(post).not.toHaveBeenCalled();
});

it('keeps conflicts discardable, even without a valid hash or when a local save fails', async () => {
  get.mockResolvedValueOnce({ deletion: true, proposalRevision: 3, conflict: true, conflictReason: '已有后续修改' });
  publish(proposal('old.tex'));
  await openDetails('old.tex');
  await vi.waitFor(() => expect(dialog()?.textContent).toContain('已有后续修改'));
  expect(button('批准删除').disabled).toBe(true);
  const edits = vi.spyOn(files, 'pendingProjectEdits').mockRejectedValue(new Error('未保存'));
  button('重新加载').click();
  await flush();
  expect(dialog().querySelector('[role="alert"]')).toBeTruthy();
  expect(button('批准删除').disabled).toBe(true);
  button('保留文件').click();
  await flush();
  expect(edits).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/projects/p/changesets/7/revert', { filePath: 'old.tex', expectedRevision: 3 });
});

it('requires a fresh preview after a save or a 409 and preserves the open file and draft', async () => {
  store.openFile('old.tex');
  publish(proposal('old.tex'));
  await openDetails('old.tex');
  await deletionReady();
  vi.spyOn(files, 'pendingProjectEdits').mockResolvedValueOnce();
  await approve();
  expect(post).not.toHaveBeenCalled();
  expect(button('批准删除').disabled).toBe(true);
  button('重新加载').click();
  await deletionReady();
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  await approve();
  expect(ui.error).toHaveBeenLastCalledWith('文件已变化');
  expect(diffRequests()).toHaveLength(3);
  expect(checkbox()).toBeNull();
  expect(store.openFiles).toContain('old.tex');
  expect(store.recentDeletions).toHaveLength(0);
  store.reviewDrafts.set('old.tex', { edits: { 0: '我的草稿' } });
  await flush();
  expect(dialog().textContent).toContain('手改草稿');
  expect(button('批准删除').disabled).toBe(true);
});

it('does not prompt on an inactive workspace or allow read-only decisions', async () => {
  active.value = false;
  publish(proposal('old.tex'));
  await flush();
  expect(dialog()).toBeNull();
  expect(get).not.toHaveBeenCalled();
  active.value = true;
  await queued('old.tex');
  store.readOnly = true;
  await flush();
  expect(button('保留文件', queueRow('old.tex')).disabled).toBe(true);
  expect(button('批准删除', queueRow('old.tex')).disabled).toBe(true);
  expect(button('保留文件', barRow('old.tex')).disabled).toBe(true);
  expect(button('批准删除', barRow('old.tex')).disabled).toBe(true);
  for (const label of ['全部应用', '全部撤销']) {
    expect(queueAction(label)?.disabled).toBe(true);
    expect(barAction(label)?.disabled).toBe(true);
  }
  expect(await store.resolvePendingChangesets('accept')).toBe(false);
  expect(await store.resolvePendingChangesets('revert')).toBe(false);
  expect(await store.acceptChangeset(7, 'old.tex', 3, 'hash', { confirmDeletion: true })).toBe(false);
  active.value = false;
  await flush();
  expect(dialog()).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

function acceptedChangeset(cs) {
  return { ...cs, status: 'accepted', files: cs.files.map(item => ({ ...item, status: 'accepted' })) };
}
function loseBatchResponse(...changesets) {
  const read = get.getMockImplementation();
  const responses = new Map(changesets.map(cs => ['/api/projects/p/changesets/' + cs.id, cs]));
  post.mockImplementationOnce(async () => {
    authority = changesets.filter(cs => cs.status === 'pending');
    get.mockImplementation(async (url, options) => responses.has(url)
      ? { changeset: structuredClone(responses.get(url)) } : read(url, options));
    throw new TypeError('response lost');
  });
}

it('recovers every deletion after a lost batch response by reading each changeset once without retrying the write', async () => {
  const first = proposal('old.tex', 'other.tex');
  const second = { ...batch(file('appendix.pdf')), id: 11 };
  for (const path of ['main.tex', 'old.tex', 'other.tex', 'appendix.pdf']) store.openFile(path);
  publish(first, second);
  await queued('old.tex', 'other.tex', 'appendix.pdf');
  loseBatchResponse(acceptedChangeset(first), acceptedChangeset(second));
  queueAction('全部应用').click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(resolveUrl, expect.objectContaining({ action: 'accept' }));
  const checks = get.mock.calls.filter(([url]) => /\/changesets\/\d+$/.test(url));
  expect(checks).toHaveLength(2);
  for (const id of [7, 11]) expect(checks).toContainEqual(['/api/projects/p/changesets/' + id, { cache: 'no-store' }]);
  expect(store.openFiles).toEqual(['main.tex']);
  expect(store.pendingChangesets).toHaveLength(0);
  expect(store.recentDeletions).toHaveLength(3);
  for (const cs of [first, second]) {
    for (const { filePath } of cs.files) expect(store.recentDeletions).toContainEqual({
      id: cs.id, filePath, proposalRevision: cs.proposalRevision, kind: 'delete', deleted: true,
    });
  }
  expect(button('查看并恢复', root)).toBeTruthy();
  expect(ui.error).not.toHaveBeenCalled();
});

it.each(['pending', 'different revision'])('keeps tabs open when the lost batch response reads back as %s', async state => {
  const original = proposal('old.tex', 'other.tex');
  store.openFile('old.tex');
  store.openFile('other.tex');
  publish(original);
  await queued('old.tex', 'other.tex');
  loseBatchResponse(state === 'pending' ? original : { ...acceptedChangeset(original), proposalRevision: 4 });
  queueAction('全部应用').click();
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/api/projects/p/changesets/7', { cache: 'no-store' });
  expect(store.openFiles).toEqual(['old.tex', 'other.tex']);
  expect(store.recentDeletions).toHaveLength(0);
  expect(ui.toast).not.toHaveBeenCalled();
  if (state === 'pending') await queued('old.tex', 'other.tex');
});

it('reads back the exact decision after a lost response without repeating a delete or losing restore', async () => {
  store.openFile('old.tex');
  publish(proposal('old.tex'));
  await openDetails('old.tex');
  await deletionReady();
  const accepted = proposal('old.tex');
  accepted.status = accepted.files[0].status = 'accepted';
  post.mockImplementationOnce(async () => {
    authority = [];
    get.mockResolvedValueOnce({ changeset: accepted });
    throw new TypeError('response lost');
  });
  await approve();
  expect(post).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/api/projects/p/changesets/7', { cache: 'no-store' });
  expect(store.openFiles).toHaveLength(0);
  expect(store.recentDeletions).toHaveLength(1);
  expect(button('恢复文件')).toBeTruthy();
});

it('blocks double submissions and never closes a same-name file in a newly selected project', async () => {
  publish(proposal('old.tex'));
  await queued('old.tex');
  let finish;
  post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const confirm = button('批准删除', queueRow('old.tex'));
  confirm.click();
  confirm.click();
  await flush();
  expect(diffRequests()).toHaveLength(1);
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
  await openDetails('first.tex');
  await vi.waitFor(() => expect(dialog()?.querySelector('nav')).toBeTruthy());
  dialog().querySelectorAll('nav button')[1].click();
  await deletionReady();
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
