// Count only native image blocks present in a successful vision request.
// Rendering a file, storing an artifact or reporting "checked" is not evidence
// of delivery. The ranges are scoped to the PDF snapshot and the worker.
export function createLayoutCoverage() {
  const delivered = new Map();
  return {
    observe(messages) {
      for (const message of messages || []) {
        if (message.role !== 'toolResult' || message.toolName !== 'compile_and_preview' || message.isError) continue;
        const proof = message.details?.compileEvidence;
        if (!proof?.previewId || proof.inputsCurrent === false || !proof.previewRanges?.length) continue;
        if (!Array.isArray(message.content) || !Array.isArray(proof.previewRanges) || !Number.isSafeInteger(proof.totalPages)) continue;
        const images = message.content.filter(part => part?.type === 'image' && part.data);
        if (images.length !== proof.previewRanges.length) continue;
        let pages = delivered.get(proof.previewId);
        if (!pages) delivered.set(proof.previewId, pages = new Set());
        for (const range of proof.previewRanges) {
          if (!Array.isArray(range)) continue;
          const [first, last] = range;
          if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last > proof.totalPages || last - first >= 32) continue;
          for (let page = first; page <= last; page++) pages.add(page);
        }
      }
    },
    missing(proof, task = '') {
      if (!proof?.previewId || !proof.totalPages || proof.vision === false || proof.previewStatus === 'failed' ||
          proof.inputsCurrent === false || proof.status !== 'succeeded') return '';
      // A targeted request for a page remains local. An explicit whole-paper
      // layout review cannot be satisfied by asking only for the first pages.
      const whole = /全文|全篇|整篇|整份|全局|逐页|所有页|每一?页|全部页|整体|whole|entire|all pages|every page/i.test(task)
        && /布局|排版|版面|分页|图表|留白|空白|layout|pagination|whitespace/i.test(task);
      if (!proof.overviewStarted && !whole) return '';
      const pages = delivered.get(proof.previewId);
      let next = 1;
      while (pages?.has(next)) next++;
      if (next > proof.totalPages) return '';
      return '当前 PDF 共 ' + proof.totalPages + ' 页，第 ' + next + ' 页起仍有页面未送达视觉模型。请调用 compile_and_preview({overviewFrom:' +
        next + '}) 补查拼图，直到文末。不要只看前几页就交付全文布局检查。';
    },
  };
}
