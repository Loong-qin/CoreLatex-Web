// Coordinator gates share one classification. Worker tools use their own narrower allowlists.
export const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'delete_file', 'copy_to_project', 'run_parallel_edits']);
export const COLLABORATION_WRITE_TOOLS = new Set([...EDIT_TOOLS, 'run_in_workspace', 'run_skill_script']);

// Only unambiguous workspace destinations may skip project analysis. In
// particular, a workspace source says nothing about copy_to_project's target.
// Actual access and filesystem checks are still performed by the tools.
export function isWorkspaceEdit(name, input) {
  if (!EDIT_TOOLS.has(name) || name === 'run_parallel_edits') return false;
  const target = name === 'copy_to_project' ? input?.targetPath : input?.path;
  return typeof target === 'string' && target.startsWith('_workspace/') &&
    !/[\\:]/.test(target) && target.split('/').every(part => part && !/[. ]$/.test(part));
}
