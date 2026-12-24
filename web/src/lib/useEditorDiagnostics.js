import { h, render, shallowRef, watch } from 'vue';
import { closeHoverTooltip, EditorView } from '@codemirror/view';
import { useCompileIssues } from './compileIssues.js';
import { buildDiagnostics, diagnosticHover, diagnosticMarks, setDiagnostics, updateDiagnosticLocations } from './compileDiagnostics.js';
import CompileIssueDetails from '../components/editor/CompileIssueDetails.vue';

export function useEditorDiagnostics(store, views, loadState) {
  const { issues, locations, canFixIssue, fixIssue } = useCompileIssues();
  const fileIssues = shallowRef([]);
  const track = EditorView.updateListener.of(update => {
    if (update.docChanged) updateDiagnosticLocations(update, locations.value);
  });

  function canFix(issue) {
    const entry = views.get(store.activeFile);
    return loadState.value === 'ready' && entry && !entry.destroyed && !entry.offline && !entry.diffing
      && entry.projectId === store.projectId && !entry.view.state.readOnly && canFixIssue(issue);
  }

  const hover = diagnosticHover((items, view) => {
    const dom = document.createElement('div');
    const marks = view.state.field(diagnosticMarks);
    const onFix = (issue, location) => {
      if (views.get(store.activeFile)?.view !== view || view.state.field(diagnosticMarks) !== marks || !canFix(issue)) return;
      view.dispatch({ effects: closeHoverTooltip(hover) });
      void fixIssue(issue, location);
    };
    render(h(CompileIssueDetails, { items, canFix, onFix }), dom);
    return { dom, destroy: () => render(null, dom) };
  });

  function refresh(entry) {
    const { doc } = entry.view.state;
    const compiling = store.compile.status === 'running';
    const stale = entry.compilingDoc && entry.compilingDoc !== doc;
    entry.compilingDoc = compiling ? doc : null;
    const result = buildDiagnostics(doc, compiling || entry.diffing ? [] : issues.value,
      entry.path, store.project?.mainFile, locations.value, stale);
    entry.fileIssues = result.unplaced;
    entry.view.dispatch({ effects: setDiagnostics.of(result.marks) });
    if (entry.path === store.activeFile) fileIssues.value = entry.fileIssues;
  }

  // Refresh every mounted file once per result. Revisiting a tab must not
  // restore old line numbers over a range already moved or edited by the user.
  watch([issues, () => store.compile.status], () => {
    for (const entry of views.values()) if (!entry.destroyed) refresh(entry);
  });
  function show(entry) {
    if (!entry.fileIssues) refresh(entry);
    fileIssues.value = entry.fileIssues;
  }
  function hide(path) {
    fileIssues.value = [];
    const entry = views.get(path);
    if (entry && !entry.destroyed && entry.view.state.field(hover.active).length) {
      entry.view.dispatch({ effects: closeHoverTooltip(hover) });
    }
  }
  function fixFileIssue(issue) {
    if (fileIssues.value.some(item => item.issue === issue) && canFix(issue)) void fixIssue(issue);
  }
  return { extension: [diagnosticMarks, hover, track], fileIssues, show, hide, canFix, fixFileIssue };
}
