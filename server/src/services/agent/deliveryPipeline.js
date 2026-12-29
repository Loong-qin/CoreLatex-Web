import { applyChangeset, filterMeaningfulChanges, getChangeset } from './changesets.js';
import { pruneContextImages } from './contextImages.js';
import { scanFileChanges } from './fileState.js';
import { condenseToolResult, retainRunContextPrefix } from './runCompaction.js';

const REVIEW_STATUS_QUESTION = /(?:^|[。.!?！？\n]\s*)((?:这(?:一)?[条项]|那(?:一)?[条项]|该[条项]|上(?:一)?[条项])(?:评审(?:意见)?|审稿(?:意见)?|审阅(?:意见)?|意见|要求)?\s*(?:(?:现在|目前|是否|是不是|基本上?|就是|算是?|可以算是?|已经?|都)\s*){0,6}(?:改完|修改完(?:成)?|完成|落实|解决|回应|处理完(?:成)?)(?:了)?(?:吗|没有|没|对吗)?[?？]?)$/u;
const REVIEW_ACTION = /(?:^|[。！？!?；;\n])\s*(?:(?:好[的]?|是的)[，,]\s*)?(?:(?:那就|请(?:你|帮我)?|帮我|麻烦|可以|直接|继续|顺便|再)\s*){0,5}(?:改(?:稿|完|好|一下)|继续改|修改|编辑|润色|重写|修正|补(?:上|齐|充)|写入|应用|(?:重新)?编译|把[^。！？!?;\n]{0,80}(?:改|补|删除|写|换))|(?:没(?:有)?|未)(?:改完|落实|完成)[^。！？!?;\n]{0,16}(?:就|请|继续)[^。！？!?;\n]{0,8}(?:改|补|修|写)/u;
const REVIEW_ACTION_EN = /(?:^|\n)\s*(?:please\s+)?(?:(?:continue|go ahead and)\s+)?(?:edit|revise|fix|rewrite|apply|compile)\b/i;

export const requestsReviewAction = (value) => REVIEW_ACTION.test(value) || REVIEW_ACTION_EN.test(value);

export function isReviewStatusQuestion(value) {
  const text = String(value ?? '').replace(/\n\n\[用户(?:选中的内容|上传了)[\s\S]*$/, '').trim();
  if (/^(?:请帮我)?核对当前稿件对已有审稿意见与批注的落实情况，列出已落实项与待补项。?$/.test(text)) return true;
  const match = REVIEW_STATUS_QUESTION.exec(text);
  if (!match || !/(?:是否|是不是)|(?:[?？]|吗|没|没有)$/.test(match[1])) return false;
  const prefix = text.slice(0, match.index).trim();
  if (!prefix) return /评审|审稿|审阅|意见|改完|修改|落实/.test(match[1]);
  return /[a-z]{3,}/i.test(prefix) && /\b(?:authors?|manuscript|paper|reviewer|novelty|contribution)\b/i.test(prefix)
    && !/(?:顺便|同时请|接着|另外请)/u.test(prefix) && !requestsReviewAction(prefix);
}

function redactError(error, keys) {
  let message = String(error?.message || error || '未知错误');
  for (const key of (Array.isArray(keys) ? keys : [keys]).filter(Boolean)) {
    message = message.split(key).join('[密钥已隐藏]');
  }
  return message.slice(0, 2000);
}

/** Collect only explicitly returned provider thinking text (excluding signatures/redacted blocks). */
export function createProviderThinkingCollector(onUpdate, { now = Date.now } = {}) {
  let blocks = new Map();
  const getBlock = (index, observed = true) => {
    if (!blocks.has(index)) blocks.set(index, { text: '', displayed: '', startedAt: observed ? now() : null, endedAt: null, lastDuration: null });
    const block = blocks.get(index);
    if (observed && block.startedAt === null) block.startedAt = now();
    return block;
  };
  const publish = (blockIndex, block) => {
    if (!block.text && !block.displayed) return;
    const durationMs = block.startedAt === null || block.endedAt === null ? undefined : Math.max(0, block.endedAt - block.startedAt);
    if (block.text === block.displayed && durationMs === block.lastDuration) return;
    const append = block.text.startsWith(block.displayed);
    onUpdate({
      blockIndex,
      text: block.text,
      delta: append ? block.text.slice(block.displayed.length) : block.text,
      replace: !append,
      ...(block.startedAt === null ? {} : { startedAt: block.startedAt }),
      ...(durationMs === undefined ? {} : { durationMs }),
    });
    block.displayed = block.text;
    block.lastDuration = durationMs;
  };
  const finish = () => {
    for (const [index, block] of blocks) {
      if (block.startedAt !== null) block.endedAt ??= now();
      publish(index, block);
    }
  };
  return {
    reset() { blocks = new Map(); },
    finish,
    update(ev) {
      if (ev?.type === 'text_delta' && ev.delta) { finish(); return; }
      if (!['thinking_start', 'thinking_delta', 'thinking_end'].includes(ev?.type)) return;
      const source = ev.partial?.content?.[ev.contentIndex];
      if (source?.type !== 'thinking') return;
      if (source.redacted === true) {
        const old = blocks.get(ev.contentIndex);
        if (old) { old.text = ''; old.endedAt ??= now(); publish(ev.contentIndex, old); }
        return;
      }
      const block = getBlock(ev.contentIndex, ev.type !== 'thinking_end');
      if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') block.text += ev.delta;
      else if (ev.type === 'thinking_end') {
        if (typeof ev.content === 'string') block.text = ev.content;
        block.endedAt ??= now();
      }
      publish(ev.contentIndex, block);
    },
    reconcile(msg) {
      const interrupted = ['error', 'aborted'].includes(msg?.stopReason);
      for (const [index, source] of (msg?.content || []).entries()) {
        if (source.type !== 'thinking') continue;
        if (source.redacted === true) {
          const old = blocks.get(index);
          if (old) { old.text = ''; old.endedAt ??= now(); publish(index, old); }
        } else if (typeof source.thinking === 'string' && source.thinking) {
          const block = getBlock(index, false);
          if (!interrupted || source.thinking.startsWith(block.text)) block.text = source.thinking;
        }
      }
      finish();
    },
  };
}

function appendTextPart(m, text) {
  if (typeof m.content === 'string') return { ...m, content: m.content + text };
  if (Array.isArray(m.content)) return { ...m, content: [...m.content, { type: 'text', text }] };
  return { ...m, content: [{ type: 'text', text: String(m.content ?? '') + text }] };
}

/**
 * 上下文超限自动迭代的精简器（L0 保最新图像 → L1 去图并缩写较早工具结果 → L2 裁剪中段但保留任务锚点）。
 */
export function shrinkForContextRetry(messages, level, anchorIdx = -1) {
  const stripImages = (list) => list.map((m) => (!Array.isArray(m.content)
    ? m
    : { ...m, content: m.content.map((p) => (p && p.type === 'image' ? { type: 'text', text: '[图像已省略]' } : p)) }));
  const condenseToolResults = (list, keepVerbatim) => {
    const from = list.length - keepVerbatim;
    return list.map((m, i) => (i >= from ? m : condenseToolResult(m, 400, 200)));
  };
  if (level <= 0) return pruneContextImages(messages, { latestMessageOnly: true });
  let list = stripImages(messages);
  list = condenseToolResults(list, level >= 2 ? 0 : 10);
  if (level <= 1) return list;
  let start = Math.floor(list.length / 2);
  while (start > 0 && list[start] && list[start].role !== 'user') start--;
  const anchor = list[anchorIdx];
  const latestResult = list.findLast((message) => message.role === 'toolResult');
  const prefix = retainRunContextPrefix(list.slice(0, start), anchor, latestResult).map((message) => (message !== anchor
    ? message
    : appendTextPart(message, '\n\n[系统标注:以上是本任务最近的一条用户需求,精简时特意保留;其后至截断点之间的早期对话因上下文超限被省略,已完成的工作见文末的系统进度备忘。]')));
  return [...prefix, ...list.slice(start)];
}

export function buildResumeNote({ toolCalls, successfulEdits, lastNarration, pendingPaths, compileSucceeded }) {
  const calls = (toolCalls || []).slice(-30);
  const lines = calls.map((c) => {
    const a = c.input || {};
    const key = a.path || a.file || a.name || a.query || a.dir || a.pattern || '';
    return `- ${c.name}(${String(key).slice(0, 80)})`;
  });
  const edits = Number(successfulEdits) || 0;
  const parts = [
    '【系统进度备忘:上下文已自动精简】刚才的请求超出模型上下文上限,较早的预览图、冗长工具结果或中段对话已被省略。以下进度快照依据真实工具调用记录生成,请据此继续任务,不要重做已完成的工作:',
    calls.length
      ? `本任务已执行的工具调用(最近 ${calls.length} 次,按序):\n${lines.join('\n')}`
      : '本任务此前尚未执行任何工具调用。',
    pendingPaths
      ? `本轮真实编辑操作 ${edits} 次；当前仍有净差的正式文件 ${pendingPaths.length} 个：${pendingPaths.join('、') || '无'}。同内容写入、改回原文不计为待提交修改。`
      : `其中编辑类工具（write_file / edit_file / copy_to_project / delete_file）成功 ${edits} 次${edits > 0 ? '，正式项目的对应变更已暂存于变更集，尚未经用户验收' : ''}。`,
  ];
  if (compileSucceeded) parts.push('本轮已有编译成功记录。后续只读检查可沿用仍有效的编译结果。');
  if (lastNarration) parts.push(`你最近的一条叙述(可作续作起点):${String(lastNarration).slice(0, 300)}`);
  parts.push('注意:不要因上下文被精简而重新开场、重述任务理解或重新诊断;若确需被省略的图像/文件/技能正文,重新调用相应工具获取即可(如 read_skill 重取技能内容不算重复劳动),拿到结果后从原进度接着推进。');
  return parts.join('\n');
}

/**
 * 收尾草稿发布与自动应用/审阅提案协调。
 * 默认模式（confirmBeforeApply=false）且用户仍有编辑权限时，无论正常完成还是中途停止/受阻，
 * 均直接通过 applyChangeset 写入可逆的滚动审阅基线，让用户在编辑器内逐条保留/撤销（或一键全部撤销）；
 * 删除及附件变更由用户逐项或批量审核确认。普通修改在开启「确认后应用」、权限失效或存在人工并发重叠冲突时保持未应用提案。
 */
export function publishRunChangeset({ draft, reviewStatusOnly, confirmBeforeApply, aborted, runFailed, ensureWriteAccess }) {
  const published = reviewStatusOnly ? null : draft.preserveCheckpoint();
  let changeset = null;
  let publicationNote = '';
  if (published?.id && published.changed) {
    if (!draft.resumed && !confirmBeforeApply && ensureWriteAccess()) {
      const applied = applyChangeset(published.id, { allOrNothing: !aborted && !runFailed });
      if (applied.skipped.length || applied.rebased?.length) {
        publicationNote = applied.skipped.length
          ? '已保留冲突文件供核对。' + applied.skipped.join('、') + ' 的同一位置也有其他编辑，可在“审查提案”中对照当前文件，选择应用或放弃。'
          : '本次修改已与最新正文合并并进入行内逐条审核。涉及文件：' + applied.rebased.join('、') + '。';
      }
    }
    changeset = getChangeset(published.id);
    if (publicationNote && changeset.status === 'accepted') {
      publicationNote = '本次提案的改动已在最新文件中，无需重复审阅。';
    }
  } else if (published?.id && (aborted || runFailed)) {
    const existing = getChangeset(published.id);
    if (existing?.status === 'pending') changeset = existing;
  }
  return { changeset, publicationNote };
}

/**
 * 阶段 4（finalizing）：交付前最终核验、子智能体排空、草稿发布、图状态收敛与最终答复发布。
 */
export async function finalizeRunDelivery({
  state,
  ctx,
  draft,
  orchestrator,
  collaboration,
  confirmBeforeApply,
  ensureWriteAccess,
  redactor,
  emit,
  signal,
}) {
  const workflow = orchestrator.workflow;
  const executionGraph = orchestrator.execution;
  const stage = orchestrator.stage;

  state.providerThinking.finish();

  // 成功路径必须等待所有活跃子智能体收尾；异常/取消路径走有界排空。
  if (state.activeSpecialists.size && !state.runFailed && !signal?.aborted) {
    let stopWaiting;
    const aborted = new Promise((resolve) => {
      stopWaiting = resolve;
      signal?.addEventListener('abort', stopWaiting, { once: true });
    });
    try {
      while (state.activeSpecialists.size && !state.runFailed && !signal?.aborted) {
        await Promise.race([Promise.allSettled([...state.activeSpecialists]), aborted]);
      }
    } finally {
      signal?.removeEventListener('abort', stopWaiting);
    }
  }

  // 发布前复核编译输入与已读文件新鲜度，防止并发改稿绕过门禁。
  if (!state.runFailed && !signal?.aborted) {
    try {
      const compileFreshness = await state.invalidateChangedCompile();
      if (compileFreshness && !signal?.aborted) {
        state.runFailed = true;
        state.workflowFailure = compileFreshness === 'unverifiable'
          ? '编译后无法重新确认项目输入，不能将旧编译结果用于当前版本；请检查项目后继续。'
          : compileFreshness === 'unstable'
            ? '项目输入持续变化，无法确认当前编译结果；请稳定后继续。'
            : '编译验证后项目输入已变化，旧快照不能验证当前版本；请重新编译后继续。';
        state.discardFinalCandidate();
      }
    } catch (error) {
      if (!signal?.aborted) {
        state.runFailed = true;
        state.workflowFailure = '无法确认编译输入是否仍为当前版本：' + redactError(error, redactor.keys);
        state.discardFinalCandidate();
      }
    }
  }

  let changedDraftInputs = false;
  if (!state.runFailed && !signal?.aborted) {
    const changed = scanFileChanges(ctx);
    if (changed.length) {
      const proposedPaths = new Set(filterMeaningfulChanges(ctx.changesetBuffer).map((file) => file.path));
      changedDraftInputs = !state.reviewStatusOnly && changed.every((file) => file.conflict && proposedPaths.has(file.path));
      if (!changedDraftInputs) {
        state.runFailed = true;
        state.workflowFailure = '交付前已读文件再次变化，当前结果未通过版本核对；草稿保留待审，请基于最新文件继续。';
        state.discardFinalCandidate();
      }
    }
  }

  if (state.runFailed || signal?.aborted) {
    if (!state.finalCandidate?.handoff || signal?.aborted) state.discardFinalCandidate();
  }

  if (state.activeSpecialists.size) {
    let cleanupTimer;
    await Promise.race([
      Promise.allSettled([...state.activeSpecialists]),
      new Promise((resolve) => { cleanupTimer = setTimeout(resolve, 2000); }),
    ]);
    clearTimeout(cleanupTimer);
  }
  state.specialistEventsOpen = false;
  state.recordNarration();

  const abortMessage = signal?.reason?.message;
  const stopMessage = !abortMessage || ['This operation was aborted', '用户已停止执行'].includes(abortMessage)
    ? '已手动停止本轮执行'
    : redactError(abortMessage, redactor.keys);
  if (!signal?.aborted && !state.runFailed) ensureWriteAccess();
  const pendingChanges = state.reviewStatusOnly ? [] : filterMeaningfulChanges(ctx.changesetBuffer);

  if (!signal?.aborted && !state.runFailed && (!state.deliveryApproved || !state.finalCandidate?.admitted || state.finalCandidate.revision !== state.collaborationRevision)) {
    state.runFailed = true;
    state.workflowFailure ||= state.finalCandidate && state.finalCandidate.revision !== state.collaborationRevision
      ? '交付检查后任务版本发生变化，当前答复已过期，需要重新核验。'
      : '本轮尚未取得通过交付检查的最终答复，未发布完成声明。';
    state.discardFinalCandidate();
  }

  stage.enter('finalizing', '核对证据并整理最终答复');
  let changeset = null;
  let publicationNote = '';
  try {
    const published = publishRunChangeset({
      draft,
      reviewStatusOnly: state.reviewStatusOnly,
      confirmBeforeApply,
      aborted: Boolean(signal?.aborted),
      runFailed: state.runFailed,
      ensureWriteAccess,
    });
    changeset = published.changeset;
    publicationNote = published.publicationNote;
    if (changeset) emit({ type: 'changeset', changeset });
  } catch (error) {
    state.runFailed = true;
    state.publicationFailed = true;
    state.discardFinalCandidate();
    state.appendNote(`草稿检查点已保留，但本轮无法更新待审提案：${error.message}`, { prefix: '\n\n' });
  }

  // The aggregate applied flag is false for every pending file review, including
  // mixed proposals whose ordinary edits have already reached the editor.
  const pendingFiles = changeset?.files?.filter(file => file.status === 'pending') || [];
  const deletionCount = pendingFiles.filter(file => file.deletion).length;
  const additions = pendingFiles.filter(file => file.fileReview === 'add' && !file.applied).length;
  const replacements = pendingFiles.filter(file => file.fileReview === 'replace' && !file.applied).length;
  const appliedCount = pendingFiles.filter(file => file.applied).length;
  const unappliedCount = pendingFiles.length - appliedCount - deletionCount - additions - replacements;
  const mixedStatus = deletionCount || additions || replacements ? [
    appliedCount ? `${appliedCount} 个文件的修改已写入项目，可在编辑器中审阅。` : '',
    unappliedCount ? `${unappliedCount} 个文件的修改仍待应用。` : '',
    additions ? `${additions} 个新增附件待审核。` : '',
    replacements ? `${replacements} 个替换提案待审核，原件仍保留。` : '',
    deletionCount ? `有 ${deletionCount} 个文件待删除审核，原件仍保留。` : '',
    '请逐项审核，或在「合并更改」中批量处理。',
  ].join('') : '';

  if (signal?.aborted) {
    if (mixedStatus) state.appendNote(`⏸ ${stopMessage}。`);
    else if (pendingChanges.length) {
      const names = pendingChanges.slice(0, 5).map((file) => file.path).join('、')
        + (pendingChanges.length > 5 ? ` 等 ${pendingChanges.length} 个文件` : '');
      state.appendNote(
        changeset?.applied
          ? `⏸ ${stopMessage}。已将本轮已暂存的 ${pendingChanges.length} 个文件修改（${names}）直接应用并进入行内逐条审核，可在编辑区逐块保留或撤销（也可一键全部撤销）。`
          : `⏸ ${stopMessage}。已将本轮已暂存的 ${pendingChanges.length} 个文件修改（${names}）提交为待审提案（未写入正式文件），请审查差异后选择应用或放弃。`
      );
    } else {
      state.appendNote(`⏸ ${stopMessage}。本轮尚未产生待提交的正式文件修改。`);
    }
  }

  if (state.verificationFailed) {
    const count = state.evidence().changedPaths.length;
    const warnNote = `⚠️ 系统核对未通过：模型纠正后仍存在未经执行证据支持的声明，已停止自动重试。` +
      (mixedStatus ? '' : `当前有 ${count} 个正式文件包含真实净改动。` +
      (count
        ? (changeset?.applied ? '真实改动已直接应用并进入行内逐条审核，请逐块检查实际差异后决定保留或撤销。' : '真实草稿保留待审，未自动应用，请检查实际差异后继续。')
        : '没有可提交的有效修改，未生成审核项。')) +
      (state.unverifiedActions ? ' 未通过的核验：' + state.unverifiedActions + '。' : '') +
      (state.workspaceBuildLog === 'reported' ? '工作区命令输出已报告 PDF 构建结果。' : '');
    emit({ type: 'token', text: '\n\n' + warnNote });
    state.narrations.push(warnNote);
    state.steps.push({ type: 'text', text: warnNote, verification: state.verificationFailed });
  }

  if (state.workflowFailure && !state.handoffCompleted && !signal?.aborted) {
    const count = pendingChanges.length;
    const blockers = (collaboration?.snapshot().nodes || [])
      .filter((node) => node.report?.verdict === 'blocked' || node.report?.verdict === 'needs_changes')
      .map((node) => redactError(`${node.label}：${node.report.summary}`, redactor.keys));
    const recoveryPaths = [...new Set(state.steps
      .filter((step) => step.type === 'activity' && step.source === 'system' &&
        step.phase === 'agent_work' && step.agentRole === 'editor' && state.workspacePaths.has(step.draftPath) &&
        /^_workspace\/parallel-edits-[\w-]+\/[1-9]\d*\.json$/.test(step.draftPath))
      .map((step) => step.draftPath))];
    const note = `本轮任务受阻：${state.workflowFailure}\n` +
      (blockers.length ? '独立检查的实际反馈：' + blockers.join('；') + '\n' : '') +
      (mixedStatus ? '未通过的验证仍需完成。' : count
        ? (changeset?.applied
            ? `已保留 ${count} 个文件的修改草稿并直接应用进入行内逐条审核（可在编辑区逐块保留或撤销）；未通过的验证仍需完成。`
            : `已保留 ${count} 个文件的修改草稿，尚未自动应用，已直接提交至待审提案供审核；未通过的验证仍需完成。`)
        : '本轮没有待应用的正式文件修改。') +
      (recoveryPaths.length ? '\n独立编辑草稿已写入 ' + recoveryPaths.join('、') + '；这些恢复文件尚未合并到正式文稿，可读取后继续处理。' : '') +
      (state.handoff?.code === 'COMPILE_QUOTA_EXHAUSTED' ? '\n管理员补充今日额度或次日额度恢复后，可从当前草稿继续编译验证。' : '\n解除上述阻碍后，可从当前记录和草稿继续。') +
      '\n主智能体未能生成有效的收尾说明，以上是根据实际执行记录整理的结果。';
    state.appendNote(note, { prefix: '\n\n' });
  }

  if (!state.publicationFailed && (publicationNote || (changedDraftInputs && !state.runFailed && !signal?.aborted))) {
    state.discardFinalCandidate();
    state.appendNote(
      publicationNote || '当前文件已有其他编辑，可在审阅中查看最新正文与本次提案的差异。',
      { prefix: '\n\n' }
    );
  }

  await ctx.compilationCache.cleanup();
  orchestrator.finish(signal?.aborted ? 'cancelled' : state.runFailed ? 'failed' : 'completed', state.workflowFailure);
  if (!signal?.aborted && !state.runFailed && (workflow.snapshot().status !== 'completed' ||
    (collaboration && collaboration.snapshot().status !== 'completed'))) {
    state.runFailed = true;
    state.discardFinalCandidate();
    const note = '交付检查未能确认全部工作已完成，未发布完成声明；请检查实际执行记录后继续。';
    state.workflowFailure ||= note;
    state.appendNote(note);
  }
  executionGraph.finish(signal?.aborted ? 'cancelled' : state.runFailed ? 'failed' : 'completed', state.workflowFailure);

  const mayPublishFinal = state.finalCandidate?.admitted && !signal?.aborted && !state.accessLost && !state.publicationFailed &&
    state.finalCandidate.revision === state.collaborationRevision &&
    (state.finalCandidate.handoff
      ? state.handoffCompleted
      : state.deliveryApproved && !state.runFailed && !state.activeSpecialists.size &&
        workflow.snapshot().status === 'completed' && (!collaboration || collaboration.snapshot().status === 'completed'));

  if (mayPublishFinal) {
    emit({ type: 'response_start' });
    const work = state.workflowFollowUp ? state.runWork() : null;
    let blocks = state.finalCandidate.blocks;
    if (work && (work.changedPaths.length || work.compiledEarlier)) {
      const count = work.changedPaths.length;
      const compiledVersion = pendingChanges.length && !changeset?.applied ? '暂存版本' : '当前版本';
      const summary = [
        count && !mixedStatus ? `本轮有 ${count} 个项目文件包含实际改动，${changeset?.applied ? '已写入项目' : '已保留为待审草稿'}。` : '',
        work.compileSucceeded ? `${compiledVersion}已通过编译。` : work.compiledEarlier ? '本轮早先版本曾通过编译，当前版本仍待重新验证。' : '',
        state.sourceFollowUp && workflow.snapshot().nodes.some((node) => node.id === 'research' && node.status === 'completed')
          ? '来源正文也已补查。' : '',
      ].filter(Boolean).join('');
      // Keep the user's answer first. Preserve the verified work summary
      // even when the last response only discusses a follow-up check.
      if (summary) {
        const [index, text] = blocks.at(-1);
        blocks = [...blocks.slice(0, -1), [index, text + (blocks.some(([, s]) => s.trim()) ? '\n\n' : '') + summary]];
      }
    }
    state.commitNarration(blocks, { atEnd: true });
    if (state.layoutNotice && !state.runFailed) state.appendNote(state.layoutNotice, { prefix: '\n\n' });
  }

  if (mixedStatus) state.appendNote(mixedStatus, { prefix: '\n\n' });

  state.discardFinalCandidate();
  state.persistMessage();
  const status = signal?.aborted ? 'cancelled' : state.runFailed ? 'failed' : 'completed';
  return { changeset, status };
}
