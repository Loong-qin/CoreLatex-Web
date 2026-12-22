// Shell output can substantiate a report about that output. It never certifies
// the current project or even a particular source file as successfully built.
const PDF_NAME_END = String.raw`\.pdf(?=$|[\s"'‘’“”()\[\]{},;:!?]|\.(?=$|\s))`;
const PDF_OUTPUT = new RegExp(String.raw`(?:^|\n)\s*(?:(?:Output written on|Latexmk: Log file says output to) .+${PDF_NAME_END}|Latexmk: All targets \([^)\n]*${PDF_NAME_END}[^)\n]*\) are up-to-date)`, 'im');

export function workspaceBuildLogOutcome(result) {
  if (!result || typeof result.exitCode !== 'number') return null;
  const output = [result.stdout, result.stderr].filter(s => typeof s === 'string').join('\n');
  const failed = /(?:^|\n).*(?:Fatal error occurred|no output PDF file produced|Latexmk:.*(?:failure|errors? in processing)|! LaTeX Error:)/im.test(output);
  if (failed) return 'failed';
  if (!PDF_OUTPUT.test(output)) return null;
  return result.exitCode === 0 && !result.timedOut && !result.error ? 'reported' : 'failed';
}

const WORKSPACE = /工作区|临时副本|工作副本|\bworkspace\b|\bscratch copy\b|\btemporary copy\b/i;
const PROJECT = /正式(?:项目|文件|稿件|稿|文稿|版本)|当前项目|项目(?:主文件|正文|本身)|(?:^|[\s和与及]|显示|报告|表明|提示)项目(?:(?:也|都|均|已(?:经)?)\s*)*(?:成功)?(?:重(?:新)?)?编译|\b(?:the|current|main|official|production) project\b(?!\s+copy)|\b(?<!workspace )project\s+(?:(?:also|both|was|were|has|have|been)\s+)*(?:compilation|build|compiled|built)\b/i;
const OUTPUT_REPORT = /(?:日志|命令输出|终端输出)(?:中)?(?:显示|记录|报告|表明|提示|可见)|(?:根据|据)工作区(?:命令输出|日志)|\b(?:log|output)\s+(?:reports?|shows?|indicates?|says?)\b|\baccording to the workspace (?:log|output)\b/i;
const WHOLE_RESULT = /完全复现|完整复现|(?:内容|版式|文件|字节|PDF)(?:也|均|均已)?完全一致|(?:fully|exactly) reproduced|byte[- ]identical/i;
const COMPARISON_BASIS = /无法|尚无|是否|(?:经|通过)(?:实际)?(?:逐(?:字节|字|行|页))?(?:比对|比较|对照|核对|(?:哈希|校验和)(?:值)?校验)|(?:比对|比较|对照|核对|(?:哈希|校验和)(?:值)?校验)[^。！？!?]{0,32}(?:之后|后确认|结果显示)|\b(?:cannot|whether|after (?:directly )?compar(?:ing|ison)|a (?:direct |separate )?comparison (?:found|showed)|(?:hash(?:es)?|checksums?)\b[^.!?]{0,24}\b(?:confirmed|matched|showed|verified))\b/i;

// A scope label can end in a comma: the next clause still describes that copy.
const SCOPE_LEAD = /^\s*(?:(?:在|对于|关于|针对|根据|据)?(?:工作区|临时副本|工作副本)(?:内|中|里|的)?(?:副本|命令输出|终端输出|日志)?(?:中)?(?:显示|记录|报告|表明)?|(?:according to|for|regarding|in) the workspace (?:log|output|copy))\s*(?:\.\/)*\s*$/i;
const PATH_LIST_TAIL = /(?:\s*(?:以及|[和与及、]|\b(?:and|or)\b|\.\/)\s*)+$/i;

export function workspaceScopeLead(clean, paths) {
  const label = paths.toSorted((a, b) => b.length - a.length)
    .reduce((text, path) => text.replace(path, ' '), clean.replaceAll('\\', '/'));
  return SCOPE_LEAD.test(paths.length > 1 ? label.replace(PATH_LIST_TAIL, '') : label);
}

export function compileComparisonClaim(clean) {
  const claim = WHOLE_RESULT.exec(clean);
  return claim && !COMPARISON_BASIS.test(clean.slice(0, claim.index)) ? claim : null;
}

export function checkCompileScope(clean, paths, evidence, compiledPaths) {
  const workspace = WORKSPACE.test(clean) || paths.some(p => p.startsWith('_workspace/'));
  if (!workspace) return evidence.compileSucceeded === true ? null : 'compile';
  const logClaim = OUTPUT_REPORT.test(clean);
  if (PROJECT.test(clean) && (logClaim || evidence.compileSucceeded !== true)) return 'compile';
  if (logClaim) return !paths.length && evidence.workspaceBuildLog === 'reported' ? null : 'workspace_compile';
  if (paths.length) {
    const matches = paths.every(p => compiledPaths.has(p.startsWith('_workspace/') ? p : '_workspace/' + p));
    return matches ? null : 'workspace_compile';
  }
  return compiledPaths.size === 1 ? null : 'workspace_compile';
}
