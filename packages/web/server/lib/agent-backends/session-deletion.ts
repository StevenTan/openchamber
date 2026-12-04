import type { Session } from '@openchamber/sdk/conversations/model';
import { isRecord, isString } from '../shared/object-guards.js';

export async function deleteSessionBatch(
  ids: readonly string[],
  blocked: ReadonlySet<string>,
  lookup: (id: string) => Session | undefined,
  remove: (id: string) => Promise<void>,
) {
  const selected = new Set(ids);
  const children = new Map<string, Set<string>>();
  for (const id of selected) {
    const session = lookup(id);
    const meta = session?.metadata?.openchamber;
    const links = isRecord(meta) ? meta : {};
    const original = links.kind === 'review' || links.kind === 'btw' ? links.originalSessionID : null;
    const side = links.sideChat;
    const sideParent = isRecord(side) ? side.parentSessionID : null;
    for (const parent of [session?.parentID, original, sideParent]) {
      if (!isString(parent) || !selected.has(parent)) continue;
      const siblings = children.get(parent) ?? new Set<string>();
      siblings.add(id);
      children.set(parent, siblings);
    }
  }
  const deletedIds = new Set<string>();
  const failed = new Set(ids.filter(id => blocked.has(id)));
  const errors: Record<string, string> = {};
  async function visit(id: string): Promise<void> {
    if (deletedIds.has(id) || failed.has(id)) return;
    failed.add(id);
    const descendants = children.get(id) ?? [];
    for (const child of descendants) await visit(child);
    if (Array.from(descendants).some(child => failed.has(child))) return;
    try {
      if (lookup(id)) await remove(id);
      deletedIds.add(id);
      failed.delete(id);
    } catch (error) {
      errors[id] = error instanceof Error ? error.message : String(error);
    }
  }
  for (const id of selected) await visit(id);
  return { deletedIds: [...deletedIds], failedIds: [...failed], errors };
}
