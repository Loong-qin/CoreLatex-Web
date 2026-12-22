/**
 * 图像上下文软预算：
 * - 默认按 maxImages（数量上限）与 byteBudget（编码字节上限）保留最近多张图像，支持多图/多页对比；
 * - latestMessageOnly=true 时仅保留最新含图消息（用于紧急超限 L0 回退）；
 * - 始终至少保留最新一张有效图像，复制被修改消息而不改写活上下文。
 */
export function pruneContextImages(messages, { byteBudget = Infinity, maxImages = Infinity, latestMessageOnly = false } = {}) {
  const images = [];
  let total = 0;
  messages.forEach((m, messageIndex) => {
    if (!Array.isArray(m.content)) return;
    m.content.forEach((part, partIndex) => {
      if (part?.type !== 'image' || typeof part.data !== 'string' || !part.data.length) return;
      const size = part.data.length;
      images.push({ messageIndex, partIndex, size });
      total += size;
    });
  });
  const latest = images[images.length - 1];
  if (!latest) return messages;

  const limit = Number.isFinite(maxImages) && maxImages > 0 ? Math.floor(maxImages) : Infinity;
  let keptCount = images.length;
  const omitted = new Map();

  for (const image of images) {
    if (image === latest) continue;
    const withinMessagePolicy = !latestMessageOnly || image.messageIndex === latest.messageIndex;
    const withinBudget = total <= byteBudget && keptCount <= limit;
    if (withinMessagePolicy && withinBudget) continue;
    if (!omitted.has(image.messageIndex)) omitted.set(image.messageIndex, new Set());
    omitted.get(image.messageIndex).add(image.partIndex);
    total -= image.size;
    keptCount--;
  }

  if (!omitted.size) return messages;
  return messages.map((m, index) => !omitted.has(index) ? m : {
    ...m,
    content: m.content.map((part, partIndex) => omitted.get(index).has(partIndex)
      ? { type: 'text', text: '[早期图像已省略]' }
      : part),
  });
}
