// Shared by the coordinator's reply-only actions and non-editing workers.
// Extra worker capabilities (verification, isolated edits) are opt-in.
export const READ_ONLY_TOOLS = new Set([
  'list_files', 'read_file', 'read_workspace', 'view_image', 'get_document_context',
  'read_skill', 'read_project_memory', 'web_search', 'web_fetch',
]);

export function canAnswerWith(name) {
  return name === 'ask_user' || name === 'report_progress' || READ_ONLY_TOOLS.has(name);
}
