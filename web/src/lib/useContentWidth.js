import { onBeforeUnmount, onMounted, ref } from 'vue';

// Element Plus computes its table columns in JS, so use the same content box
// as the CSS container queries, excluding the sidebar, padding and scrollbar.
export function useContentWidth(element) {
  const width = ref(Infinity);
  let observer;
  onMounted(() => {
    if (typeof ResizeObserver === 'undefined') return;
    observer = new ResizeObserver(([entry]) => { width.value = entry.contentRect.width; });
    observer.observe(element.value);
  });
  onBeforeUnmount(() => observer?.disconnect());
  return width;
}
