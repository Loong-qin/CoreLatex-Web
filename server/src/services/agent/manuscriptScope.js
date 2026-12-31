import path from 'node:path';

export const MANUSCRIPT_SCOPE = '## 论文改稿的交付范围\n' +
  '改稿只修改论文自身及直接构成论文的章节、图表、公式和参考文献。审稿意见、批注、回复信和投稿材料只作只读依据。' +
  '不得撰写、修改、删除或导出回复信、投稿信、逐条答复、修改清单、独立报告等附属成果，也不要把这些内容插入论文、注释或项目记忆。' +
  '需要说明时仅在对话中简述改动位置、依据和仍待核实之处。单纯核查时不修改文件。' +
  '编译预览与制作论文图表所需的技术中间文件仅用于核验或制图。工作区、脚本、技能、外部工具及子任务均须遵守相同边界。';

export function isManuscriptTask(request) {
  return /论文|文稿|稿件|改稿|返修|修回|审稿|评审|批注|正文|排版|回复信|答复信|投稿信|manuscript|reviewer|rebuttal|cover[ _-]?letter|\bpaper\b/i.test(request);
}

// Reject recognizable standalone deliverables before both direct workspace
// writes and staged project changes. Do not scan ordinary scientific prose
// for terms such as "response", e.g. response-time plots are valid inputs.
const collateral = /回复信|回信草稿|答复信|投稿信|致编辑|审稿(?:人|意见)?(?:回复|答复|回应)|(?:回复|答复|回应)(?:审稿|评审)|逐条(?:回复|答复)|修改(?:说明|清单|报告|记录)|修订(?:说明|清单|报告|记录)|检查报告|排版报告|rebuttal|coverletter|responseletter|replyletter|(?:responses?|repl(?:y|ies))to(?:the)?(?:reviewers?|referees?|editors?|comments?)|reviewers?(?:responses?|replies|reply|comments?)|(?:revision|change)(?:summary|log|list|report|notes)|layoutreport/i;
const reviewMaterial = /(?:审稿|评审)(?:人|专家)?\d*(?:意见|建议)|(?:reviewer|referee)s?\d*(?:comments?|reports?)|pointbypoint(?:reply|response)/i;
const letterText = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{(?:letter|scrlttr2)\}|\\begin\s*\{letter\}|^\s*(?:dear\s+(?:editor|reviewer|referee)\b|尊敬的(?:编辑|审稿|评审))|(?:\\(?:title|section)\*?\s*\{|^#+\s*)(?:response[s]? to (?:the )?(?:reviewer|referee|editor)|审稿意见回复|回复信|修改清单|逐条答复)/im;
const standalone = /\.(?:docx?|rtf|odt|pptx?|xlsx?|md|html?|txt)$/i;
const genericLetter = /^(?:responses?|reply|replies|letter|comments?|答复|回复|回信)(?:[-_. ]*(?:v|round|r)?\d+)?\.(?:tex|pdf|md|txt|docx?)$/i;
const separateReport = /^(?:reports?|checklist|changes|diff|修改对照表|核查报告|报告|清单)(?:[-_. ]*(?:v|round|r)?\d+)?\.(?:tex|pdf|md|txt|docx?)$/i;
const compact = value => value.replace(/[\s._-]+/g, '');
function isCollateral(value) {
  const key = compact(value);
  return collateral.test(key) || reviewMaterial.test(key);
}

function sideDocument(file, paperTask, main, existingInput = false) {
  const name = path.posix.normalize(String(file || '').normalize('NFKC').replaceAll('\\', '/'));
  if (isCollateral(name)) return true;
  if (name === main) return false;
  if (/(?:^|\/)(?:fig(?:ure)?s?|plots?|images?|data|图表|图片)\/.+\.(?:pdf|txt|tex)$/i.test(name)) return false;
  if (genericLetter.test(path.posix.basename(name))) return true;
  // An existing text source can itself be the manuscript. An extension is
  // useful for detecting a new deliverable, not for classifying its prose.
  return paperTask && (separateReport.test(path.posix.basename(name)) || (!existingInput && standalone.test(name)));
}

export function letterScopeError(content) {
  return typeof content === 'string' && letterText.test(content) ? scopeError() : null;
}

function scopeError() {
  return { code: 'MANUSCRIPT_SCOPE', error: '仅可修改论文自身和直接使用的稿件材料。不得另行生成或改动回复信、清单、报告等附属文档。请继续处理论文，改动说明只在对话中简述。' };
}

export function manuscriptScopeError(tool, input, ctx) {
  const paperTask = ctx.manuscriptTask?.() === true;
  const main = ctx.project?.main_file || ctx.project?.mainFile || 'main.tex';
  const outside = file => sideDocument(file, paperTask, main,
    (tool === 'edit_file' || tool === 'write_file' || tool === 'run_parallel_edits') && ctx.reads?.has(file));
  let blocked = false;
  if (tool === 'save_project_memory') {
    blocked = paperTask || isCollateral(String(input.title || '')) || letterText.test(String(input.content || ''));
  } else if (['write_file', 'edit_file', 'delete_file'].includes(tool)) {
    blocked = outside(input.path) || letterText.test(String(tool === 'edit_file' ? input.replace : input.content));
  } else if (tool === 'copy_to_project') {
    blocked = outside(input.targetPath) || sideDocument(input.workspacePath, false, main);
  } else if (tool === 'run_parallel_edits') {
    blocked = Array.isArray(input.tasks) && input.tasks.some(t => Array.isArray(t?.scope) && t.scope.some(item => outside(item?.path)));
  } else if (tool === 'run_in_workspace' || tool === 'run_skill_script') {
    const command = [input.command, input.workspaceTex, input.skill, input.script, input.args].filter(Boolean).join(' ');
    blocked = isCollateral(command) || letterText.test(command) ||
      command.split(/[\s'"=,();<>]+/).some(arg => sideDocument(arg, false, main));
  } else if (paperTask && tool.startsWith('mcp__') && /(?:write|edit|create|delete|export|update|send|upload|save|copy)/i.test(tool)) {
    blocked = isCollateral(tool) || Object.values(input).some(value => typeof value === 'string' &&
      (letterText.test(value) || (value.length < 1024 && outside(value))));
  }
  return blocked ? scopeError() : null;
}
