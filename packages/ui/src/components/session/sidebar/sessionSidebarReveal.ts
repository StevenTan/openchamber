export function selectSidebarRevealEntries<T>(entries: readonly T[], options: {
  initialLimit: number;
  requestedCount?: number;
  showAll?: boolean;
  alwaysVisible?: (entry: T) => boolean;
}) {
  const requestedCount = Math.max(options.initialLimit, options.requestedCount ?? options.initialLimit);
  let budget = requestedCount;
  const visibleEntries = options.showAll ? entries : entries.filter(entry => {
    if (options.alwaysVisible?.(entry)) return true;
    if (budget <= 0) return false;
    budget -= 1;
    return true;
  });
  const visibleSet = new Set(visibleEntries);
  const hiddenEntries = entries.filter(entry => !visibleSet.has(entry));
  return {
    visibleEntries, hiddenEntries, requestedCount,
    currentCount: requestedCount - budget,
    more: hiddenEntries.length > 0,
    fewer: requestedCount > options.initialLimit
      && entries.filter(entry => !options.alwaysVisible?.(entry)).length > options.initialLimit,
  };
}
