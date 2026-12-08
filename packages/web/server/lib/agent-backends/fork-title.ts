export interface ForkTitleEntry {
  id: string;
  title: string;
  forkedFromId: string | null;
}

const suffix = /^(.*) \((\d+)\)$/u;

function parseTitle(title: string) {
  const match = title.match(suffix);
  const number = Number(match?.[2]);
  return match?.[1] != null && number >= 2 ? { baseTitle: match[1], number } : null;
}

function numberedTitle(title: string, number: number | bigint): string {
  const ending = ` (${number})`;
  const available = 60 - ending.length;
  const base = title.length > available ? `${title.slice(0, available - 1).trimEnd()}…` : title;
  return `${base}${ending}`;
}

function titleNumber(title: string, baseTitle: string): number | null {
  const trimmed = title.trim();
  if (trimmed === baseTitle) return 1;
  const parsed = parseTitle(trimmed);
  return parsed && numberedTitle(baseTitle, parsed.number) === trimmed ? parsed.number : null;
}

function forkOrigin(source: ForkTitleEntry, entries: ReadonlyMap<string, ForkTitleEntry>) {
  const parsed = parseTitle(source.title);
  if (!parsed || source.forkedFromId === null) return { baseTitle: source.title, rootId: source.id };
  let parent = entries.get(source.forkedFromId);
  if (!parent) return { baseTitle: parsed.baseTitle, rootId: source.id };
  while (parent) {
    const title = parent.title.trim();
    for (const candidate of new Set([title, parseTitle(title)?.baseTitle ?? ''])) {
      if (!candidate || numberedTitle(candidate, parsed.number) !== source.title) continue;
      let rootId = parent.id;
      let ancestor = parent.forkedFromId === null ? undefined : entries.get(parent.forkedFromId);
      while (ancestor && titleNumber(ancestor.title, candidate) !== null) {
        rootId = ancestor.id;
        ancestor = ancestor.forkedFromId === null ? undefined : entries.get(ancestor.forkedFromId);
      }
      return { baseTitle: candidate, rootId };
    }
    parent = parent.forkedFromId === null ? undefined : entries.get(parent.forkedFromId);
  }
  return { baseTitle: source.title, rootId: source.id };
}

function descendsFrom(entry: ForkTitleEntry, rootId: string, entries: ReadonlyMap<string, ForkTitleEntry>): boolean {
  let id: string | null = entry.id;
  while (id !== null) {
    if (id === rootId) return true;
    id = entries.get(id)?.forkedFromId ?? null;
  }
  return false;
}

export function nextForkTitle(source: ForkTitleEntry, candidates: readonly ForkTitleEntry[]): string | null {
  const title = source.title.trim();
  if (!title) return null;
  const entries = new Map([...candidates, { ...source, title }].map(entry => [entry.id, entry]));
  const { baseTitle, rootId } = forkOrigin({ ...source, title }, entries);
  const usedTitles = new Set<string>();
  let maximum = 1;
  for (const entry of entries.values()) {
    usedTitles.add(entry.title.trim());
    if (descendsFrom(entry, rootId, entries)) maximum = Math.max(maximum, titleNumber(entry.title, baseTitle) ?? 0);
  }
  for (let number = BigInt(maximum) + 1n; ; number++) {
    const next = numberedTitle(baseTitle, number);
    if (!usedTitles.has(next)) return next;
  }
}
