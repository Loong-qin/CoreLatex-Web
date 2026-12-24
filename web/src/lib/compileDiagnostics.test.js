// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { effectScope, nextTick, ref } from 'vue';
import { EditorView, activateHover } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { useEditorStore } from '../stores/editor.js';
import { useAgentStore } from '../stores/agent.js';
import { diagnosticMarks } from './compileDiagnostics.js';
import { useEditorDiagnostics } from './useEditorDiagnostics.js';

const doc = 'Draft\r\nSee \\ref{fig:one} and \\cite{ok, missing}. \\badcmd{x}\r\n';
const error = { file: './main.tex', line: 2, message: 'Undefined control sequence.', token: '\\badcmd' };
const citation = { file: 'main.tex', line: 2, message: "Citation 'missing' undefined" };
const unplaced = { file: 'main.tex', line: 0, message: 'Shell escape feature is not enabled.', packageName: 'epstopdf' };
let scope, pinia, views;

function setup() {
  vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(new Range(), {
    getClientRects: () => [], getBoundingClientRect: () => new DOMRect(),
  }));
  scope = effectScope();
  views = new Map();
  pinia = createPinia();
  setActivePinia(pinia);
  const store = useEditorStore(), agent = useAgentStore();
  store.projectId = 'paper';
  store.project = { mainFile: 'main.tex' };
  store.activeFile = 'main.tex';
  store.compile = {
    errors: [error, { ...error, file: 'other.tex', token: '\\ref' }],
    warnings: [citation, unplaced, { ...citation, source: 'request', line: 1 }],
    status: 'failed', jobId: 3,
  };
  const send = vi.spyOn(agent, 'sendMessage').mockResolvedValue(true);
  const diagnostics = scope.run(() => useEditorDiagnostics(store, views, ref('ready')));
  function open(path) {
    diagnostics.hide(store.activeFile);
    store.activeFile = path;
    if (!views.has(path)) {
      const state = EditorState.create({ doc, extensions: [
        EditorState.lineSeparator.of('\n'), diagnostics.extension,
      ] });
      const view = new EditorView({ state, parent: document.body });
      views.set(path, { path, projectId: store.projectId, view });
    }
    diagnostics.show(views.get(path));
    return views.get(path).view;
  }
  return { store, agent, send, diagnostics, open, view: open('main.tex') };
}

afterEach(() => {
  scope.stop();
  for (const entry of views.values()) entry.view.destroy();
  disposePinia(pinia);
  vi.restoreAllMocks();
});

function marked(view) {
  const items = [];
  view.state.field(diagnosticMarks).between(0, view.state.doc.length, (from, to, mark) =>
    { items.push([mark.spec.issue.kind, view.state.sliceDoc(from, to)]); });
  return items;
}

it('shows only the active file, never assigns a global warning to line one, and fixes it without a synthetic line', () => {
  const { view, open, diagnostics, send } = setup();
  expect(marked(view)).toEqual([['warning', 'missing'], ['error', '\\badcmd']]);
  expect(diagnostics.fileIssues.value).toHaveLength(1);
  const { issue } = diagnostics.fileIssues.value[0];
  expect(issue.message).toBe(unplaced.message);
  expect(marked(open('other.tex'))).toEqual([['error', '\\ref']]);
  expect(diagnostics.fileIssues.value).toEqual([]);
  diagnostics.fixFileIssue(issue);
  expect(send).not.toHaveBeenCalled();
  open('main.tex');
  diagnostics.fixFileIssue(issue);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toContain(unplaced.message);
  expect(send.mock.calls[0][1]).not.toContain('第 0 行');
});

it('hovering is local, explains the selected error and submits only that issue on click', async () => {
  const { view, agent, store, send } = setup();
  const from = doc.indexOf('\\badcmd');
  activateHover(view, from, -1);
  expect(view.dom.querySelector('.compile-details')).toBeNull();
  activateHover(view, from, 1);
  const tip = view.dom.querySelector('.compile-details');
  expect(tip.textContent).toContain(error.message);
  expect(tip.textContent).toContain('命令');
  expect(tip.textContent).toContain('第 2 行');
  expect(tip.textContent).not.toContain(citation.message);
  expect(send).not.toHaveBeenCalled();
  const button = tip.querySelector('button');
  agent.streaming = true;
  await nextTick();
  expect(button.disabled).toBe(true);
  button.click();
  expect(send).not.toHaveBeenCalled();
  agent.streaming = false;
  await nextTick();
  button.click();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toContain(error.message);
  expect(send.mock.calls[0][1]).not.toContain(citation.message);
  expect(send.mock.calls[0][2].currentFile).toBe('main.tex');
  expect(store.sidebar).toBe('agent');
  expect(view.state.sliceDoc()).toBe(doc);
  expect(view.dom.querySelector('.compile-details')).toBeNull();
});

it('groups overlapping messages as inert text and rejects a stale repair after recompilation', async () => {
  const { view, store, send } = setup();
  store.compile.warnings.push({ ...error, message: '<img src=x> warning' });
  await nextTick();
  activateHover(view, doc.indexOf('\\badcmd') + 1, 1);
  const tip = view.dom.querySelector('.compile-details');
  expect(tip.querySelectorAll('article')).toHaveLength(2);
  expect(tip.querySelector('article').classList.contains('error')).toBe(true);
  expect(tip.textContent).toContain('<img src=x>');
  expect(tip.querySelector('img')).toBeNull();
  const button = tip.querySelector('button');
  store.compile = { status: 'success', jobId: 4, errors: [], warnings: [] };
  await nextTick();
  expect(marked(view)).toEqual([]);
  expect(view.dom.querySelector('.compile-details')).toBeNull();
  button.click();
  expect(send).not.toHaveBeenCalled();
});

it('lets a line-only warning yield to a more specific mark and avoids claiming a column', async () => {
  const { view, store, send } = setup();
  store.compile.warnings.push({ file: 'main.tex', line: 2, message: 'Line-level warning' });
  await nextTick();
  activateHover(view, doc.indexOf('See') + 1, 1);
  const tip = view.dom.querySelector('.compile-details');
  expect(tip.textContent).toContain('仅定位到行');
  expect(tip.textContent).not.toContain('列');
  tip.querySelector('button').click();
  expect(send.mock.calls[0][1]).toContain('第 2 行');
  expect(send.mock.calls[0][1]).not.toContain('列');
  activateHover(view, doc.indexOf('missing') + 1, 1);
  expect(view.dom.querySelectorAll('.compile-details article')).toHaveLength(2);
});

it('maps unaffected ranges across edits and tab switches and retires a touched target', () => {
  const { view, open } = setup();
  view.dispatch({ changes: { from: 0, insert: 'more\n' } });
  const key = view.state.sliceDoc().indexOf('missing');
  activateHover(view, key, 1);
  expect(view.dom.querySelector('.compile-details').textContent).toContain('第 3 行');
  open('other.tex');
  expect(view.dom.querySelector('.compile-details')).toBeNull();
  open('main.tex');
  view.dispatch({ changes: { from: key + 1, insert: 'x' } });
  expect(marked(view)).toEqual([['error', '\\badcmd']]);
  open('other.tex');
  expect(marked(open('main.tex'))).toEqual([['error', '\\badcmd']]);
});

it('discards results for files edited during a build and refreshes untouched background tabs', async () => {
  const { view, store, open } = setup();
  const other = open('other.tex');
  store.compile = { status: 'running', errors: [], warnings: [] };
  await nextTick();
  expect(marked(view)).toEqual([]);
  expect(marked(other)).toEqual([]);
  other.dispatch({ changes: { from: 0, insert: 'new\n' } });
  store.compile = { status: 'failed', errors: [error, { ...error, file: 'other.tex' }], warnings: [] };
  await nextTick();
  expect(marked(other)).toEqual([]);
  expect(marked(open('main.tex'))).toEqual([['error', '\\badcmd']]);
});
