// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import CodeEditor from './CodeEditor.vue';
import { useEditorStore } from '../../stores/editor.js';
import { editorRuntime } from '../../lib/editorRuntime.js';
import { EditorView } from '@codemirror/view';
import { redo, undo, undoDepth } from '@codemirror/commands';
import { diffDecoField } from '../../lib/diffDecorations.js';
import { api } from '../../api.js';
const collab = vi.hoisted(() => ({ session: null }));
vi.mock('./FilePreview.vue', () => ({ default: { render: () => null } }));
vi.mock('../../api.js', () => ({ api: { get: vi.fn(), post: vi.fn(), raw: vi.fn() }, getToken: () => '' }));
vi.mock('../../stores/ui.js', () => ({ useUiStore: () => ({ error: vi.fn(), toast: vi.fn() }) }));
vi.mock('../../lib/collabClient.js', () => ({ attachCollab: () => collab.session, detachCollab: vi.fn(), detachProjectCollab: vi.fn(), subscribeProjectPresence: () => () => {}, detachAllCollab: vi.fn(), setPresenceListener: vi.fn(), pendingProjectEdits: vi.fn() }));
let app, el, awareness, doc;
const flush = async () => { for (let i = 0; i < 5; i++) { await Promise.resolve(); await nextTick(); } };
function expectCurrentChange(removed = [], added = []) {
  const oldBlocks = [...el.querySelectorAll('.cm-diff-del-widget.cm-diff-current')];
  const newLines = [...el.querySelectorAll('.cm-line.cm-diff-current')];
  expect(oldBlocks.map(node => node.textContent)).toEqual(removed);
  expect(newLines.map(line => {
    // CodeMirror can render the old block inside the new line at the same offset.
    const copy = line.cloneNode(true);
    copy.querySelectorAll('.cm-diff-del-widget').forEach(widget => widget.remove());
    return copy.textContent;
  })).toEqual(added);
  const current = [...oldBlocks, ...newLines];
  expect(el.querySelectorAll('.cm-diff-current')).toHaveLength(current.length);
  for (const [edge, node] of [['start', current[0]], ['end', current.at(-1)]]) {
    const markers = el.querySelectorAll(`.cm-diff-current-${edge}`);
    expect(markers).toHaveLength(node ? 1 : 0);
    if (node) expect(markers[0]).toBe(node);
  }
}
const changesets = [{ id: 1, applied: true, status: 'pending', files: [{ filePath: 'main.tex', status: 'pending', applied: true }] }];
async function mount({ room, disk = room, synced = true, initialReview }) {
  const pinia = createPinia(); setActivePinia(pinia);
  const s = useEditorStore(); s.projectId = 'a'; s.activeFile = 'main.tex'; s.openFiles = ['main.tex'];
  doc = new Y.Doc(); const ytext = doc.getText('codemirror'); if (room) ytext.insert(0, room);
  awareness = new Awareness(doc);
  const handlers = new Map();
  const provider = { synced, awareness, on(event, fn) { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(fn); }, off(event, fn) { handlers.get(event)?.delete(fn); } };
  const emit = (event, value) => { for (const fn of [...(handlers.get(event) || [])]) fn(value); };
  collab.session = { doc, ytext, provider, resetCbs: new Set(), requestSync: vi.fn() };
  api.raw.mockResolvedValue({ text: async () => disk });
  api.get.mockResolvedValue({ changesets });
  if (initialReview) s._openReviewSnapshot([1], 'main.tex', true, false, initialReview);
  el = document.createElement('div'); document.body.appendChild(el);
  app = createApp(CodeEditor); app.use(pinia); app.mount(el); await flush();
  return { s, provider, ytext, emit, view: editorRuntime.view };
}
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  // jsdom does not implement DOM range geometry used by CodeMirror's selection layer.
  Range.prototype.getClientRects = () => [];
  Range.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => { app?.unmount(); el?.remove(); awareness?.destroy(); doc?.destroy(); editorRuntime.register(null); vi.unstubAllGlobals(); delete Range.prototype.getClientRects; delete Range.prototype.getBoundingClientRect; });
describe('CodeEditor atomic review snapshots', () => {
  it('renders exactly the store snapshot with one GET and no unchanged context highlight', async () => {
    const current = 'human title\nAI first\ncontext\nAI second\n';
    const { s, view, ytext } = await mount({ room: current });
    api.get.mockResolvedValue({ base: 'human title\nold first\ncontext\nold second\n', current, revision: 2, pending: true });
    await s.openDiffReview([1], 'main.tex', true, true); await flush();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(s.diffReview.hunks).toHaveLength(2);
    expect(view.state.field(diffDecoField).size).toBeGreaterThan(0);
    const lines = [...el.querySelectorAll('.cm-line.cm-diff-add')].map((n) => n.textContent);
    expect(lines).not.toContain('context'); expect(lines).not.toContain('human title');
    expectCurrentChange();
    s.navDiffHunk(1); await flush();
    expectCurrentChange(['old first'], ['AI first']);
    s.navDiffHunk(-1); await flush();
    expectCurrentChange(['old second'], ['AI second']);
    s.closeDiffReview(); await flush();
    expectCurrentChange();
    expect(ytext.toString()).toBe(current);
  });
  it.each([
    ['mixed LF/CRLF', 'human title\r\nAI first\ncontext\nAI second\n', 'human title\r\nold first\ncontext\nold second\n'],
    ['CRLF', 'human title\r\nAI first\r\ncontext\r\nAI second\r\n', 'human title\r\nold first\r\ncontext\r\nold second\r\n'],
  ])('reviews %s without normalizing the document or repeatedly refreshing', async (_kind, current, base) => {
    const { s, view, ytext } = await mount({ room: current });
    const updates = vi.fn(); doc.on('update', updates);
    api.get.mockResolvedValue({ base, current, revision: 2, pending: true });
    await s.openDiffReview([1], 'main.tex', true, true); await flush();
    expect(view.state.doc.toString()).toBe(current);
    expect(ytext.toString()).toBe(current);
    expect(s.diffReview).toMatchObject({ stale: false, current, revision: 2 });
    expect(s.diffReview.hunks.map(h => h.docFrom)).toEqual([2, 4]);
    expect(view.state.field(diffDecoField).size).toBeGreaterThan(0);
    const lines = [...el.querySelectorAll('.cm-line.cm-diff-add')].map(n => n.textContent);
    expect(lines.some(line => line.includes('AI first'))).toBe(true);
    expect(lines.some(line => line.includes('AI second'))).toBe(true);
    expect(lines.some(line => line.includes('context'))).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 420)); await flush();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(updates).not.toHaveBeenCalled();
    expect(undoDepth(view.state)).toBe(0);
  });

  it.each(['accept', 'revert'])('submits the exact mixed-newline snapshot when resolving a hunk with %s', async action => {
    const current = 'title\r\nAI body\nunchanged\n';
    const base = 'title\r\nold body\nunchanged\n';
    const { s, view, ytext } = await mount({ room: current });
    let pending = true;
    api.get.mockImplementation(async path => path.includes('/review/base')
      ? { base, current, revision: 7, pending }
      : { changesets: pending ? changesets : [] });
    await s.openDiffReview([1], 'main.tex', true, true); await flush();
    const updates = vi.fn(); doc.on('update', updates);
    s.navDiffHunk(1); await flush();
    api.post.mockImplementation(async () => {
      pending = false;
      const resolved = action === 'accept' ? current : base;
      return { base: resolved, current: resolved, revision: 8, pending: false, changesets: [] };
    });
    expect(await s.resolveCurrentHunk(action)).toBe(true); await flush();
    expect(api.post).toHaveBeenCalledOnce();
    expect(api.post).toHaveBeenCalledWith('/api/projects/a/review/hunk', {
      file: 'main.tex', action, revision: 7, current,
      baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 2,
    });
    // The HTTP result must never replay text into the live room. A server-side
    // revert reaches the editor through its ordinary collaboration update.
    expect(view.state.doc.toString()).toBe(current);
    expect(ytext.toString()).toBe(current);
    expect(updates).not.toHaveBeenCalled();
    expect(s.diffReview).toBeNull();
  });

  it.each([['accept', 2, 2], ['revert', 2, 2], ['revert', 4, 3]])(
    'opens at 0/5 and continues automatically after %s on hunk %i', async (action, selected, next) => {
    const base = 'title\n' + Array.from({ length: 5 }, (_, i) => `old ${i + 1}\ncontext ${i + 1}\n`).join('');
    const current = base.replaceAll('old ', 'new ');
    const { s, view, ytext } = await mount({ room: current });
    view.dispatch({ selection: { anchor: 3 } });
    view.scrollDOM.scrollTop = 180;
    const scroll = vi.spyOn(EditorView, 'scrollIntoView');
    try {
      api.get.mockImplementation(async path => path.includes('/review/base')
        ? { base, current, revision: 7, pending: true } : { changesets });
      await s.openDiffReview([1], 'main.tex', true, true); await flush();
      expect(s.diffReview.hunks).toHaveLength(5);
      expect(s.diffReview.hunkIdx).toBe(-1);
      expect(scroll).not.toHaveBeenCalled();
      expect(view.state.selection.main.anchor).toBe(3);
      expect(view.scrollDOM.scrollTop).toBe(180);
      s.navDiffHunk(1); await flush();
      expect(scroll).toHaveBeenLastCalledWith(s.diffReview.hunks[0].from, { y: 'center', yMargin: 0 });
      s.gotoDiffHunk(selected); await flush();
      expectCurrentChange([`old ${selected + 1}`], [`new ${selected + 1}`]);
      scroll.mockClear();
      api.post.mockImplementation(async () => {
        const oldLine = `old ${selected + 1}`, newLine = `new ${selected + 1}`;
        const nextCurrent = action === 'revert' ? current.replace(newLine, oldLine) : current;
        if (action === 'revert') {
          const from = current.indexOf(newLine);
          doc.transact(() => { ytext.delete(from, newLine.length); ytext.insert(from, oldLine); });
        }
        return { base: action === 'accept' ? base.replace(oldLine, newLine) : base,
          current: nextCurrent, revision: 8, pending: true, changesets };
      });
      expect(await s.resolveCurrentHunk(action)).toBe(true); await flush();
      expect(s.diffReview.hunks).toHaveLength(4);
      expect(s.diffReview.hunkIdx).toBe(next);
      const number = next < selected ? next + 1 : next + 2;
      expectCurrentChange([`old ${number}`], [`new ${number}`]);
      expect(s.diffReviewSyncing).toBe(false);
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledWith(s.diffReview.hunks[next].from, { y: 'center', yMargin: 0 });
      expect(view.state.selection.main.anchor).toBe(3);
      s.navDiffHunk(1); await flush();
      expect(s.diffReview.hunkIdx).toBe((next + 1) % 4);
      expect(scroll).toHaveBeenLastCalledWith(s.diffReview.hunks[s.diffReview.hunkIdx].from, { y: 'center', yMargin: 0 });
    } finally { scroll.mockRestore(); }
  });

  it('continues reviewing after a revert when its room update arrives during a fallback read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scroll = vi.spyOn(EditorView, 'scrollIntoView');
    try {
      const base = 'title\nold first\ncontext\nold second\n';
      const current = 'title\nnew first\ncontext\nnew second\n';
      const remaining = { base, current: current.replace('new second', 'old second'), revision: 8, pending: true, changesets };
      const { s, view, ytext } = await mount({ room: current });
      api.get.mockResolvedValueOnce({ base, current, revision: 7, pending: true });
      await s.openDiffReview([1], 'main.tex'); await flush();
      s.gotoDiffHunk(1); await flush();
      scroll.mockClear();
      api.post.mockResolvedValueOnce(remaining);
      expect(await s.revertCurrentHunk()).toBe(true); await flush();
      expect(s.diffReview).toMatchObject({ revision: 8, hunkIdx: 0, waitingForRoom: true, stale: false });
      expect(s.diffReview.hunks).toHaveLength(1);
      expect(view.state.doc.toString()).toBe(current);
      expect(scroll).not.toHaveBeenCalled();

      let finishRead;
      const fallback = new Promise(resolve => { finishRead = resolve; });
      let reads = 0;
      api.get.mockImplementation(async path => {
        if (!path.includes('/review/base')) return { changesets: [] };
        if (++reads === 1) return remaining;
        if (reads === 2) throw new Error('temporary network failure');
        return fallback;
      });
      await vi.advanceTimersByTimeAsync(850);
      expect(api.get.mock.calls.filter(([path]) => path.includes('/review/base'))).toHaveLength(4);
      const intermediateText = 'room update in transit\n';
      ytext.insert(0, intermediateText);
      await flush();
      expect(s.diffReview).toMatchObject({ waitingForRoom: true, stale: false });
      doc.transact(() => {
        ytext.delete(0, intermediateText.length);
        const from = current.indexOf('new second');
        ytext.delete(from, 'new second'.length);
        ytext.insert(from, 'old second');
      });
      await flush();
      expect(s.diffReviewSyncing).toBe(false);
      expect(view.state.doc.toString()).toBe(remaining.current);
      expect(view.state.field(diffDecoField).size).toBeGreaterThan(0);
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll).toHaveBeenCalledWith(s.diffReview.hunks[0].from, { y: 'center', yMargin: 0 });
      api.post.mockResolvedValueOnce({ pending: false, changesets: [] });
      expect(await s.saveCurrentHunk()).toBe(true);
      expect(api.post).toHaveBeenNthCalledWith(2, '/api/projects/a/review/hunk', expect.objectContaining({
        action: 'accept', revision: 8, current: remaining.current, docFrom: 2,
      }));
      finishRead(remaining); await flush();
      expect(s.diffReview).toBeNull();
    } finally { scroll.mockRestore(); vi.useRealTimers(); }
  });

  it('catches up a connected room that missed the undo update before the next decision', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const server = new Y.Doc();
    try {
      const base = 'title\nold first\ncontext\nold second\n';
      const current = 'title\nnew first\ncontext\nnew second\n';
      const updated = current.replace('new first', 'old first');
      const remaining = { base, current: updated, revision: 8, pending: true, changesets };
      const { s, provider, view, ytext } = await mount({ room: current });
      Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
      const serverText = server.getText('codemirror');
      const requestSync = collab.session.requestSync;
      requestSync.mockImplementation(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc)), provider));
      api.get.mockResolvedValueOnce({ base, current, revision: 7, pending: true });
      await s.openDiffReview([1], 'main.tex'); await flush();
      s.navDiffHunk(1); await flush();
      api.post.mockImplementationOnce(async () => {
        server.transact(() => {
          const from = current.indexOf('new first');
          serverText.delete(from, 'new first'.length);
          serverText.insert(from, 'old first');
        });
        return remaining;
      });
      expect(await s.revertCurrentHunk()).toBe(true); await flush();
      api.get.mockResolvedValue(remaining);
      await vi.advanceTimersByTimeAsync(839);
      expect(requestSync).not.toHaveBeenCalled();
      expect(view.state.doc.toString()).toBe(current);
      expect(await s.saveCurrentHunk()).toBe(false);
      await vi.advanceTimersByTimeAsync(2); await flush();
      expect(requestSync).toHaveBeenCalledOnce();
      expect(ytext.toString()).toBe(updated);
      expect(view.state.doc.toString()).toBe(updated);
      expect(s.diffReviewSyncing).toBe(false);
      expect(s.diffReview).toMatchObject({ revision: 8, hunkIdx: 0 });
      api.post.mockResolvedValueOnce({ pending: false, changesets: [] });
      expect(await s.saveCurrentHunk()).toBe(true);
      expect(api.post).toHaveBeenNthCalledWith(2, '/api/projects/a/review/hunk', expect.objectContaining({
        action: 'accept', revision: 8, current: updated, docFrom: 4,
      }));
      await vi.advanceTimersByTimeAsync(4000);
      expect(requestSync).toHaveBeenCalledOnce();
    } finally { server.destroy(); vi.useRealTimers(); }
  });

  it('pauses a pending review refresh in a hidden page and recovers on return', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      const base = 'title\nold\n';
      const current = 'title\nnew\n';
      const { s, ytext } = await mount({ room: current });
      api.get.mockResolvedValueOnce({ base, current, revision: 1, pending: true });
      await s.openDiffReview([1], 'main.tex'); await flush();
      let signal;
      api.get.mockImplementationOnce((_path, options) => {
        signal = options.signal;
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      });
      const human = 'a later edit\n';
      ytext.insert(0, human); await flush();
      await vi.advanceTimersByTimeAsync(130);
      expect(signal?.aborted).toBe(false);
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(6000);
      expect(signal.aborted).toBe(true);
      expect(api.get).toHaveBeenCalledTimes(2);

      api.get.mockResolvedValueOnce({ base: human + base, current: human + current, revision: 2, pending: true });
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(130); await flush();
      expect(api.get).toHaveBeenCalledTimes(3);
      expect(s.diffReview).toMatchObject({ revision: 2, stale: false, waitingForRoom: false });
    } finally { hidden.mockRestore(); vi.useRealTimers(); }
  });

  it('keeps mixed-newline offsets aligned during local edits, remote edits and trailing deletion', async () => {
    const current = 'heading\r\nbody\ntail\r\n';
    const { view, ytext } = await mount({ room: current });
    const localOffset = current.indexOf('body') + 2;
    view.dispatch({ changes: { from: localOffset, insert: ' local ' } });
    const local = current.slice(0, localOffset) + ' local ' + current.slice(localOffset);
    expect(view.state.doc.toString()).toBe(local);
    expect(ytext.toString()).toBe(local);
    const remoteOffset = local.indexOf('tail');
    ytext.insert(remoteOffset, 'remote '); await flush();
    const remote = local.slice(0, remoteOffset) + 'remote ' + local.slice(remoteOffset);
    expect(view.state.doc.toString()).toBe(remote);
    expect(ytext.toString()).toBe(remote);
    expect(() => ytext.delete(ytext.length - 2, 2)).not.toThrow(); await flush();
    expect(view.state.doc.toString()).toBe(remote.slice(0, -2));
    expect(ytext.toString()).toBe(remote.slice(0, -2));
  });

  it.each(['\n', '\r\n'])('invalidates old coordinates after remote edits with %j line endings and re-fetches projected human changes', async separator => {
    const current = `title${separator}AI body\n`;
    const { s, view, ytext } = await mount({ room: current });
    api.get.mockResolvedValue({ base: `title${separator}old body\n`, current, revision: 2, pending: true });
    await s.openDiffReview([1], 'main.tex', true, true); await flush();
    const next = 'human intro\n' + current;
    api.get.mockResolvedValue({ base: `human intro\ntitle${separator}old body\n`, current: next, revision: 3, pending: true });
    ytext.insert(0, 'human intro\n'); await flush();
    expect(s.diffReview.stale).toBe(true);
    expect(view.state.field(diffDecoField).size).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 180)); await flush();
    expect(s.diffReview.stale).toBe(false);
    expect(s.diffReview.revision).toBe(3);
    expect(s.diffReview.hunks[0].docFrom).toBe(3);
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(ytext.toString()).toBe(next);
  });
  it('reapplies an initial reading ratio against a late room document, without timed retries', async () => {
    const disk = Array.from({ length: 100 }, (_, i) => `old ${i}`).join('\n');
    const room = Array.from({ length: 500 }, (_, i) => `new ${i}`).join('\n');
    const { s, provider, ytext, emit, view } = await mount({ room: '', disk, synced: false });
    Object.defineProperties(view.scrollDOM, { clientHeight: { configurable: true, value: 500 }, clientWidth: { configurable: true, value: 600 } });
    const scroll = vi.spyOn(EditorView, 'scrollIntoView');
    s.restoredAnchors = { 'main.tex': 0.6 }; await flush();
    expect(scroll).toHaveBeenLastCalledWith(view.state.doc.line(60).from, { y: 'start', yMargin: 0 });
    ytext.insert(0, room); provider.synced = true; emit('sync', true); await flush();
    expect(scroll).toHaveBeenLastCalledWith(view.state.doc.line(300).from, { y: 'start', yMargin: 0 });
    scroll.mockRestore();
  });
  it('cancels a saved ratio when the user navigates before the late handshake', async () => {
    const { s, provider, ytext, emit, view } = await mount({ room: '', disk: 'old\ntext', synced: false });
    Object.defineProperties(view.scrollDOM, { clientHeight: { configurable: true, value: 500 }, clientWidth: { configurable: true, value: 600 } });
    const scroll = vi.spyOn(EditorView, 'scrollIntoView');
    s.restoredAnchors = { 'main.tex': 0.6 }; await flush(); const count = scroll.mock.calls.length;
    view.scrollDOM.dispatchEvent(new Event('wheel'));
    ytext.insert(0, 'new\nserver\ntext'); provider.synced = true; emit('sync', true); await flush();
    expect(scroll).toHaveBeenCalledTimes(count); scroll.mockRestore();
  });
  it('does not add a late authoritative collaboration snapshot to user undo history', async () => {
    const { provider, ytext, emit, view } = await mount({ room: 'new server content\n', disk: 'outdated HTTP snapshot\n', synced: false });
    expect(undoDepth(view.state)).toBe(0);
    provider.synced = true; emit('sync', true); await flush();
    expect(view.state.doc.toString()).toBe('new server content\n');
    expect(undoDepth(view.state)).toBe(0); expect(undo(view)).toBe(false);
    expect(ytext.toString()).toBe('new server content\n');
  });
  it('never publishes an offline review snapshot over a newer collaboration room', async () => {
    const { s, provider, ytext, emit, view } = await mount({ room: 'new human text\n', disk: 'old disk\n', synced: false });
    api.get.mockResolvedValue({ base: 'old base\n', current: 'AI snapshot\n', revision: 2, pending: true });
    await s.openDiffReview([1], 'main.tex', true, true); await flush();
    expect(view.state.doc.toString()).toBe('AI snapshot\n');
    expect(ytext.toString()).toBe('new human text\n');
    // The new room arrives while review is still open, then the review is dismissed.
    provider.synced = true; emit('sync', true); await flush();
    expect(view.state.doc.toString()).toBe('new human text\n');
    s.closeDiffReview(); await flush();
    expect(ytext.toString()).toBe('new human text\n');
    expect(view.state.doc.toString()).toBe('new human text\n');
  });
});


describe('editable signed reviews with live collaboration', () => {
  const current = 'title\nAI one\ncontext\nAI two\n';
  const base = 'title\nold one\ncontext\nold two\n';
  const signed = { base, current, revision: 7, pending: true, reviewProof: 'review-7' };
  async function open(s, snapshot = signed) {
    api.get.mockResolvedValue(snapshot);
    await s.openDiffReview([1], 'main.tex', true, true);
    await flush();
  }

  it('marks only the selected insertion, including new lines typed without changing hunk index', async () => {
    const { s, view } = await mount({ room: current });
    await open(s, { ...signed, base: 'title\ncontext\n' });
    expectCurrentChange();
    s.navDiffHunk(1); await flush();
    expectCurrentChange([], ['AI one']);
    view.dispatch({ changes: { from: current.indexOf('AI one'), insert: 'first draft\n' } });
    await flush();
    expectCurrentChange([], ['first draft', 'AI one']);
    s.navDiffHunk(1); await flush();
    expectCurrentChange([], ['AI two']);
    expect(el.querySelectorAll('.cm-line.cm-diff-add')).toHaveLength(3);
  });

  it('switches between clicked words and shifted rows without publishing the draft to the room', async () => {
    const base = 'head\nold\nmiddle\nsame old sentence\ntail\nend\n';
    const current = 'head\nnew\nmiddle\nsame new sentence\ntail\ninsert A\ninsert B\nend\n';
    const { s, view, ytext } = await mount({ room: current });
    await open(s, { ...signed, base, current });
    const rows = selector => [...view.contentDOM.querySelectorAll(selector)];
    const { from, to } = view.state.doc.line(2);
    view.dispatch({ changes: { from, to, insert: 'draft first\ndraft second' }, userEvent: 'input.paste' });
    await flush();
    expect(s.diffReview.hunkIdx).toBe(0);
    rows('.cm-diff-del-mark')[0].click();
    await flush();
    expect(s.diffReview.hunkIdx).toBe(1);
    const selection = view.state.selection;
    expect(selection.main.head).toBe(view.state.doc.toString().indexOf('same new sentence'));
    expectCurrentChange(['same old sentence'], ['same new sentence']);
    rows('.cm-line.cm-diff-add').at(-1).click();
    await flush();
    expect(s.diffReview.hunkIdx).toBe(2);
    expectCurrentChange([], ['insert A', 'insert B']);
    rows('.cm-line').find(line => line.textContent === 'tail').click();
    await flush();
    expect(s.diffReview.hunkIdx).toBe(2);
    rows('.cm-diff-add-mark')[0].click();
    await flush();
    expect(s.diffReview.hunkIdx).toBe(1);
    rows('.cm-line.cm-diff-add')[1].click();
    await flush();
    expect(s.diffReview.hunkIdx).toBe(0);
    expectCurrentChange(['old'], ['draft first', 'draft second']);
    expect(view.state.selection.eq(selection)).toBe(true);
    expect(ytext.toString()).toBe(current);
    expect(api.post).not.toHaveBeenCalled();
    api.post.mockResolvedValueOnce({ base: base.replace('old\n', 'draft first\ndraft second\n'),
      current: view.state.doc.toString(), revision: 8, reviewProof: 'review-8', pending: true, changesets });
    expect(await s.saveCurrentHunk()).toBe(true);
    expect(api.post).toHaveBeenCalledWith('/api/projects/a/review/hunk', {
      file: 'main.tex', action: 'accept', current, base, revision: 7, reviewProof: 'review-7',
      baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 2, editedText: 'draft first\ndraft second\n',
    });
    expect(ytext.toString()).toBe(current);
  });

  it.each([true, false])('selects identical deletion widgets by position, including at EOF (signed=%s)', async isSigned => {
    const base = 'head\nremoved\nmiddle\nremoved\n';
    const current = 'head\nmiddle\n';
    const { s, view, ytext } = await mount({ room: current });
    await open(s, { ...signed, base, current, reviewProof: isSigned ? 'review-7' : null });
    expect(view.state.readOnly).toBe(true);
    const widgets = () => [...view.contentDOM.querySelectorAll('.cm-diff-del-widget')];
    for (const index of [1, 0, 1]) {
      widgets()[index].querySelector('.cm-diff-del').click();
      await flush();
      expect(s.diffReview.hunkIdx).toBe(index);
      expectCurrentChange(['removed']);
      expect(widgets()[index].classList.contains('cm-diff-current')).toBe(true);
    }
    api.post.mockResolvedValueOnce({ base: 'head\nremoved\nmiddle\n', current, revision: 8,
      reviewProof: isSigned ? 'review-8' : null, pending: true, changesets });
    expect(await s.saveCurrentHunk()).toBe(true);
    expect(api.post).toHaveBeenCalledOnce();
    expect(api.post.mock.calls[0][1]).toMatchObject({ action: 'accept', current, revision: 7,
      baseFrom: 4, baseTo: 4, docFrom: 3, docTo: 2 });
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('editedText');
    expect(ytext.toString()).toBe(current);
  });

  it('attaches a review that predates mounting the code editor and leaves deleted-only snapshots read-only', async () => {
    const { s, ytext, view } = await mount({ room: current, initialReview: signed });
    expect(el.querySelectorAll('.cm-line.cm-diff-add')).toHaveLength(2);
    expect(view.state.readOnly).toBe(false);
    expect(api.get).not.toHaveBeenCalled();
    view.dispatch({ changes: { from: current.indexOf('AI one'), insert: 'draft ' } });
    expect(ytext.toString()).toBe(current);
    s.closeDiffReview(); await flush();
    s.reviewDrafts.clear();
    await open(s, { ...signed, base: 'deleted\n' + current, revision: 8, reviewProof: 'review-8' });
    expect(el.querySelector('.cm-diff-del-widget')?.textContent).toBe('deleted');
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
    s.navDiffHunk(1); await flush();
    expectCurrentChange(['deleted']);
  });

  it('never persists comment offsets computed from unaccepted draft text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { s, view } = await mount({ room: current });
      const start = current.indexOf('context');
      s.reviews = [{ id: 1, status: 'open', filePath: 'main.tex', start, end: start + 4 }];
      await flush();
      await open(s);
      view.dispatch({ changes: { from: current.indexOf('AI one'), insert: 'unaccepted\n' } });
      await vi.advanceTimersByTimeAsync(550);
      expect(api.post).not.toHaveBeenCalled();
      s.closeDiffReview(); await flush();
      expect(el.querySelector('.cm-review-open')?.textContent).toBe('cont');
    } finally { vi.useRealTimers(); }
  });

  it('keeps drafts and undo local, selects the clicked hunk and restores ordinary history on exit', async () => {
    const { s, ytext, view } = await mount({ room: current.slice(1) });
    view.dispatch({ changes: { from: 0, insert: 't' } });
    expect(ytext.toString()).toBe(current);
    const updates = vi.fn(); doc.on('update', updates);
    await open(s);
    expect(view.state.readOnly).toBe(false);
    expect(undo(view)).toBe(false);
    view.dispatch({ selection: { anchor: current.indexOf('AI two') } });
    expect(s.diffReview.hunkIdx).toBe(1);
    await flush();
    expectCurrentChange(['old two'], ['AI two']);
    view.dispatch({ changes: { from: 0, insert: 'bad' } });
    expect(view.state.doc.toString()).toBe(current);
    const { from, to } = view.state.doc.line(2);
    view.dispatch({ changes: { from, to, insert: 'draft\nline 2' }, userEvent: 'input.paste' });
    expect(s.diffReview.hunkIdx).toBe(0);
    expect(s.reviewDrafts.get('main.tex').edits).toEqual({ 0: 'draft\nline 2\n' });
    await flush();
    expectCurrentChange(['old one'], ['draft', 'line 2']);
    s.navDiffHunk(1); await flush();
    expectCurrentChange(['old two'], ['AI two']);
    expect(undo(view)).toBe(true);
    expect(s.reviewDrafts.has('main.tex')).toBe(false);
    expect(redo(view)).toBe(true);
    expect(ytext.toString()).toBe(current);
    s.closeDiffReview(); await flush();
    expectCurrentChange();
    expect(view.state.doc.toString()).toBe(current);
    await open(s);
    expectCurrentChange();
    expect(view.state.doc.toString()).toBe(current.replace('AI one', 'draft\nline 2'));
    expect(undo(view)).toBe(false);
    s.closeDiffReview(); await flush();
    expect(updates).not.toHaveBeenCalled();
    expect(undo(view)).toBe(true);
    expect(ytext.toString()).toBe(current.slice(1));
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps stale edits recoverable when the room changes and resumes editing only after clearing them', async () => {
    const { s, ytext, view } = await mount({ room: current });
    await open(s);
    view.dispatch({ changes: { from: current.indexOf('AI one'), insert: 'draft ' } });
    await flush();
    expectCurrentChange(['old one'], ['draft AI one']);
    const next = { base: 'human\n' + base, current: 'human\n' + current, pending: true, revision: 8, reviewProof: 'review-8' };
    api.get.mockResolvedValue(next);
    ytext.insert(0, 'human\n'); await flush();
    expect(s.diffReview.stale).toBe(true);
    expectCurrentChange();
    expect(view.state.readOnly).toBe(true);
    expect(view.state.doc.toString()).toBe(next.current);
    await s.refreshDiffReview(); await flush();
    expectCurrentChange();
    expect(s.reviewDrafts.get('main.tex')).toMatchObject({ stale: true, edits: { 0: 'draft AI one\n' } });
    expect(view.state.readOnly).toBe(true);
    s.clearStaleReviewDraft('main.tex'); await flush();
    expect(view.state.readOnly).toBe(false);
    expect(undo(view)).toBe(false);
    view.dispatch({ changes: { from: next.current.indexOf('AI two'), insert: 'other ' } });
    expect(s.reviewDrafts.get('main.tex').edits).toEqual({ 1: 'other AI two\n' });
    s.closeDiffReview(); await flush();
    expect(view.state.doc.toString()).toBe(next.current);
    expect(ytext.toString()).toBe(next.current);
    view.dispatch({ changes: { from: 0, insert: 'normal ' } });
    expect(ytext.toString()).toBe('normal ' + next.current);
  });

  it('locks a disconnected or read-only review and keeps the same draft isolated after a handshake', async () => {
    const { s, ytext, view, provider, emit } = await mount({ room: current });
    await open(s);
    const from = current.indexOf('AI one');
    view.dispatch({ changes: { from, insert: 'draft ' } });
    const text = view.state.doc.toString();
    const updates = vi.fn(); doc.on('update', updates);
    provider.synced = false; emit('status', { status: 'disconnected' }); await flush();
    expect(view.state.readOnly).toBe(true);
    view.dispatch({ changes: { from, insert: 'offline' } });
    provider.synced = true; emit('sync', true); await flush();
    expect(view.state.doc.toString()).toBe(text);
    expect(view.state.readOnly).toBe(false);
    for (const flag of ['readOnly', 'reviewMode', 'reviewBusy']) {
      s[flag] = true; await flush();
      expect(view.state.readOnly).toBe(true);
      view.dispatch({ changes: { from, insert: 'forbidden' } });
      expect(view.state.doc.toString()).toBe(text);
      s[flag] = false; await flush();
      expect(view.state.readOnly).toBe(false);
    }
    view.dispatch({ changes: { from, insert: 'more ' } });
    expect(view.state.doc.toString()).toContain('more draft AI one');
    expect(ytext.toString()).toBe(current);
    expect(updates).not.toHaveBeenCalled();
  });

  it('detaches from the old Y.Text on a room reset and binds the new one only after review', async () => {
    const { s, view, provider, emit, ytext: previous } = await mount({ room: current });
    const oldDoc = doc, oldAwareness = awareness;
    try {
      await open(s);
      const from = current.indexOf('AI one');
      view.dispatch({ changes: { from, insert: 'local ' } });
      doc = new Y.Doc();
      const replacement = doc.getText('codemirror');
      replacement.insert(0, current);
      awareness = new Awareness(doc);
      Object.assign(collab.session, { doc, ytext: replacement });
      Object.assign(provider, { synced: false, awareness });
      for (const reset of collab.session.resetCbs) reset();
      expect(view.state.readOnly).toBe(true);
      provider.synced = true;
      emit('sync', true);
      await flush();
      previous.insert(0, 'ignored ');
      await flush();
      expect(s.diffReviewSyncing).toBe(false);
      expect(view.state.readOnly).toBe(false);
      view.dispatch({ changes: { from, insert: 'new ' } });
      expect(view.state.doc.toString()).toContain('new local AI one');
      expect(replacement.toString()).toBe(current);
      s.closeDiffReview(); await flush();
      view.dispatch({ changes: { from: 0, insert: 'normal ' } });
      expect(replacement.toString()).toBe('normal ' + current);
      expect(previous.toString()).toBe('ignored ' + current);
    } finally { oldAwareness.destroy(); oldDoc.destroy(); }
  });

  it.each(['before', 'after'])('waits for an accepted draft arriving %s the HTTP result without echoing it into Yjs', async order => {
    const { s, ytext, view } = await mount({ room: current });
    await open(s);
    const { from, to } = view.state.doc.line(2);
    const updates = vi.fn(); doc.on('update', updates);
    view.dispatch({ changes: { from, to, insert: 'final' } });
    const applyRoom = () => doc.transact(() => { ytext.delete(from, to - from); ytext.insert(from, 'final'); });
    const accepted = current.replace('AI one', 'final');
    api.post.mockImplementationOnce(async () => {
      if (order === 'before') applyRoom();
      return { current: accepted, base: base.replace('old one', 'final'), pending: true,
        revision: 8, reviewProof: 'review-8', resolved: true, changesets };
    });
    expect(await s.saveCurrentHunk()).toBe(true); await flush();
    expect(api.post).toHaveBeenCalledWith('/api/projects/a/review/hunk',
      expect.objectContaining({ current, action: 'accept', editedText: 'final\n', reviewProof: 'review-7' }));
    if (order === 'after') {
      expect(s.diffReview.waitingForRoom).toBe(true);
      expect(view.state.readOnly).toBe(true);
      expect(ytext.toString()).toBe(current);
      applyRoom(); await flush();
    }
    expect(s.diffReviewSyncing).toBe(false);
    expect(s.reviewDrafts.has('main.tex')).toBe(false);
    expect(view.state.doc.toString()).toBe(accepted);
    expect(view.state.readOnly).toBe(false);
    expect(undo(view)).toBe(false);
    expect(ytext.toString()).toBe(accepted);
    expect(updates).toHaveBeenCalledTimes(1);
    s.closeDiffReview(); await flush();
    expect(undo(view)).toBe(false);
    expect(updates).toHaveBeenCalledTimes(1);
  });
});

describe('CodeEditor offline snapshot causality', () => {
  it('does not publish a delayed offline HTTP response after a live handshake and edit', async () => {
    const { s, provider, ytext, emit, view } = await mount({ room: '', disk: 'old disk\n', synced: false });
    let respond; api.raw.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    s.pendingChangesets = [{ id: 99, status: 'pending', files: [] }]; await flush();
    expect(respond).toBeTypeOf('function');
    ytext.insert(0, 'new room\n'); provider.synced = true; emit('sync', true); await flush();
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'new user paragraph\n' } });
    const updates = vi.fn(); doc.on('update', updates);
    respond({ text: async () => 'old disk\n' }); await flush();
    expect(view.state.doc.toString()).toBe('new room\nnew user paragraph\n');
    expect(ytext.toString()).toBe('new room\nnew user paragraph\n'); expect(updates).not.toHaveBeenCalled();
  });

  it('applies only the newest offline snapshot when responses arrive in reverse order', async () => {
    const { s, view, ytext } = await mount({ room: '', disk: 'initial', synced: false });
    let first, second;
    api.raw.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }));
    s.pendingChangesets = [{ id: 1 }]; await flush();
    api.raw.mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
    s.pendingChangesets = [{ id: 2 }]; await flush();
    second({ text: async () => 'latest offline snapshot' }); await flush();
    first({ text: async () => 'older offline snapshot' }); await flush();
    expect(view.state.doc.toString()).toBe('latest offline snapshot'); expect(ytext.toString()).toBe('');
    expect(undoDepth(view.state)).toBe(0);
  });

  it('ignores an old project snapshot after its store changes projects', async () => {
    const { s, view } = await mount({ room: '', disk: 'project A', synced: false });
    let respond; api.raw.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    s.pendingChangesets = [{ id: 1 }]; await flush();
    s.projectId = 'b'; respond({ text: async () => 'late A response' }); await flush();
    expect(view.state.doc.toString()).toBe('project A');
  });

  it('makes a disconnected editor read-only without destroying its text, then rebinds after sync', async () => {
    const { provider, ytext, emit, view } = await mount({ room: 'saved\n' });
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'not delivered\n' } });
    provider.synced = false; emit('status', { status: 'disconnected' }); await flush();
    expect(view.state.readOnly).toBe(true); expect(view.state.doc.toString()).toBe('saved\nnot delivered\n');
    ytext.insert(0, 'remote edit\n');
    expect(view.state.doc.toString()).not.toContain('remote edit');
    provider.synced = true; emit('sync', true); await flush();
    expect(view.state.readOnly).toBe(false); expect(view.state.doc.toString()).toBe('remote edit\nsaved\nnot delivered\n');
  });

  it('offers recovery download without applying it, including memory-only storage failure', async () => {
    const { ytext } = await mount({ room: 'authoritative' });
    collab.session.recoveryDrafts = [{ id: 'draft', capturedAt: 1700000000000, text: 'unsent local draft' }];
    collab.session.recoveryStorageError = true;
    // Status callbacks refresh recovery metadata even if the room stays offline.
    collab.session.provider.synced = false;
    // Remount provides the same real recovery UI and an ordinary live room.
    app.unmount(); app = null;
    const pinia = createPinia(); setActivePinia(pinia);
    const s = useEditorStore(); s.projectId = 'a'; s.activeFile = 'main.tex'; s.openFiles = ['main.tex'];
    collab.session.provider.synced = true;
    collab.session.clearRecoveryDraft = vi.fn();
    app = createApp(CodeEditor); app.use(pinia); app.mount(el); await flush();
    expect(el.querySelector('.recovery-banner')?.textContent).toContain('暂存于内存');
    const createUrl = vi.fn(() => 'blob:recovery'); vi.stubGlobal('URL', { createObjectURL: createUrl, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    [...el.querySelectorAll('.recovery-banner button')].find(button => button.textContent === '下载恢复稿').click();
    expect(createUrl).toHaveBeenCalledOnce(); expect(click).toHaveBeenCalledOnce(); expect(ytext.toString()).toBe('authoritative');
    [...el.querySelectorAll('.recovery-banner button')].find(button => button.textContent === '已恢复，清除').click();
    expect(collab.session.clearRecoveryDraft).toHaveBeenCalledWith('draft'); click.mockRestore();
  });
});
