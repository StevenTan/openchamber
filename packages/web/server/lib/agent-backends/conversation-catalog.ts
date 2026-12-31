import type { SessionPatch, SyncEvent } from '@openchamber/sdk/conversations/events';
import type { SessionPage } from '@openchamber/sdk/conversations/http';
import type { Session } from '@openchamber/sdk/conversations/model';
import type { BackendAdapter, BackendID, BackendRuntime } from './contracts.js';
import type { ConversationIndex, ConversationListing } from './conversation-index.js';
import { z } from 'zod';
import { hasTag } from '../openchamber-sessions/contracts.js';
import { nextForkTitle } from './fork-title.js';

export function createConversationCatalog(index: ConversationIndex, runtimes: Record<BackendID, BackendRuntime>, publish: (events: SyncEvent[], directory: string) => void, inheritForkFolder?: (sourceID: string, sessionID: string) => Promise<void>) {
  let imported: Promise<void> | undefined;
  let synchronized = false;
  let spaces: SessionPage['spaces'];
  const pendingForks = new Map<string, { count: number; directory: string; events: Map<string, SyncEvent> }>();
  const project = (event: SyncEvent, phase: 'live' | 'replay') => {
    if (event.type !== 'session.forked') return event;
    const pending = pendingForks.get(event.properties.parentID);
    const id = event.properties.sessionID;
    if (phase === 'live') pending?.events.set(id, event);
    return pending?.events.has(id) || index.copyingFork(id) ? undefined : event;
  };
  const prepare = () => imported ??= (async () => {
    for (const fork of index.interruptedForks('opencode')) {
      try {
        await runtimes.opencode.conversations({ directory: fork.directory }).remove(fork.id);
        index.finishFork(fork.id);
      } catch (error) {
        console.warn('[conversations] Failed to discard interrupted fork', fork.id, error);
      }
    }
    const api = runtimes.opencode.conversations({});
    let cursor: string | undefined;
    do {
      const page = await api.list({ global: true, limit: 100, order: 'asc', cursor });
      for (const session of page.sessions) index.save(session, 'opencode');
      if (page.spaces) spaces = page.spaces;
      cursor = page.cursor.next;
    } while (cursor);
    synchronized = true;
  })().catch(error => { imported = undefined; throw error; });
  const get = async (id: string, backendID: BackendID, options?: { signal: AbortSignal }) => index.get(id) ?? index.save(await runtimes[backendID].conversations({}).get(id, options), backendID);
  const change = async (id: string, backendID: BackendID, fields: Parameters<ConversationIndex['change']>[2], patch: SessionPatch) => {
    const info = index.change(id, await get(id, backendID), fields);
    publish([{ type: 'session.patched', properties: { sessionID: id, patch } }], info.directory);
  };
  const list = async (input: ConversationListing): Promise<SessionPage> => {
    return { ...index.list(input), ...input.backendID !== 'antigravity' && spaces && { spaces }, ...!synchronized && input.backendID !== 'antigravity' && { unavailableBackends: ['opencode'] } };
  };
  const wrap = (runtime: BackendRuntime): BackendAdapter => {
    const rename = (id: string, title: string) => change(id, runtime.id, { title }, { title });
    return {
      ...runtime,
      archive: {
        async setArchived(id, archived) {
          const at = archived ? Date.now() : null;
          await change(id, runtime.id, { archived: at }, { time: { archived: at } });
        },
        async readArchivedAt(id) {
          if (!index.get(id) && runtime.id === 'opencode') await prepare();
          const info = index.get(id);
          return info ? info.time.archived ?? null : undefined;
        },
      },
      metadata: {
        async read(id) {
          try { return (await get(id, runtime.id)).metadata ?? {}; }
          catch (error) { if (hasTag(error) && error._tag === 'SessionNotFoundError') return null; throw error; }
        },
        async write(id, metadata) {
          const value = z.record(z.string(), z.json()).parse(metadata ?? {});
          await change(id, runtime.id, { metadata: value }, { metadata: value });
        },
      },
      conversations: options => {
        const api = runtime.conversations(options);
        return {
          ...api,
          async create(input) {
            const info = await api.create(input);
            return index.save(info, runtime.id);
          },
          async fork(id, before, metadata, register) {
            const source = await get(id, runtime.id);
            const pending = pendingForks.get(id) ?? { count: 0, directory: source.directory, events: new Map<string, SyncEvent>() };
            pending.count++;
            pendingForks.set(id, pending);
            let copying: string | undefined;
            try {
              let title: string | null = null;
              const registerChild = (session: Session) => {
                if (runtime.id === 'opencode') {
                  copying = session.id;
                  index.beginFork(session.id, runtime.id, source.directory);
                }
                const child = index.save(session, runtime.id);
                if (register) return register(child);
                title = nextForkTitle({ id, title: source.title, forkedFromId: source.fork?.sessionID ?? null }, index.forkTitleEntries().filter(entry => entry.id !== child.id));
                if (title !== null) index.change(child.id, child, { title });
              };
              const child = index.save(await api.fork(id, before, metadata, registerChild), runtime.id);
              const result = metadata ? index.change(child.id, child, { metadata: { ...child.metadata, ...metadata } }) : child;
              if (!register) await inheritForkFolder?.(id, child.id);
              if (copying) {
                index.finishFork(copying);
                copying = undefined;
              }
              const event = pending.events.get(child.id);
              pending.events.delete(child.id);
              if (title !== null) publish([{ type: 'session.patched', properties: { sessionID: child.id, patch: { title } } }], result.directory);
              if (event) publish([event], result.directory);
              return result;
            } catch (error) {
              if (copying) {
                try {
                  await api.remove(copying);
                  index.finishFork(copying);
                } catch (cleanupError) {
                  index.abandonFork(copying);
                  throw new AggregateError([error, cleanupError], 'Failed to copy and discard fork', { cause: error });
                } finally {
                  pending.events.delete(copying);
                }
              }
              throw error;
            } finally {
              pending.count--;
              if (pending.count === 0) {
                pendingForks.delete(id);
                const remaining = [...pending.events].filter(([childID]) => !index.copyingFork(childID));
                if (remaining.length) publish(remaining.map(([, event]) => event), pending.directory);
              }
            }
          },
          list: input => list({ ...input, directory: options.directory, backendID: runtime.id }),
          get: (id, options) => get(id, runtime.id, options),
          rename,
        };
      },
    };
  };
  return { adapters: { opencode: wrap(runtimes.opencode), antigravity: wrap(runtimes.antigravity) }, list, project,
    invalidate: () => { synchronized = false; },
    refresh: async () => { synchronized = false; imported = undefined; await prepare(); },
  };
}
export type ConversationCatalog = ReturnType<typeof createConversationCatalog>;
