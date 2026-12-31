import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { projectDir } from '../../config.js';
import { flushProjectRooms } from '../../collab.js';
import { HttpError, safeJoin } from '../../util.js';
import { readChatRunHistory, stripContextWrappers } from './chatRunHistory.js';
import { selectionFocus } from './manuscriptContext.js';
import { isReviewStatusQuestion, requestsReviewAction } from './deliveryPipeline.js';

const SELECTION_ACTIONS = {
  translate: {
    replyOnly: true,
    label: '翻译',
    instruction: (file, sel) =>
      `请把以下选区内容逐句精确翻译成中文（用于学术精读，不是大意转述），直接在回复中给出完整译文。质量红线：\n` +
      `1. 完整：原文每一句都必须译出，不得跳句、并句、删减或概括；选区再长也不得压缩篇幅；\n` +
      `2. 精确：忠实原文语义与逻辑关系（因果、转折、条件、让步、限定），数字、单位、专有名词不得改动或自行推断；原句表达模糊时按最贴近原意的直译处理，不做发挥；\n` +
      `3. 句对齐：按原文顺序逐句对应翻译，句序不调换、段落结构保持一致，便于中英对照阅读；\n` +
      `4. 术语：专业术语采用学界通行译名，首次出现写作「中文译名（英文原词）」，全文同一术语译法保持一致；\n` +
      `5. LaTeX：\\cite、\\ref、\\eqref 等引用命令与数学公式、环境命令原样保留在译文中的对应位置，公式不翻译、不解释。\n` +
      `只输出译文本身——不要复述原文，不要加逐句编号、对照表或翻译说明。\n` +
      `不要修改任何文件、不要调用编辑工具——译文只输出在回复里，由用户自行决定是否采用。\n原选区文本（来自文件 ${file}）：\n${sel}`,
  },
  explain: {
    replyOnly: true,
    label: '解释',
    instruction: (file, sel) =>
      `请解释以下 LaTeX 片段的含义与作用，直接在回复中说明即可，不要修改任何文件。\n片段（来自文件 ${file}）：\n${sel}`,
  },
  'add-comment': {
    label: '添加中文注释',
    instruction: (file, sel) =>
      `请为文件 ${file} 中以下选区的英文自然语言逐段添加完整中文对照译注，使用 edit_file 工具实际修改。` +
      `先读取选区附近内容，识别段落及已有对应译注；每个英文段落后紧跟以 % 中文： 开头的译文，可分多行，每行均以 % 开头。` +
      `必须逐句忠实翻译全部信息，不能只写摘要或大意，不设字数上限；完整保留事实、条件、例外、否定、比较关系及不确定性，` +
      `数字、符号、百分比、单位、模型和数据集名称一一对应，引用命令及 key、公式与变量原样保留在对应位置。` +
      `保持英文原文不变；若已有中文对照，应补全或替换同一条译注，不重复堆叠。search 使用从文件读取的精确原文，范围只覆盖选区及其对应译注，不改无关内容。` +
      `交付前逐句核对中英文是否完整对应。若选区仅含工程注释、宏定义、公式或表格数据，请说明不适用，不机械添加翻译。\n原选区文本：\n${sel}`,
  },
  simplify: {
    label: '精简',
    instruction: (file, sel) =>
      `请精简以下内容，删去赘述并保留限定条件、数值和引文。沿用相邻正文的术语与语气。使用 edit_file 工具将文件 ${file} 中的原选区文本替换为精简后的版本` +
      `（search 参数必须与原选区文本完全一致）。\n原选区文本：\n${sel}`,
  },
  expand: {
    label: '扩写',
    instruction: (file, sel) =>
      `请扩写以下内容，沿用本节的论证顺序，补足原文可支持的推理或过渡。新实验、数值和文献需要可核查的依据。使用 edit_file 工具将文件 ${file} 中的原选区文本替换为扩写后的版本` +
      `（search 参数必须与原选区文本完全一致）。\n原选区文本：\n${sel}`,
  },
  optimize: {
    label: '优化',
    instruction: (file, sel) =>
      `请优化改写以下 LaTeX 内容。先以邻段为样例对齐术语、人称、句式和论断力度；保留原意、数字、公式和交叉引用，只处理影响表达的地方。使用 edit_file 工具将文件 ${file} ` +
      `中的原选区文本替换为改写结果（search 参数必须与原选区文本完全一致）。\n原选区文本：\n${sel}`,
  },
};

// Keep coordinates and a digest, never a second copy of a manuscript in
// the chat. Initial requests and recovery must pass the same selection check.
export function selectionTask(projectId, input) {
  const { action, file, start, end, selectionHash, selectionText } = input;
  if (typeof action !== 'string' || !Object.hasOwn(SELECTION_ACTIONS, action)) throw new HttpError(400, '不支持的选区操作');
  if (typeof file !== 'string' || !file || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    throw new HttpError(400, '选区无效');
  }
  const spec = SELECTION_ACTIONS[action];
  const abs = safeJoin(projectDir(projectId), file);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new HttpError(404, '文件不存在');
  flushProjectRooms(projectId);
  const content = fs.readFileSync(abs, 'utf8');
  const selected = content.slice(start, end);
  const hash = createHash('sha256').update(selected).digest('hex');
  if (end > content.length || (typeof selectionText === 'string' && selectionText !== selected) ||
      (selectionHash != null && selectionHash !== hash)) {
    throw new HttpError(409, '选区内容已变化，请重新选择后重试');
  }
  return {
    display: '[' + spec.label + '] ' + file + '：' + selected.slice(0, 120) + (selected.length > 120 ? '…' : ''),
    context: { action, file, start, end, selectionHash: hash },
    instruction: spec.instruction(file, selected),
    replyOnly: !!spec.replyOnly,
    currentFile: file, currentContent: content, manuscriptFocus: selectionFocus(content, start, end),
  };
}

// The browser supplies only the identity of the visible turn. Follow the
// server's pointer back to the original request even after repeated retries
// or rolling compaction. An answer or steering row cannot start another task.
export function recoverTask(db, projectId, chatId, messageId) {
  if (!Number.isSafeInteger(messageId) || messageId < 1) throw new HttpError(400, '重试消息编号无效');
  const stored = db.prepare("SELECT task_context FROM chat_messages WHERE chat_id=? AND id=? AND role='user'").get(chatId, messageId);
  if (!stored) throw new HttpError(409, '任务已变化，请刷新会话后重试');
  const root = JSON.parse(stored.task_context).originalId ?? messageId;
  const rows = readChatRunHistory(db, chatId, { since: root - 1 });
  const requests = rows.filter(row => row.role === 'user' && !row.inputKind);
  const original = requests[0];
  if (original?.id !== root || requests.at(-1)?.id !== messageId) throw new HttpError(409, '任务已变化，请刷新会话后重试');
  const context = JSON.parse(original.task_context);
  if (!context.action && /^\[(?:翻译|解释|添加中文注释|精简|扩写|优化)\] .+：/.test(original.content)) {
    throw new HttpError(409, '旧会话缺少原选区信息，请重新选择原文后执行');
  }
  const selection = context.action ? selectionTask(projectId, context) : null;
  const updates = rows.filter(row => row.role === 'user' && row.inputKind).sort((a, b) => a.id - b.id);
  const goal = selection?.instruction ?? original.content;
  // Author updates are outside any selection/attachment wrapper. A compacted
  // selection caption or an assistant's question is never the active goal.
  const additions = updates.map(row => (row.inputKind === 'answer' ? '用户回答' : '补充要求') + '：' + row.inputText);
  const boundary = goal.search(/\n+(?=原选区文本(?:（来自文件 |：)|片段（来自文件 |\[用户上传了\s*\d+\s*个附件\]|当时的批注与讨论（节选）)/u);
  const split = boundary < 0 ? goal.length : boundary;
  return {
    originalId: root,
    instruction: [goal.slice(0, split), ...additions].join('\n\n') + goal.slice(split),
    reviewStatusOnly: !selection && isReviewStatusQuestion(stripContextWrappers(goal)) && !updates.some(row => requestsReviewAction(row.inputText)),
    replyOnly: !!selection?.replyOnly,
    currentFile: context.file, currentContent: selection?.currentContent, manuscriptFocus: selection?.manuscriptFocus,
    reviewId: context.reviewId,
  };
}
