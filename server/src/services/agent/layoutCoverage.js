// Count only native image blocks present in a successful vision request.
// Rendering a file, storing an artifact or reporting "checked" is not evidence
// of delivery. The ranges are scoped to the PDF snapshot and the worker.
export function createLayoutCoverage() {
  const delivered = new Map();
  function inspect(proof, task = '', edited = false) {
    if (proof?.status !== 'succeeded' || proof.inputsCurrent === false) return {};
    const whole = /全文|全篇|整篇|整份|全局|逐页|所有页|每一?页|全部页|整体|whole|entire|all pages|every page/i.test(task)
      && /布局|排版|版面|分页|图表|留白|空白|layout|pagination|whitespace/i.test(task);
    if (!edited && !proof.overviewStarted && !whole) return {};
    if (proof.vision === false) return { notice: '当前模型不支持图像输入，全文布局尚未目检。' };
    if (!proof.previewId || !Number.isSafeInteger(proof.totalPages) || proof.totalPages < 1)
      return { notice: '未取得完整 PDF 页数或预览快照，全文布局尚未核验。' };

    // After a render-affecting edit a detail view is supplementary. Include
    // even that page in the sheets so page breaks can be assessed in context.
    const sheets = edited && proof.totalPages > 1;
    const record = delivered.get(proof.previewId);
    const pages = sheets ? record?.sheets : record?.pages;
    let next = 1;
    while (pages?.has(next)) next++;
    if (next > proof.totalPages) return { complete: true, total: proof.totalPages };
    if (proof.previewStatus === 'failed' && !sheets)
      return { notice: '页面预览未完成，全文布局尚未核验。' };
    const gap = (sheets ? '本轮改稿可能导致其他页面重新排版。局部细看不能替代最终稿的全文布局拼图。' : '') +
      '当前 PDF 共 ' + proof.totalPages + ' 页，第 ' + next + ' 页起仍有页面未送达视觉模型。请调用 compile_and_preview({overviewFrom:' +
      next + '}) 补查拼图，按版面密度自行选择 pagesPerSheet，逐批查至文末。检查分页变化、图表漂移或独占整页、明显留白和越界。' +
      '交付时简述核验范围与发现。没有改前依据时，不要声称做过前后对比。';
    return { gap, count: pages?.size ?? 0 };
  }
  return {
    inspect,
    missing: (...args) => inspect(...args).gap || '',
    observe(messages) {
      for (const message of messages || []) {
        if (message.role !== 'toolResult' || message.toolName !== 'compile_and_preview' || message.isError) continue;
        const proof = message.details?.compileEvidence;
        if (!proof?.previewId || proof.inputsCurrent === false || !proof.previewRanges?.length) continue;
        if (!Array.isArray(message.content) || !Array.isArray(proof.previewRanges) || !Number.isSafeInteger(proof.totalPages)) continue;
        const images = message.content.filter(part => part?.type === 'image' && part.data);
        if (images.length !== proof.previewRanges.length) continue;
        let record = delivered.get(proof.previewId);
        if (!record) delivered.set(proof.previewId, record = { pages: new Set(), sheets: new Set() });
        const overview = proof.overview?.sheets === images.length;
        for (const range of proof.previewRanges) {
          if (!Array.isArray(range)) continue;
          const [first, last] = range;
          if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last > proof.totalPages || last - first >= 32) continue;
          for (let page = first; page <= last; page++) {
            record.pages.add(page);
            if (overview) record.sheets.add(page);
          }
        }
      }
    },
  };
}
